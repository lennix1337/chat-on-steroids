import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { axishArguments, locateAxish, nativeAxishCommand, nativeAxishArguments } from '../src/main/codex/axish.js';
import { UnifiedExecProcessManager } from '../src/main/codex/unified-exec.js';
import { childEnv } from '../src/main/exec.js';
import { defaultUserShell, deriveExecArgs } from '../src/main/codex/shell.js';
import { bindBundledRipgrep } from '../src/main/exec-hints.js';
import { locateRipgrep } from '../src/main/ripgrep.js';
import { waitForChildPid } from './process-ready.js';

const executable = locateAxish();
const dirs: string[] = [];
const managers: UnifiedExecProcessManager[] = [];
const policy = { kind: 'tokens' as const, tokens: 1000 };
afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.terminateAllProcesses()));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cos-axish-test-'));
  dirs.push(dir);
  return dir;
}

it('rejects a foreign executable before constructing argv', async () => {
  const dir = await fixture();
  const foreign = path.join(dir, 'axish.exe');
  await writeFile(foreign, 'foreign');
  await expect(axishArguments(foreign, 'echo test')).rejects.toThrow('does not match the pinned');
});

it('admits literal in-process commands, never external fallbacks or shell composition', () => {
  for (const command of ['echo hello', 'pwd', 'false', 'rg -n needle src', "rg -g '*.ts' 'hello|world' src", 'rg --files src', 'ls -la src', 'cat src/main.ts', 'head -n 5 src/main.ts', 'wc -l src/main.ts', 'stat src/main.ts']) {
    expect(nativeAxishCommand(command), command).not.toBeNull();
  }
  for (const command of ['node -e "process.exit(-1)"', 'exit -1', 'rg --pre cmd needle .', 'rg --json needle .', 'rg -g', 'rg -P x .', 'cat --help', 'head -n nope f', 'echo hi && echo bye', 'echo hi &', 'cat a > b', 'echo $env', 'echo $(node x)', 'echo `node`', 'rm file', 'ls -R', 'cat *.txt']) {
    expect(nativeAxishCommand(command), command).toBeNull();
  }
});

describe.skipIf(!executable)('actual bundled Windows Axish 0.2.0', () => {
  function manager() {
    const result = new UnifiedExecProcessManager(5000);
    managers.push(result);
    return result;
  }
  async function run(m: UnifiedExecProcessManager, cwd: string, command: string, yieldTimeMs = 1000, env = childEnv()) {
    return m.execCommand({ processId: m.allocateProcessId(), command: await axishArguments(executable!, command),
      shellType: 'sh', hookCommand: command, cwd, displayCwd: '.', env, tty: false, yieldTimeMs,
      maxOutputTokens: undefined, truncationPolicy: policy });
  }
  async function runNative(m: UnifiedExecProcessManager, cwd: string, command: string) {
    const plan = nativeAxishCommand(command);
    expect(plan).not.toBeNull();
    const argv = await nativeAxishArguments(executable!, plan!, locateRipgrep());
    return m.execCommand({ processId: m.allocateProcessId(), command: argv,
      shellType: 'sh', hookCommand: command, cwd, displayCwd: '.', env: childEnv(), tty: false,
      yieldTimeMs: 1000, maxOutputTokens: undefined, truncationPolicy: policy });
  }

  it('retains raw native bytes, UTF-8, exit codes and completed output through the existing manager', async () => {
    const cwd = await fixture();
    const m = manager();
    const binary = Buffer.from([0, 255, 13, 10, 65, 128]);
    await writeFile(path.join(cwd, 'binary.dat'), binary);
    const a = await run(m, cwd, 'cat binary.dat');
    expect(a.rawOutput).toEqual(binary);
    expect(a.exitCode).toBe(0);
    const replay = await m.writeStdin({ processId: a.completedSessionId!, input: '', yieldTimeMs: 1000,
      maxOutputTokens: undefined, truncationPolicy: policy });
    expect(replay).toMatchObject({ replayed: true, exitCode: 0, rawOutput: binary });
    const b = await run(m, cwd, "echo 'café 🐱' && echo second");
    expect(b.rawOutput.toString()).toBe('café 🐱\nsecond\n');
    const c = await run(m, cwd, 'false');
    expect(c.exitCode).toBe(1);
  });

  it('executes the admitted native grammar and retains literal quoted arguments', async () => {
    const cwd = await fixture();
    const m = manager();
    await writeFile(path.join(cwd, 'sample file.txt'), 'hello café\nworld\nother\n');
    const search = nativeAxishCommand("rg -n 'hello|world' 'sample file.txt'");
    expect(search).not.toBeNull();
    const result = await runNative(m, cwd, search!.command);
    expect(result.exitCode).toBe(0);
    expect(result.rawOutput.toString()).toContain('1:hello café');
    expect(result.rawOutput.toString()).toContain('2:world');
    const echo = await runNative(m, cwd, "echo 'literal $NAME * & |'");
    expect(echo.rawOutput.toString()).toBe('literal $NAME * & |\n');
    const missing = await runNative(m, cwd, 'rg -n hello missing.txt');
    expect(missing.exitCode).toBe(2);
  });

  it('reports Windows file sharing violations as search errors, not no matches', async () => {
    const cwd = await fixture();
    const m = manager();
    await writeFile(path.join(cwd, 'locked.txt'), 'needle\n');
    const lock = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$h=[IO.File]::Open((Join-Path (Get-Location) 'locked.txt'),'Open','Read','None'); try {[Console]::WriteLine('COS_TEST_CHILD_PID='+$PID); [Console]::Out.Flush(); [Console]::ReadLine() | Out-Null} finally {$h.Dispose()}"],
      { cwd, env: childEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      await waitForChildPid(lock, 5000);
      const plan = nativeAxishCommand('rg -n needle locked.txt')!;
      expect(await nativeAxishArguments(executable!, plan, locateRipgrep())).toEqual([locateRipgrep(), '-n', 'needle', 'locked.txt']);
      const result = await runNative(m, cwd, 'rg -n needle locked.txt');
      expect(result.exitCode).toBe(2);
      expect(result.rawOutput.toString()).toContain('locked.txt');
      expect(result.rawOutput.toString()).toMatch(/os error 32/);
    } finally {
      if (lock.exitCode === null && lock.signalCode === null) {
        const closed = once(lock, 'close');
        lock.kill();
        await closed;
      }
    }
    const readable = await runNative(m, cwd, 'rg -n needle locked.txt');
    expect(readable.exitCode).toBe(0);
    expect(readable.rawOutput.toString()).toContain('1:needle');
  }, 10000);

  it('does not replay a command after a nonzero result', async () => {
    const cwd = await fixture();
    const m = manager();
    const result = await run(m, cwd, 'echo once >> receipt.txt; false');
    expect(result.exitCode).toBe(1);
    await m.writeStdin({ processId: result.completedSessionId!, input: '', yieldTimeMs: 1000,
      maxOutputTokens: undefined, truncationPolicy: policy });
    expect(await readFile(path.join(cwd, 'receipt.txt'), 'utf8')).toBe('once\n');
  });

  it('owns each actual OS process and cancels its descendants without stopping another session', async () => {
    const m = manager();
    const [a, b] = await Promise.all([fixture(), fixture()]);
    const script = `const fs = require('node:fs'); const {spawn}=require('node:child_process');
if(process.argv[2]==='child'){fs.writeFileSync('ready.json', JSON.stringify({parent:Number(process.argv[3]),child:process.pid}));}
else {spawn(process.execPath,[__filename,'child',String(process.pid)],{stdio:'ignore'});}
setTimeout(()=>process.exit(0),20000);`;
    await Promise.all([a, b].map(cwd => writeFile(path.join(cwd, 'fixture.cjs'), script)));
    const command = `"${process.execPath.replace(/\\/g, '/')}" fixture.cjs`;
    const [one, two] = await Promise.all([run(m, a, command, 250), run(m, b, command, 250)]);
    expect(one.processId).not.toBeNull();
    expect(two.processId).not.toBeNull();
    const receipt = async (cwd: string) => {
      let result: { parent: number; child: number } | undefined;
      await expect.poll(async () => {
        try { result = JSON.parse(await readFile(path.join(cwd, 'ready.json'), 'utf8')); return Boolean(result?.parent && result.child); }
        catch { return false; }
      }, { timeout: 5000 }).toBe(true);
      return result!;
    };
    const [first, second] = await Promise.all([receipt(a), receipt(b)]);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect([first.parent, first.child, second.parent, second.child].every(alive)).toBe(true);
    expect(await m.terminateProcess(one.processId!)).toBe(true);
    await expect.poll(() => alive(first.parent) || alive(first.child), { timeout: 5000 }).toBe(false);
    expect(alive(second.parent) && alive(second.child)).toBe(true);
    expect(await m.terminateProcess(two.processId!)).toBe(true);
    await expect.poll(() => alive(second.parent) || alive(second.child), { timeout: 5000 }).toBe(false);
  }, 15000);

  it('reports native timeout and preserves the distinct standalone CLI contract', async () => {
    const cwd = await fixture();
    const m = manager();
    await writeFile(path.join(cwd, 'slow.cjs'), 'setTimeout(()=>{}, 10000)');
    const result = await run(m, cwd, `"${process.execPath.replace(/\\/g, '/')}" slow.cjs`, 3000,
      { ...childEnv(), AXISH_TIMEOUT_MS: '100' });
    expect(result.exitCode).toBe(124);
    expect(result.rawOutput.toString()).toContain('timeout');
    const version = spawnSync(executable!, ['--version'], { encoding: 'utf8', windowsHide: true });
    expect(version.stdout.trim()).toBe('axish 0.2.0');
  });

  it.runIf(process.env.COS_AXISH_BENCH === '1')('measures the final native route including manager overhead', async () => {
    const cwd = await fixture();
    const m = manager();
    await writeFile(path.join(cwd, 'sample.txt'), 'needle\n'.repeat(1000));
    const shell = defaultUserShell();
    for (const command of ['echo probe', 'rg -l needle sample.txt']) {
      const timings = { powershell: [] as number[], native: [] as number[] };
      for (let i = 0; i < 11; i++) {
        for (const route of ['powershell', 'native'] as const) {
          const start = performance.now();
          const result = route === 'native' ? await runNative(m, cwd, command) :
            await m.execCommand({ processId: m.allocateProcessId(), command: deriveExecArgs(shell,
              bindBundledRipgrep(command, shell.shellType, locateRipgrep()), false), shellType: shell.shellType,
              hookCommand: command, cwd, displayCwd: '.', env: childEnv(), tty: false, yieldTimeMs: 1000,
              maxOutputTokens: undefined, truncationPolicy: policy });
          expect(result.exitCode).toBe(0);
          if (i) timings[route].push(performance.now() - start);
        }
      }
      for (const route of ['powershell', 'native'] as const) {
        const sorted = timings[route].sort((a, b) => a - b);
        console.log(`${command} ${route}: median ${((sorted[4]! + sorted[5]!) / 2).toFixed(2)} ms, max ${sorted.at(-1)!.toFixed(2)} ms (10 runs)`);
      }
    }
  }, 30000);
});
