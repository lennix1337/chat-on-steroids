# These tests use real hashes, journals and receipts, but never execute an
# installer, terminate a process, or modify the installed application.
. (Join-Path $PSScriptRoot 'local-reinstall-supervisor.ps1')

function Assert($Condition, [string]$Message) { if (!$Condition) { throw $Message } }
function Hash([string]$Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($Path)))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
function New-FakeProcess($Kind, [int]$Id, [int]$ExitCode = 0) {
    $process = [pscustomobject]@{ Kind = $Kind; Id = $Id; ExitCode = $ExitCode; HasExited = $false; MainModule = @{ FileName = $script:appExe } }
    $process | Add-Member -MemberType ScriptMethod -Name Dispose -Value { }
    return $process
}

# Real process identification without waiting for or stopping this test runner.
$self = [Diagnostics.Process]::GetCurrentProcess()
try {
    $ctx = @{ appExe = $self.MainModule.FileName; manifest = @{ oldPid = $self.Id; oldStartTimeUtc = $self.StartTime.ToUniversalTime().ToString('o') } }
    $actual = Open-ReinstallOldProcess $ctx
    try { Assert ($actual.Id -eq $self.Id) 'Exact process was not identified' }
    finally { $actual.Dispose() }
    $ctx.manifest.oldStartTimeUtc = $self.StartTime.ToUniversalTime().AddSeconds(-1).ToString('o')
    $rejected = $false
    try { $wrong = Open-ReinstallOldProcess $ctx; $wrong.Dispose() } catch { $rejected = $true }
    Assert $rejected 'PID alone authorized a different process incarnation'
} finally { $self.Dispose() }

# Check that the verified read handle really permits Windows to launch the
# same image. This is a harmless shell exit, not an installer invocation.
$cmd = Join-Path $env:SystemRoot 'System32\cmd.exe'
$image = Open-VerifiedInstaller @{ installer = $cmd; sha256 = Hash $cmd }
try {
    $child = Start-ReinstallProcess $cmd '/d /c exit /b 0'
    try { Assert ((Wait-ReinstallExit $child 5000) -and $child.ExitCode -eq 0) 'Verified image could not run while its hash handle was held' }
    finally { $child.Dispose() }
} finally { $image.Dispose() }

# Replace only the OS effects; all supervisor decisions use the actual code.
function Open-ReinstallProgress([string]$Version) {
    Assert ($Version -eq '2.1.59 v2') 'Progress was not bound to target version'
    $script:progressOpened = $true
    # Simulate an unavailable desktop; the supervisor must continue headless.
}
function Update-ReinstallProgress([string]$Phase, [string]$Step) {
    if ($script:scenario -in @('late-cancel', 'late-invalid-cancel', 'late-checkpoint-lost') -and $Step -eq 'candidate-launching') {
        $state = Read-ReinstallJson $script:statePath
        Assert ($state.installerStarted -and $state.step -eq 'candidate-launching') 'Progress was projected before durable launch intent'
        if ($script:scenario -eq 'late-checkpoint-lost') {
            [IO.File]::Delete((Join-Path (Split-Path $script:statePath -Parent) 'checkpoint.json'))
        } else {
            $cancel = @{ schemaVersion = 1; operationId = $script:manifest.operationId; oldPid = $script:manifest.oldPid; oldStartTimeUtc = $script:manifest.oldStartTimeUtc }
            if ($script:scenario -eq 'late-invalid-cancel') { $cancel.oldPid++ }
            Write-ReinstallJson (Join-Path (Split-Path $script:statePath -Parent) 'cancel.json') $cancel
        }
    }
}
function Assert-ReinstallLocation($Context) { }
function Open-ReinstallOldProcess($Context) { return New-FakeProcess 'old' $Context.manifest.oldPid }
function Wait-ReinstallOldExit($Context, $Process) {
    $state = Read-ReinstallJson $Context.statePath
    Assert ($state.phase -eq 'waiting' -and $state.step -eq 'armed') 'Old app could exit before supervisor was armed'
    if ($script:scenario -eq 'old-timeout') { return 'timeout' }
    if ($script:scenario -eq 'candidate-changed-after-arm') { [IO.File]::WriteAllText($Context.manifest.candidate.installer, 'tampered after arm') }
    if ($script:scenario -eq 'prior-payload-changed-after-arm') { [IO.File]::WriteAllText($Context.asar, 'tampered old archive') }
    if ($script:scenario -ne 'missing-checkpoint') {
        $receipt = @{ schemaVersion = 1; operationId = $Context.manifest.operationId; oldPid = $Context.manifest.oldPid; oldStartTimeUtc = $Context.manifest.oldStartTimeUtc; ready = $true }
        if ($script:scenario -eq 'wrong-checkpoint') { $receipt.oldPid++ }
        if ($script:scenario -eq 'cancelled') {
            Write-ReinstallJson (Join-Path $Context.dir 'cancel.json') $receipt
            Assert (Test-ReinstallCancellation $Context) 'Cancellation marker was not recognized'
        } else { Write-ReinstallJson (Join-Path $Context.dir 'checkpoint.json') $receipt }
    }
    return 'exited'
}
function Test-ReinstallProcessesIdle($Context) { return $script:scenario -ne 'other-process' }
function Wait-ReinstallIdle($Context) { return Test-ReinstallProcessesIdle $Context }
function Wait-ReinstallExit($Process, [int]$TimeoutMs) { return !($script:scenario -eq 'installer-timeout' -and $Process.Kind -eq 'candidate') }
function Start-ReinstallInstaller($Artifact) {
    $kind = if ($Artifact.version -eq $script:manifest.candidate.version) { 'candidate' } else { 'rollback' }
    $state = Read-ReinstallJson $script:statePath
    Assert ($state.step -eq "$kind-launching") 'Installer was started without durable launch intent'
    $script:launches += $kind
    if ($script:scenario -eq 'installer-throw' -and $kind -eq 'candidate') { throw 'simulated uncertain launch' }
    $bad = $kind -eq 'candidate' -and $script:scenario -in @('rollback', 'no-rollback', 'prior-mismatch', 'rollback-missing', 'rollback-digest-changed', 'prior-payload-changed-after-arm')
    if ($script:scenario -eq 'rollback-digest-changed' -and $kind -eq 'candidate') {
        [IO.File]::WriteAllText($script:manifest.previous.installer, 'replaced installer')
    }
    if (!$bad -and !($script:scenario -eq 'payload-mismatch' -and $kind -eq 'candidate')) {
        [IO.File]::WriteAllText($script:appExe, "$kind executable")
        [IO.File]::WriteAllText($script:asar, "$kind archive")
    }
    return New-FakeProcess $kind 1234 $(if ($bad) { 2 } else { 0 })
}
function Start-ReinstallSuccessor($Context, [string]$ReceiptPath) {
    $kind = if ($ReceiptPath -like '*rollback-readiness.json') { 'rollback' } else { 'candidate' }
    $state = Read-ReinstallJson $script:statePath
    Assert ($state.step -eq $(if ($kind -eq 'rollback') { 'rollback-launching' } else { 'successor-launching' })) 'Successor was started without durable launch intent'
    $script:launches += "$kind-app"
    return New-FakeProcess 'successor' 5678
}
function Wait-ReinstallReadiness($Context, $Process, $Artifact, [string]$ReceiptPath) {
    if ($script:scenario -eq 'successor-exit') { return 'exited' }
    if ($script:scenario -eq 'successor-timeout') { return 'unconfirmed' }
    $receipt = @{ schemaVersion = 1; operationId = $Context.manifest.operationId; pid = $Process.Id; version = $Artifact.version; buildId = $Artifact.buildId; exePath = $Context.appExe; ready = $true }
    foreach ($field in @('operationId', 'pid', 'version', 'buildId', 'exePath', 'ready')) {
        $wrong = $receipt.Clone(); $wrong[$field] = 'wrong'
        Assert (!(Test-ReinstallReadinessReceipt $Context $Process $Artifact $wrong)) "Mismatched readiness $field was accepted"
    }
    $Process.HasExited = $true
    Assert (!(Test-ReinstallReadinessReceipt $Context $Process $Artifact $receipt)) 'Receipt from exited process was accepted'
    $Process.HasExited = $false
    Write-ReinstallJson $ReceiptPath $receipt
    Assert (Test-ReinstallReadinessReceipt $Context $Process $Artifact (Read-ReinstallJson $ReceiptPath)) 'Exact live readiness was rejected'
    return 'ready'
}

function Test-Scenario([string]$Name, [string]$ExpectedPhase, [string]$ExpectedStep, [string]$ExpectedLaunches, [bool]$Eligible = $true) {
    $script:scenario = $Name
    $script:launches = @()
    $script:progressOpened = $false
    $id = [Guid]::NewGuid().ToString()
    $root = Join-Path $env:TEMP "cos-supervisor-tests-$id"
    $dir = Join-Path $root $id
    $install = Join-Path $root 'installed'
    $script:appExe = Join-Path $install 'Chat On Steroids.exe'
    $script:asar = Join-Path $install 'resources\app.asar'
    $script:statePath = Join-Path $dir 'state.json'
    $manifestPath = Join-Path $dir 'manifest.json'
    try {
        $null = New-Item -ItemType Directory -Path $dir,(Split-Path $asar -Parent) -Force
        $candidate = Join-Path $root 'candidate.exe'
        $previous = Join-Path $root 'previous.exe'
        [IO.File]::WriteAllText($candidate, 'candidate installer')
        [IO.File]::WriteAllText($previous, 'previous installer')
        [IO.File]::WriteAllText($appExe, 'candidate executable')
        [IO.File]::WriteAllText($asar, 'candidate archive')
        $new = @{ installer = $candidate; sha256 = Hash $candidate; exeSha256 = Hash $appExe; asarSha256 = Hash $asar; version = '2.1.59 v2'; buildId = 'build-candidate' }
        [IO.File]::WriteAllText($appExe, 'rollback executable')
        [IO.File]::WriteAllText($asar, 'rollback archive')
        $old = @{ installer = $previous; sha256 = Hash $previous; exeSha256 = Hash $appExe; asarSha256 = Hash $asar; version = '2.1.59 v1'; buildId = 'build-previous'; rollbackSafe = $true }
        if ($Name -eq 'no-rollback') { $old.rollbackSafe = $false }
        if ($Name -eq 'prior-mismatch') { $old.asarSha256 = 'a' * 64 }
        if ($Name -eq 'rollback-missing') { [IO.File]::Delete($previous) }
        if ($Name -eq 'candidate-digest-changed') { [IO.File]::WriteAllText($candidate, 'tampered') }
        $script:manifest = @{ schemaVersion = 1; operationId = $id; oldPid = 123; oldStartTimeUtc = '2026-12-14T03:00:00.1234567Z'; appExe = $appExe; candidate = $new; previous = $old; resumeConnection = $true }
        Write-ReinstallJson $manifestPath $manifest
        Invoke-LocalReinstall $manifestPath -ShowProgress:($Name -eq 'success-with-unavailable-ui')
        Assert ($script:progressOpened -eq ($Name -eq 'success-with-unavailable-ui')) "$Name unexpected progress opening"
        $state = Read-ReinstallJson $statePath
        Assert ($state.schemaVersion -eq 1 -and $state.operationId -eq $id -and $state.sequence -ge 2) "$Name invalid journal"
        Assert ($state.phase -eq $ExpectedPhase -and $state.step -eq $ExpectedStep) "$Name unexpected state: $($state | ConvertTo-Json -Compress)"
        Assert ($state.rollbackEligible -eq $Eligible) "$Name wrong rollback eligibility"
        Assert (($script:launches -join ',') -eq $ExpectedLaunches) "$Name unexpected side effects: $($script:launches -join ',')"
        Assert ($state.installerStarted -eq [bool]$ExpectedLaunches) "$Name wrong launch uncertainty flag"
        Assert ($state.retrySafe -eq (!$ExpectedLaunches -and $ExpectedPhase -in @('failed', 'blocked'))) "$Name wrong retry safety flag"
        $rejected = $false
        try { Invoke-LocalReinstall $manifestPath } catch { $rejected = $true }
        Assert $rejected "$Name operation replay was not refused"
        Assert (($script:launches -join ',') -eq $ExpectedLaunches) "$Name replay started another process"
        Assert ((Read-ReinstallJson $statePath).sequence -eq $state.sequence) "$Name replay altered authoritative journal"
        Write-Output "PASS $Name"
    } finally {
        # Unique test-only root; never remove or touch the actual app or userData.
        if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
    }
}

Test-Scenario 'success' 'completed' 'succeeded' 'candidate,candidate-app'
Test-Scenario 'rollback' 'failed' 'rolled-back' 'candidate,rollback,rollback-app'
Test-Scenario 'no-rollback' 'failed' 'installer-failed' 'candidate' $false
Test-Scenario 'prior-mismatch' 'failed' 'installer-failed' 'candidate' $false
Test-Scenario 'rollback-missing' 'failed' 'installer-failed' 'candidate' $false
Test-Scenario 'rollback-digest-changed' 'blocked' 'manual-intervention' 'candidate' $false
Test-Scenario 'payload-mismatch' 'failed' 'rolled-back' 'candidate,rollback,rollback-app'
Test-Scenario 'installer-timeout' 'blocked' 'installer-unconfirmed' 'candidate'
Test-Scenario 'installer-throw' 'blocked' 'manual-intervention' 'candidate'
Test-Scenario 'successor-exit' 'blocked' 'successor-exited' 'candidate,candidate-app'
Test-Scenario 'successor-timeout' 'blocked' 'successor-unconfirmed' 'candidate,candidate-app'
Test-Scenario 'missing-checkpoint' 'blocked' 'checkpoint-missing' ''
Test-Scenario 'wrong-checkpoint' 'blocked' 'checkpoint-missing' ''
Test-Scenario 'cancelled' 'failed' 'definite-failure' ''
Test-Scenario 'old-timeout' 'blocked' 'old-still-running' ''
Test-Scenario 'other-process' 'blocked' 'process-still-running' ''
Test-Scenario 'candidate-digest-changed' 'failed' 'manual-intervention' '' $false
Test-Scenario 'candidate-changed-after-arm' 'blocked' 'manual-intervention' ''
Test-Scenario 'prior-payload-changed-after-arm' 'failed' 'installer-failed' 'candidate' $false
Test-Scenario 'success-with-unavailable-ui' 'completed' 'succeeded' 'candidate,candidate-app'
Test-Scenario 'late-cancel' 'failed' 'definite-failure' ''
Test-Scenario 'late-invalid-cancel' 'blocked' 'manual-intervention' ''
Test-Scenario 'late-checkpoint-lost' 'blocked' 'manual-intervention' ''
