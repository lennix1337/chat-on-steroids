param([string]$ManifestPath, [switch]$ShowProgress)

# Windows PowerShell 5.1 is already present on supported Windows machines. This
# supervisor runs from an operation directory outside the installed application,
# so the installer can replace that application without replacing its supervisor.
$ErrorActionPreference = 'Stop'

# Presentation only. The durable journal and process handles remain the
# authority, even if Windows cannot show a window in this desktop session.
$script:reinstallProgress = $null

function Close-ReinstallProgress {
    $progress = $script:reinstallProgress
    $script:reinstallProgress = $null
    if ($progress) { try { $progress.form.Dispose() } catch { } }
}

function Invoke-ReinstallProgressPump {
    if (!$script:reinstallProgress) { return }
    try {
        if ($script:reinstallProgress.form.IsDisposed) { Close-ReinstallProgress; return }
        [System.Windows.Forms.Application]::DoEvents()
    } catch { Close-ReinstallProgress }
}

function Get-ReinstallProgressText([string]$Phase, [string]$Step) {
    if ($Step -eq 'rolled-back') { return 'Previous version restored. The update did not complete.' }
    switch ($Phase) {
        'preparing' { return 'Preparing and checking the installer...' }
        'waiting' { return 'Saving your work and waiting for Chat On Steroids to close...' }
        'installing' { return 'Installing the verified local build...' }
        'verifying' { return 'Verifying the installed files...' }
        'resuming' { return 'Starting Chat On Steroids and restoring connections...' }
        'rollback' { return 'Restoring the verified previous build...' }
        'completed' { return 'Update complete. Chat On Steroids is ready.' }
        'failed' { return 'Update did not complete. Check the operation status before retrying.' }
        'blocked' { return 'Update paused. The result could not be verified. Do not retry automatically.' }
        default { return 'Checking update status...' }
    }
}

function Update-ReinstallProgress([string]$Phase, [string]$Step) {
    if (!$script:reinstallProgress) { return }
    try {
        $progress = $script:reinstallProgress
        $progress.label.Text = Get-ReinstallProgressText $Phase $Step
        if ($Phase -in @('completed', 'failed', 'blocked')) {
            $progress.bar.Style = [System.Windows.Forms.ProgressBarStyle]::Continuous
            $progress.bar.Value = $(if ($Phase -eq 'completed' -or $Step -eq 'rolled-back') { 100 } else { 0 })
        }
        Invoke-ReinstallProgressPump
    } catch { Close-ReinstallProgress }
}

function Open-ReinstallProgress([string]$Version) {
    if (![Environment]::UserInteractive -or $Version -notmatch '^\d+\.\d+\.\d+( v[1-9]\d*)?$') { return }
    $form = $null
    try {
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
        $form = [System.Windows.Forms.Form]::new()
        $form.Text = 'Chat On Steroids - Local update'
        $form.ClientSize = [System.Drawing.Size]::new(470, 164)
        $form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
        $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
        $form.ControlBox = $false
        $form.ShowInTaskbar = $true
        $form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::Font
        $title = [System.Windows.Forms.Label]::new()
        $title.Text = "Updating to $Version"
        $title.Location = [System.Drawing.Point]::new(20, 18)
        $title.Size = [System.Drawing.Size]::new(430, 26)
        $title.Font = [System.Drawing.Font]::new($form.Font, [System.Drawing.FontStyle]::Bold)
        $label = [System.Windows.Forms.Label]::new()
        $label.Location = [System.Drawing.Point]::new(20, 52)
        $label.Size = [System.Drawing.Size]::new(430, 48)
        $label.Text = Get-ReinstallProgressText 'preparing' 'preflight'
        $bar = [System.Windows.Forms.ProgressBar]::new()
        $bar.Location = [System.Drawing.Point]::new(20, 110)
        $bar.Size = [System.Drawing.Size]::new(430, 16)
        $bar.Style = [System.Windows.Forms.ProgressBarStyle]::Marquee
        $bar.MarqueeAnimationSpeed = 35
        $footer = [System.Windows.Forms.Label]::new()
        $footer.Text = 'Keep this update running. Your workspace is being preserved.'
        $footer.Location = [System.Drawing.Point]::new(20, 136)
        $footer.Size = [System.Drawing.Size]::new(430, 22)
        $form.Controls.AddRange(@($title, $label, $bar, $footer))
        $script:reinstallProgress = @{ form = $form; label = $label; bar = $bar }
        $form.Show()
        Invoke-ReinstallProgressPump
    } catch {
        Close-ReinstallProgress
        if ($form) { try { $form.Dispose() } catch { } }
    }
}

function Read-ReinstallJson([string]$Path) {
    $file = Get-Item -LiteralPath $Path
    if ($file.Length -gt 65536 -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Invalid operation file: $Path"
    }
    return [IO.File]::ReadAllText($Path) | ConvertFrom-Json
}

function Write-ReinstallJson([string]$Path, $Value) {
    $temp = "$Path.$([Guid]::NewGuid().ToString('N')).tmp"
    $backup = "$temp.previous"
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes(($Value | ConvertTo-Json -Depth 8 -Compress))
    try {
        $stream = [IO.File]::Open($temp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) }
        finally { $stream.Dispose() }
        # PowerShell 5.1 converts a null string argument into an empty path.
        if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temp, $Path, $backup) }
        else { [IO.File]::Move($temp, $Path) }
    } finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
        if ([IO.File]::Exists($backup)) { [IO.File]::Delete($backup) }
    }
}

function Get-ReinstallPath([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:\\' -or $Path -match '["\r\n]') { throw 'Expected an absolute local Windows path' }
    $full = [IO.Path]::GetFullPath($Path)
    if ($full -ine $Path) { throw 'Path is not canonical' }
    # An installer, app path, or operation directory must not be redirected by a junction.
    for ($part = $full; $part; $part = [IO.Path]::GetDirectoryName($part)) {
        if ([IO.File]::Exists($part) -or [IO.Directory]::Exists($part)) {
            if ([IO.File]::GetAttributes($part) -band [IO.FileAttributes]::ReparsePoint) { throw "Linked path is not supported: $part" }
        }
    }
    return $full
}

function Test-ReinstallInside([string]$Path, [string]$Folder) {
    return $Path -ieq $Folder -or $Path.StartsWith($Folder.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Test-ReinstallDigest([string]$Value) { return $Value -match '^[a-fA-F0-9]{64}$' }

function Get-ReinstallHash([IO.Stream]$Stream) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Stream))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Open-VerifiedInstaller($Artifact) {
    $path = Get-ReinstallPath $Artifact.installer
    # Deny concurrent write/delete until CreateProcess has opened the same file.
    $file = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        if ((Get-ReinstallHash $file) -ine $Artifact.sha256) { throw "Installer digest mismatch: $path" }
        return $file
    } catch { $file.Dispose(); throw }
}

function Test-ReinstallPayload($Context, $Artifact) {
    try {
        foreach ($pair in @(@($Context.appExe, $Artifact.exeSha256), @($Context.asar, $Artifact.asarSha256))) {
            $path = Get-ReinstallPath $pair[0]
            $file = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
            try { if ((Get-ReinstallHash $file) -ine $pair[1]) { return $false } }
            finally { $file.Dispose() }
        }
        return $true
    } catch { return $false }
}

function Assert-ReinstallArtifact($Artifact, [string]$InstallDir) {
    if (!$Artifact -or !$Artifact.version -or $Artifact.version -notmatch '^\d+\.\d+\.\d+( v[1-9]\d*)?$' -or
        !(Test-ReinstallDigest $Artifact.sha256) -or !(Test-ReinstallDigest $Artifact.exeSha256) -or !(Test-ReinstallDigest $Artifact.asarSha256)) {
        throw 'Invalid installer manifest artifact'
    }
    $path = Get-ReinstallPath $Artifact.installer
    if ([IO.Path]::GetExtension($path) -ine '.exe' -or (Test-ReinstallInside $path $InstallDir)) { throw 'Installer must be outside installed app tree' }
}

function Assert-ReinstallLocation($Context) {
    # electron-builder's stable NSIS GUID for com.chatonsteroids.app. Explicitly
    # restrict local reinstall to the existing per-user install; do not elevate
    # or let a second machine-wide registration redirect the installer.
    $key = 'Software\9015b47f-b2d6-5ad6-97a3-d1b4a5e93850'
    $userLocations = @()
    foreach ($view in @([Microsoft.Win32.RegistryView]::Registry32, [Microsoft.Win32.RegistryView]::Registry64)) {
        foreach ($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryHive]::LocalMachine)) {
            $root = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
            try {
                $entry = $root.OpenSubKey($key)
                if ($null -ne $entry) {
                    try { $location = $entry.GetValue('InstallLocation') }
                    finally { $entry.Dispose() }
                    if ($location) {
                        if ($hive -eq [Microsoft.Win32.RegistryHive]::LocalMachine) { throw 'Machine-wide installation is ambiguous; use manual installation' }
                        $userLocations += Get-ReinstallPath $location
                    }
                }
            } finally { $root.Dispose() }
        }
    }
    if (!$userLocations.Count -or @($userLocations | Where-Object { $_ -ine $Context.installDir }).Count) { throw 'Registered installation does not match the running app path' }
}

function Open-ReinstallOldProcess($Context) {
    $process = [Diagnostics.Process]::GetProcessById([int]$Context.manifest.oldPid)
    try {
        # Obtain a handle before inspecting identity, then retain it throughout
        # WaitForExit. A later PID reuse cannot satisfy the held process handle.
        $null = $process.Handle
        $expected = [DateTimeOffset]::Parse($Context.manifest.oldStartTimeUtc, [Globalization.CultureInfo]::InvariantCulture)
        if ($process.HasExited -or $process.StartTime.ToUniversalTime().Ticks -ne $expected.UtcTicks -or
            $process.MainModule.FileName -ine $Context.appExe) { throw 'Old process identity does not match manifest' }
        return $process
    } catch { $process.Dispose(); throw }
}

function Wait-ReinstallExit($Process, [int]$TimeoutMs) {
    if (!$script:reinstallProgress) { return $Process.WaitForExit($TimeoutMs) }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $remaining = [Math]::Max(0, $TimeoutMs - $timer.ElapsedMilliseconds)
        $exited = $Process.WaitForExit([int][Math]::Min(250, $remaining))
        Invoke-ReinstallProgressPump
        if ($exited) { return $true }
    } while ($timer.ElapsedMilliseconds -lt $TimeoutMs)
    return $false
}

function Test-ReinstallProcessesIdle($Context) {
    # The stock NSIS installer may close by executable basename. Refuse while
    # any same-name app/installer survives, even one from a different directory.
    $paths = @($Context.appExe, $Context.manifest.candidate.installer)
    if ($Context.manifest.previous) { $paths += $Context.manifest.previous.installer }
    foreach ($name in @($paths | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($_) } | Select-Object -Unique)) {
        $running = [Diagnostics.Process]::GetProcessesByName($name)
        try { if ($running.Length) { return $false } }
        finally { foreach ($process in $running) { $process.Dispose() } }
    }
    return $true
}

function Wait-ReinstallIdle($Context) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (Test-ReinstallProcessesIdle $Context) { return $true }
        Start-Sleep -Milliseconds 250
        Invoke-ReinstallProgressPump
    } while ($timer.ElapsedMilliseconds -lt 30000)
    return $false
}

function Test-ReinstallCheckpoint($Context) {
    try {
        $receipt = Read-ReinstallJson (Join-Path $Context.dir 'checkpoint.json')
        return $receipt.schemaVersion -eq 1 -and $receipt.operationId -ceq $Context.manifest.operationId -and
            $receipt.oldPid -eq $Context.manifest.oldPid -and $receipt.oldStartTimeUtc -ceq $Context.manifest.oldStartTimeUtc -and
            $receipt.ready -is [bool] -and $receipt.ready
    } catch { return $false }
}

function Test-ReinstallCancellation($Context) {
    try {
        $receipt = Read-ReinstallJson (Join-Path $Context.dir 'cancel.json')
        return $receipt.schemaVersion -eq 1 -and $receipt.operationId -ceq $Context.manifest.operationId -and
            $receipt.oldPid -eq $Context.manifest.oldPid -and $receipt.oldStartTimeUtc -ceq $Context.manifest.oldStartTimeUtc
    } catch { return $false }
}

function Test-ReinstallLaunchCancelled($Context) {
    if (Test-ReinstallCancellation $Context) { return $true }
    # A present but unreadable or mismatched cancellation is not positive
    # permission to install. The publisher uses an atomic receipt rename.
    if ([IO.File]::Exists((Join-Path $Context.dir 'cancel.json'))) { throw 'Cancellation receipt cannot be verified' }
    return $false
}

function Wait-ReinstallOldExit($Context, $Process) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (Test-ReinstallCancellation $Context) { return 'cancelled' }
        if (Wait-ReinstallExit $Process 250) { return 'exited' }
    } while ($timer.ElapsedMilliseconds -lt 180000)
    return 'timeout'
}

function Start-ReinstallProcess([string]$Exe, [string]$Arguments) {
    $info = [Diagnostics.ProcessStartInfo]::new($Exe, $Arguments)
    $info.WorkingDirectory = [IO.Path]::GetDirectoryName($Exe)
    $info.UseShellExecute = $false
    $process = [Diagnostics.Process]::Start($info)
    if (!$process) { throw 'Windows returned no process handle' }
    return $process
}

function Start-ReinstallInstaller($Artifact) {
    # Existing per-user location comes from the checked registry. The app starts
    # only after the installer exits and payload hashes match, never via NSIS.
    return Start-ReinstallProcess $Artifact.installer '/S --updated /currentuser'
}

function Start-ReinstallSuccessor($Context, [string]$ReceiptPath) {
    $args = '--reinstalled --local-reinstall-operation=' + $Context.manifest.operationId
    if ([IO.Path]::GetFileName($ReceiptPath) -eq 'rollback-readiness.json') { $args += ' --local-reinstall-rollback' }
    if ($Context.manifest.resumeConnection -eq $true) { $args += ' --resume-connection' }
    return Start-ReinstallProcess $Context.appExe $args
}

function Test-ReinstallReadinessReceipt($Context, $Process, $Artifact, $Receipt) {
    return $Receipt.schemaVersion -eq 1 -and $Receipt.operationId -ceq $Context.manifest.operationId -and
        $Receipt.pid -eq $Process.Id -and $Receipt.version -ceq $Artifact.version -and
        (!$Artifact.buildId -or $Receipt.buildId -ceq $Artifact.buildId) -and
        $Receipt.exePath -ieq $Context.appExe -and $Receipt.ready -is [bool] -and $Receipt.ready -and
        $Process.MainModule.FileName -ieq $Context.appExe -and !$Process.HasExited
}

function Wait-ReinstallReadiness($Context, $Process, $Artifact, [string]$ReceiptPath) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($Process.HasExited) { return 'exited' }
        if ([IO.File]::Exists($ReceiptPath)) {
            try {
                $receipt = Read-ReinstallJson $ReceiptPath
                if (Test-ReinstallReadinessReceipt $Context $Process $Artifact $receipt) { return 'ready' }
            } catch { }
        }
        Start-Sleep -Milliseconds 250
        Invoke-ReinstallProgressPump
    } while ($timer.ElapsedMilliseconds -lt 180000)
    return 'unconfirmed'
}

function Set-ReinstallState($Context, [string]$Phase, [string]$Step, [string]$Detail = '') {
    $Context.sequence++
    $state = [ordered]@{
        schemaVersion = 1; operationId = $Context.manifest.operationId; phase = $Phase; step = $Step
        sequence = $Context.sequence; atUtc = [DateTime]::UtcNow.ToString('o'); detail = $Detail
        rollbackEligible = $Context.rollbackEligible; supervisorPid = $PID
        installerStarted = $Context.installerStarted
        retrySafe = !$Context.installerStarted -and $Phase -in @('failed', 'blocked')
        oldPid = $Context.manifest.oldPid; candidateVersion = $Context.manifest.candidate.version
    }
    Write-ReinstallJson $Context.statePath $state
    $Context.phase = $Phase; $Context.step = $Step
    Update-ReinstallProgress $Phase $Step
}

function Invoke-ReinstallArtifact($Context, $Artifact, [bool]$Rollback) {
    $prefix = if ($Rollback) { 'rollback' } else { 'candidate' }
    $phase = if ($Rollback) { 'rollback' } else { 'installing' }
    try { $file = Open-VerifiedInstaller $Artifact }
    catch { if ($Rollback) { $Context.rollbackEligible = $false }; throw }
    try {
        Assert-ReinstallLocation $Context
        if (!(Test-ReinstallProcessesIdle $Context)) { throw 'An app or installer process still exists; nothing will be started' }
        if (!$Rollback -and (Test-ReinstallLaunchCancelled $Context)) { return 'cancelled' }
        if (!(Test-ReinstallCheckpoint $Context)) { throw 'Durable shutdown checkpoint no longer matches the operation' }
        # This durable intent precedes the irreversible process creation. No
        # restart may replay this operation, even if its launch receipt is lost.
        $Context.installerStarted = $true
        Set-ReinstallState $Context $phase "$prefix-launching"
        # The journal flush (and optional UI paint) can take time. Observe a
        # cancellation that landed during that interval before calling Windows.
        try {
            if (!(Test-ReinstallCheckpoint $Context)) { throw 'Durable shutdown checkpoint no longer matches the operation' }
            if (!$Rollback -and (Test-ReinstallLaunchCancelled $Context)) {
                $Context.installerStarted = $false
                return 'cancelled'
            }
        } catch {
            if (!$Rollback) { $Context.installerStarted = $false }
            throw
        }
        $installer = Start-ReinstallInstaller $Artifact
    } finally { $file.Dispose() }
    try {
        Set-ReinstallState $Context $phase "$prefix-installing" "Installer PID $($installer.Id)"
        if (!(Wait-ReinstallExit $installer 600000)) { return 'installer-unconfirmed' }
        if ($installer.ExitCode -ne 0) { return 'installer-failed' }
    } finally { $installer.Dispose() }
    Set-ReinstallState $Context $(if ($Rollback) { 'rollback' } else { 'verifying' }) "$prefix-verifying"
    if (!(Test-ReinstallPayload $Context $Artifact)) { return 'payload-mismatch' }
    Set-ReinstallState $Context $(if ($Rollback) { 'rollback' } else { 'verifying' }) "$prefix-installed"
    if (!(Test-ReinstallProcessesIdle $Context)) { return 'successor-unconfirmed' }
    $receiptPath = Join-Path $Context.dir $(if ($Rollback) { 'rollback-readiness.json' } else { 'readiness.json' })
    if ([IO.File]::Exists($receiptPath)) { return 'successor-unconfirmed' }
    $resumePhase = if ($Rollback) { 'rollback' } else { 'resuming' }
    $resumeStep = if ($Rollback) { 'rollback' } else { 'successor' }
    Set-ReinstallState $Context $resumePhase "$resumeStep-launching"
    $successor = Start-ReinstallSuccessor $Context $receiptPath
    try {
        Set-ReinstallState $Context $resumePhase "$resumeStep-starting" "Successor PID $($successor.Id)"
        $ready = Wait-ReinstallReadiness $Context $successor $Artifact $receiptPath
        if ($ready -eq 'ready' -and (Test-ReinstallPayload $Context $Artifact) -and !$successor.HasExited) { return 'ready' }
        if ($ready -eq 'exited') { return 'successor-exited' }
        return 'successor-unconfirmed'
    } finally { $successor.Dispose() }
}

function Invoke-LocalReinstall([string]$Path, [switch]$ShowProgress) {
    $Path = Get-ReinstallPath $Path
    $dir = [IO.Path]::GetDirectoryName($Path)
    $statePath = Join-Path $dir 'state.json'
    # One operation has one writer. A subsequent invocation may inspect its
    # durable state, but must never restart a partly executed installation.
    $root = [IO.Path]::GetDirectoryName($dir)
    if (!$root -or [IO.Path]::GetFileName($Path) -ine 'manifest.json') { throw 'Invalid operation manifest path' }
    $lockPath = Get-ReinstallPath (Join-Path $root 'supervisor.lock')
    $lock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    try {
        if ([IO.File]::Exists($statePath)) { throw 'Operation already has a durable state; refusing replay' }
        $manifest = Read-ReinstallJson $Path
        if ($manifest.schemaVersion -ne 1 -or $manifest.operationId -notmatch '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' -or
            !$manifest.oldPid -or $manifest.oldPid -le 0 -or !$manifest.oldStartTimeUtc -or $manifest.resumeConnection -isnot [bool]) { throw 'Invalid reinstall manifest' }
        if ([IO.Path]::GetFileName($dir) -cne $manifest.operationId) { throw 'Operation directory does not match manifest identity' }
        $appExe = Get-ReinstallPath $manifest.appExe
        $installDir = [IO.Path]::GetDirectoryName($appExe)
        if ([IO.Path]::GetFileName($appExe) -ine 'Chat On Steroids.exe' -or (Test-ReinstallInside $dir $installDir)) { throw 'Unexpected app or supervisor path' }
        $context = @{
            manifest = $manifest; dir = $dir; statePath = $statePath; appExe = $appExe; installDir = $installDir
            asar = Join-Path $installDir 'resources\app.asar'; sequence = 0; rollbackEligible = $false; installerStarted = $false; phase = ''; step = ''
        }
        Set-ReinstallState $context 'preparing' 'preflight'
        if ($ShowProgress) { Open-ReinstallProgress $manifest.candidate.version }
        $old = $null
        try {
            Assert-ReinstallLocation $context
            Assert-ReinstallArtifact $manifest.candidate $installDir
            $old = Open-ReinstallOldProcess $context
            $candidate = Open-VerifiedInstaller $manifest.candidate
            $candidate.Dispose()
            if ($manifest.previous -and $manifest.previous.rollbackSafe -is [bool] -and $manifest.previous.rollbackSafe) {
                try {
                    Assert-ReinstallArtifact $manifest.previous $installDir
                    if ($manifest.previous.installer -ieq $manifest.candidate.installer -or $manifest.previous.sha256 -ieq $manifest.candidate.sha256 -or
                        ($manifest.previous.version -split ' ')[0] -ne ($manifest.candidate.version -split ' ')[0]) { throw 'Rollback artifact is not a distinct local build of the same base version' }
                    $previous = Open-VerifiedInstaller $manifest.previous
                    $previous.Dispose()
                    $context.rollbackEligible = Test-ReinstallPayload $context $manifest.previous
                } catch { $context.rollbackEligible = $false }
            }
            if ([IO.File]::Exists((Join-Path $dir 'checkpoint.json')) -or [IO.File]::Exists((Join-Path $dir 'readiness.json')) -or
                [IO.File]::Exists((Join-Path $dir 'rollback-readiness.json'))) { throw 'Operation directory contains a stale receipt' }
            Set-ReinstallState $context 'waiting' 'armed'
            $oldResult = Wait-ReinstallOldExit $context $old
            if ($oldResult -eq 'cancelled' -or (Test-ReinstallCancellation $context)) { Set-ReinstallState $context 'failed' 'definite-failure' 'Preparation cancelled'; return }
            if ($oldResult -ne 'exited') { Set-ReinstallState $context 'blocked' 'old-still-running'; return }
            if (!(Test-ReinstallCheckpoint $context)) { Set-ReinstallState $context 'blocked' 'checkpoint-missing'; return }
            if (!(Wait-ReinstallIdle $context)) { Set-ReinstallState $context 'blocked' 'process-still-running'; return }
            if (Test-ReinstallCancellation $context) { Set-ReinstallState $context 'failed' 'definite-failure' 'Preparation cancelled'; return }
            # The eligible prior build must still match the exact installed
            # payload after shutdown, before any new installer changes it.
            if ($context.rollbackEligible -and !(Test-ReinstallPayload $context $manifest.previous)) { $context.rollbackEligible = $false }
            $result = Invoke-ReinstallArtifact $context $manifest.candidate $false
            if ($result -eq 'ready') { Set-ReinstallState $context 'completed' 'succeeded'; return }
            if ($result -eq 'cancelled') { Set-ReinstallState $context 'failed' 'definite-failure' 'Preparation cancelled'; return }
            # Once a successor may have touched userData, only a human can
            # decide whether downgrading its data readers is safe. Rollback is
            # automatic solely after a definitively finished installer, before
            # any candidate successor was launched.
            if ($result -notin @('installer-failed', 'payload-mismatch')) {
                Set-ReinstallState $context 'blocked' $result; return
            }
            if (!$context.rollbackEligible) { Set-ReinstallState $context 'failed' $result 'No proven prior installer'; return }
            if (!(Wait-ReinstallIdle $context)) { Set-ReinstallState $context 'blocked' 'rollback-process-still-running'; return }
            Set-ReinstallState $context 'rollback' 'rollback-preparing' $result
            $rollbackResult = Invoke-ReinstallArtifact $context $manifest.previous $true
            if ($rollbackResult -eq 'ready') { Set-ReinstallState $context 'failed' 'rolled-back' $result }
            else { Set-ReinstallState $context 'blocked' "rollback-$rollbackResult" }
        } catch {
            # A thrown launch or journal write can leave an unknown side effect.
            # No retry, rollback, or process termination is inferred from it.
            $phase = if ($context.phase -eq 'preparing') { 'failed' } else { 'blocked' }
            Set-ReinstallState $context $phase 'manual-intervention' $_.Exception.Message
        } finally {
            if ($old) { $old.Dispose() }
            # A terminal failure may leave the main app closed. Briefly show
            # that outcome; no dialog, input, or indefinite UI wait is needed.
            if ($script:reinstallProgress -and $context.phase -in @('failed', 'blocked')) {
                $visibleUntil = [Diagnostics.Stopwatch]::StartNew()
                while ($script:reinstallProgress -and $visibleUntil.ElapsedMilliseconds -lt 4000) {
                    Start-Sleep -Milliseconds 100
                    Invoke-ReinstallProgressPump
                }
            }
            Close-ReinstallProgress
        }
    } finally { $lock.Dispose() }
}

if ($MyInvocation.InvocationName -ne '.') {
    if (!$ManifestPath) { throw 'ManifestPath is required' }
    Invoke-LocalReinstall $ManifestPath -ShowProgress:$ShowProgress
}
