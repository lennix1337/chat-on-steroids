import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalCandidate, LocalReinstallManifest } from '../src/main/local-reinstall-contract.js';

const OLD = '11111111-1111-4111-8111-111111111111';
const NEW = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const OP = '44444444-4444-4444-8444-444444444444';
const START = '2026-12-14T03:00:00.0000000Z';
const BASE = '2.1.59';

const fixture = vi.hoisted(() => ({
  packaged: true, lockHeld: false, installed: { buildId: '', revision: 1 }, profile: 'profile-a',
  connection: 'connected', serverRunning: true, bridge: vi.fn(), inFlight: 0, terminals: [] as unknown[],
  spawn: vi.fn(), execFile: vi.fn(), flushRecorder: vi.fn(), flushSessions: vi.fn(), flushDurable: vi.fn(),
  prepareResume: vi.fn(), companionReady: vi.fn(), resumeReady: vi.fn(), uiReady: vi.fn(), workspaceBusy: vi.fn(), quit: vi.fn()
}));
vi.mock('electron', () => ({ app: { get isPackaged() { return fixture.packaged; } } }));
vi.mock('../src/main/version.js', () => ({ APP_VERSION: '2.1.59', getLocalBuild: () => fixture.installed,
  getDisplayVersion: () => `2.1.59 v${fixture.installed.revision}` }));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ tunnel: { profileId: fixture.profile } }) }));
vi.mock('../src/main/connection.js', () => ({ getStatus: () => ({ state: fixture.connection }), isServerRunning: () => fixture.serverRunning }));
vi.mock('../src/main/bridge.js', () => ({ bridgeStatus: fixture.bridge }));
vi.mock('../src/main/mcp/call-context.js', () => ({ inFlightMcpRequests: () => fixture.inFlight, inFlightToolCalls: () => fixture.inFlight }));
vi.mock('../src/main/codex/manager.js', () => ({ unifiedExecManager: { listProcesses: () => fixture.terminals } }));
vi.mock('../src/main/session/recorder.js', () => ({ flushRecorder: fixture.flushRecorder }));
vi.mock('../src/main/session/store.js', () => ({ flushSessions: fixture.flushSessions }));
vi.mock('../src/main/durable.js', () => ({ flushDurable: fixture.flushDurable }));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }));
// Never invoke an installer or a subprocess. The fake child only publishes its custody receipt.
vi.mock('node:child_process', () => ({ spawn: fixture.spawn, execFile: fixture.execFile }));
// Windows FileShare.None cannot be expressed by Node's portable open() flags. Simulate only
// the foreign supervisor's held lock; all manifest, digest and receipt I/O remains real.
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, lstat: async (file: Parameters<typeof actual.lstat>[0]) => {
    const stat = await actual.lstat(file);
    // Electron's patched fs presents the actual archive as a directory. Existing
    // rollback and successor-readiness tests must use the physical rawfs owner.
    if (String(file).endsWith('app.asar')) return Object.assign(stat, { isFile: () => false });
    return stat;
  }, open: (...args: Parameters<typeof actual.open>) => {
    if (fixture.lockHeld && String(args[0]).endsWith('supervisor.lock')) return Promise.reject(Object.assign(new Error('sharing violation'), { code: 'EACCES' }));
    return actual.open(...args);
  } };
});

type Coordinator = typeof import('../src/main/local-reinstall.js');
let root: string, profile: string, local: string, ops: string, resources: string, exe: string;
let coordinator: Coordinator;
const originals = new Map(['platform', 'resourcesPath', 'execPath'].map(key => [key, Object.getOwnPropertyDescriptor(process, key)]));
const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

function stage(buildId: string, revision: number, select = true): LocalCandidate {
  const dir = path.join(local, 'candidates', buildId);
  mkdirSync(dir, { recursive: true });
  const installer = `Chat-On-Steroids-Setup-${BASE}-v${revision}-${process.arch}.exe`;
  const candidate: LocalCandidate = { schema: 1, baseVersion: BASE, revision, buildId, installer,
    sha256: sha(`installer-${buildId}`), exeSha256: sha('installed-exe'), asarSha256: sha('installed-asar') };
  writeFileSync(path.join(dir, installer), `installer-${buildId}`);
  json(path.join(dir, 'candidate.json'), candidate);
  if (select) json(path.join(local, 'candidate.json'), { schema: 1, buildId });
  return candidate;
}
function identity(c: LocalCandidate) {
  return { installer: path.join(local, 'candidates', c.buildId, c.installer), sha256: c.sha256, exeSha256: c.exeSha256,
    asarSha256: c.asarSha256, version: `${c.baseVersion} v${c.revision}`, buildId: c.buildId };
}
function operation(c: LocalCandidate, state: Record<string, unknown> | null, overrides: Partial<LocalReinstallManifest> = {}) {
  const dir = path.join(ops, OP);
  mkdirSync(dir, { recursive: true });
  const manifest: LocalReinstallManifest = { schemaVersion: 1, operationId: OP, oldPid: 123, oldStartTimeUtc: START,
    appExe: exe, candidate: identity(c), previous: null, profileId: 'profile-a', requireBridge: true, requireCompanion: true,
    resumeConnection: true, createdAt: Date.now(), ...overrides };
  json(path.join(dir, 'manifest.json'), manifest);
  if (state) json(path.join(dir, 'state.json'), { schemaVersion: 1, operationId: OP, atUtc: new Date().toISOString(), ...state });
  return dir;
}
function operationDir(): string {
  const ids = readdirSync(ops).filter(name => name !== 'supervisor.lock');
  expect(ids).toHaveLength(1);
  return path.join(ops, ids[0]!);
}
function init() {
  coordinator.initLocalReinstall(profile, fixture);
  coordinator.stopLocalReinstallMonitor();
}
async function approved() {
  stage(OLD, 1, false);
  const c = stage(NEW, 2);
  init();
  const status = await coordinator.authorizeLocalReinstall(c.buildId);
  expect(status.phase).toBe('waiting-for-exit');
  return operationDir();
}

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  root = mkdtempSync(path.join(tmpdir(), 'cos-reinstall-coordinator-'));
  profile = path.join(root, 'userData'); local = path.join(profile, 'local-reinstall'); ops = path.join(local, 'operations');
  resources = path.join(root, 'resources'); exe = path.join(root, 'CoS.exe');
  mkdirSync(ops, { recursive: true }); mkdirSync(resources);
  writeFileSync(exe, 'installed-exe'); writeFileSync(path.join(resources, 'app.asar'), 'installed-asar');
  writeFileSync(path.join(resources, 'local-reinstall-supervisor.ps1'), '# fixture only');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources });
  Object.defineProperty(process, 'execPath', { configurable: true, value: exe });
  Object.assign(fixture, { packaged: true, lockHeld: false, installed: { buildId: OLD, revision: 1 }, profile: 'profile-a',
    connection: 'connected', serverRunning: true, inFlight: 0, terminals: [] });
  fixture.bridge.mockResolvedValue({ running: true, present: true, paired: true });
  fixture.prepareResume.mockResolvedValue(undefined);
  fixture.flushRecorder.mockResolvedValue(undefined); fixture.flushSessions.mockResolvedValue(undefined); fixture.flushDurable.mockResolvedValue(undefined);
  fixture.companionReady.mockReturnValue(true); fixture.resumeReady.mockReturnValue(true); fixture.uiReady.mockReturnValue(true);
  fixture.workspaceBusy.mockReturnValue(false);
  fixture.execFile.mockImplementation((_exe, _args, _opts, done) => queueMicrotask(() => done(null, START, '')));
  Object.defineProperty(fixture.execFile, promisify.custom, { configurable: true, value: async (...args: unknown[]) => {
    fixture.execFile(...args, () => undefined);
    return { stdout: START, stderr: '' };
  } });
  fixture.spawn.mockImplementation((_exe, args: string[]) => {
    const manifestPath = args[args.indexOf('-ManifestPath') + 1]!;
    const manifest = readJson(manifestPath);
    json(path.join(path.dirname(manifestPath), 'state.json'), { schemaVersion: 1, operationId: manifest.operationId,
      phase: 'waiting', step: 'armed', installerStarted: false, retrySafe: false });
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  coordinator = await import('../src/main/local-reinstall.js');
});
afterEach(async () => {
  coordinator?.stopLocalReinstallMonitor();
  // Let the mocked quit callback and any initial status projection finish before removing fixtures.
  await new Promise<void>(resolve => setImmediate(resolve));
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(process, key, descriptor);
    else Reflect.deleteProperty(process, key);
  }
  rmSync(root, { recursive: true, force: true });
});

describe('local reinstall coordinator', () => {
  it('authorizes only the selected exact build and digest, not a stale or modified candidate', async () => {
    stage(NEW, 2); const selected = stage(OTHER, 3);
    init();
    expect(await coordinator.localReinstallStatus()).toMatchObject({ phase: 'ready', buildId: OTHER, candidateVersion: `${BASE} v3` });
    await expect(coordinator.authorizeLocalReinstall(NEW)).rejects.toThrow(/no longer available/);
    await expect(coordinator.authorizeLocalReinstall('../anything.exe')).rejects.toThrow();
    writeFileSync(identity(selected).installer, 'modified installer');
    await expect(coordinator.authorizeLocalReinstall(OTHER)).rejects.toThrow(/digest changed/);
    expect(fixture.spawn).not.toHaveBeenCalled();
    expect(fixture.quit).not.toHaveBeenCalled();
    expect(readdirSync(ops)).toEqual([]);
  });

  it.each(['missing', 'wrong-id', 'invalid-manifest', 'unknown-phase', 'unknown-success-step'] as const)('blocks selection and execution for %s operation custody', async kind => {
    const c = stage(NEW, 2); stage(OTHER, 3);
    const dir = operation(c, kind === 'missing' ? null : { phase: 'not-a-real-phase', ...(kind === 'wrong-id' ? { operationId: OTHER } : {}), ...(kind === 'unknown-success-step' ? { step: 'succeeded' } : {}) });
    if (kind === 'invalid-manifest') json(path.join(dir, 'manifest.json'), { schemaVersion: 1, operationId: OTHER });
    init();
    expect((await coordinator.localReinstallStatus()).phase).toBe('unknown');
    await expect(coordinator.authorizeLocalReinstall(OTHER)).rejects.toThrow();
    expect(fixture.spawn).not.toHaveBeenCalled();
  });

  it.each([
    { phase: 'failed', retrySafe: true, installerStarted: false, expected: 'ready' },
    { phase: 'blocked', retrySafe: true, installerStarted: false, expected: 'ready' },
    { phase: 'failed', retrySafe: true, installerStarted: true, expected: 'failed' },
    { phase: 'blocked', retrySafe: false, installerStarted: true, expected: 'unknown' },
    { phase: 'failed', retrySafe: true, expected: 'failed' },
    { phase: 'unrecognized', retrySafe: true, installerStarted: false, expected: 'unknown' }
  ])('allows retry only with prelaunch proof: $phase/$retrySafe/$installerStarted', async ({ expected, ...state }) => {
    const c = stage(NEW, 2); operation(c, state); init();
    expect((await coordinator.localReinstallStatus()).phase).toBe(expected);
    if (expected !== 'ready') {
      await expect(coordinator.authorizeLocalReinstall(NEW)).rejects.toThrow();
      expect(fixture.spawn).not.toHaveBeenCalled();
    }
  });

  it('publishes cancellation identity on a preparation failure, without a checkpoint or quit', async () => {
    stage(NEW, 2); init();
    fixture.prepareResume.mockRejectedValue(new Error('snapshot failed'));
    await expect(coordinator.authorizeLocalReinstall(NEW)).rejects.toThrow('snapshot failed');
    const dir = operationDir(); const manifest = readJson(path.join(dir, 'manifest.json'));
    expect(readJson(path.join(dir, 'cancel.json'))).toEqual({ schemaVersion: 1, operationId: manifest.operationId,
      oldPid: manifest.oldPid, oldStartTimeUtc: manifest.oldStartTimeUtc });
    expect(existsSync(path.join(dir, 'checkpoint.json'))).toBe(false);
    expect(coordinator.localReinstallPending()).toBe(false);
    expect(fixture.quit).not.toHaveBeenCalled();
    expect((await import('../src/main/local-reinstall-fence.js')).localReinstallAdmissionClosed()).toBe(false);
  });

  it('observes a supervisor that exits before publishing custody and retains its diagnostic file', async () => {
    stage(NEW, 2); init();
    fixture.spawn.mockImplementationOnce(() => {
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      queueMicrotask(() => { child.emit('spawn'); child.emit('exit', 7, null); });
      return child;
    });
    await expect(coordinator.authorizeLocalReinstall(NEW)).rejects.toThrow(/exited before confirming custody \(exit code 7\)/);
    const dir = operationDir();
    expect(existsSync(path.join(dir, 'supervisor-launch.log'))).toBe(true);
    expect(existsSync(path.join(dir, 'cancel.json'))).toBe(true);
    expect(existsSync(path.join(dir, 'checkpoint.json'))).toBe(false);
    expect(fixture.quit).not.toHaveBeenCalled();
    expect((await coordinator.localReinstallStatus()).phase).toBe('unknown');
  });

  it('retries a proven prelaunch failure under a new operation and retains the approved build despite a later selection change', async () => {
    const c = stage(NEW, 2); stage(OTHER, 3, false);
    operation(c, { phase: 'failed', step: 'definite-failure', retrySafe: true, installerStarted: false });
    init();
    fixture.prepareResume.mockImplementation(async () => { json(path.join(local, 'candidate.json'), { schema: 1, buildId: OTHER }); });
    expect(await coordinator.authorizeLocalReinstall(NEW)).toMatchObject({ phase: 'waiting-for-exit', buildId: NEW });
    const ids = readdirSync(ops).filter(name => name !== OP);
    expect(ids).toHaveLength(1);
    const newOp = path.join(ops, ids[0]!);
    expect(readJson(path.join(newOp, 'manifest.json'))).toMatchObject({ operationId: ids[0], candidate: { buildId: NEW, sha256: c.sha256 } });
    expect(fixture.spawn).toHaveBeenCalledTimes(1);
    await coordinator.commitLocalReinstallCheckpoint();
    expect(readJson(path.join(newOp, 'checkpoint.json')).operationId).toBe(ids[0]);
    expect(existsSync(path.join(ops, OP, 'checkpoint.json'))).toBe(false);
  });

  it('does not authorize replacement until the last shutdown phase commits exact custody', async () => {
    const dir = await approved();
    const manifest = readJson(path.join(dir, 'manifest.json'));
    expect(manifest).toMatchObject({ candidate: { buildId: NEW }, previous: { buildId: OLD, rollbackSafe: true },
      profileId: 'profile-a', resumeConnection: true, oldPid: process.pid, oldStartTimeUtc: START });
    expect(fixture.prepareResume).toHaveBeenCalledExactlyOnceWith(manifest.operationId);
    expect(fixture.flushRecorder).toHaveBeenCalledTimes(1);
    expect(fixture.flushSessions).toHaveBeenCalledTimes(1);
    expect(fixture.flushDurable).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(dir, 'checkpoint.json'))).toBe(false);
    expect(coordinator.localReinstallPending()).toBe(true);
    const { runShutdownSequence } = await import('../src/main/shutdown.js');
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const sequence = runShutdownSequence([
      { name: 'drain', budgetMs: 1000, run: () => [blocked] },
      { name: 'checkpoint', budgetMs: 1000, run: () => [coordinator.commitLocalReinstallCheckpoint()] }
    ], { info: vi.fn(), warn: vi.fn(), error: vi.fn(), exit: vi.fn(), phaseOutcome: (_name, ok) => { if (!ok) coordinator.localReinstallShutdownPhaseFailed(); } });
    expect(existsSync(path.join(dir, 'checkpoint.json'))).toBe(false);
    finish(); await sequence;
    expect(readJson(path.join(dir, 'checkpoint.json'))).toEqual({ schemaVersion: 1, operationId: manifest.operationId,
      oldPid: manifest.oldPid, oldStartTimeUtc: START, ready: true });
    expect(existsSync(path.join(dir, 'cancel.json'))).toBe(false);
  });

  it.each(['failed-phase', 'profile-changed', 'in-flight', 'late-terminal', 'workspace-busy'] as const)('refuses final checkpoint on %s', async kind => {
    const dir = await approved();
    if (kind === 'failed-phase') coordinator.localReinstallShutdownPhaseFailed();
    if (kind === 'profile-changed') fixture.profile = 'profile-b';
    if (kind === 'in-flight') fixture.inFlight = 1;
    if (kind === 'late-terminal') fixture.terminals = [{}];
    if (kind === 'workspace-busy') fixture.workspaceBusy.mockReturnValue(true);
    await expect(coordinator.commitLocalReinstallCheckpoint()).rejects.toThrow(/incomplete/);
    expect(existsSync(path.join(dir, 'checkpoint.json'))).toBe(false);
    expect(readJson(path.join(dir, 'cancel.json')).operationId).toBe(path.basename(dir));
  });

  it('guards a held supervisor lock and acknowledges only exact restored build/profile', async () => {
    const c = stage(NEW, 2);
    const dir = operation(c, { phase: 'resuming', step: 'successor-starting' });
    writeFileSync(path.join(ops, 'supervisor.lock'), '');
    const args = [`--local-reinstall-operation=${OP}`];
    expect(await coordinator.allowLocalReinstallStartup(profile, [])).toBe(true);
    expect(await coordinator.allowLocalReinstallStartup(profile, args)).toBe(false);
    fixture.lockHeld = true;
    expect(await coordinator.allowLocalReinstallStartup(profile, [])).toBe(false);
    expect(await coordinator.allowLocalReinstallStartup(profile, args)).toBe(false); // old payload
    fixture.installed = { buildId: NEW, revision: 2 };
    expect(await coordinator.allowLocalReinstallStartup(profile, [...args, ...args])).toBe(false);
    expect(await coordinator.allowLocalReinstallStartup(profile, [`--local-reinstall-operation=${OTHER}`])).toBe(false);
    expect(await coordinator.allowLocalReinstallStartup(profile, args)).toBe(true);
    expect(coordinator.localReinstallConnectionAtLaunch('profile-b')).toBe(false);
    expect(coordinator.localReinstallConnectionAtLaunch('profile-a')).toBe(true);
    init();
    fixture.profile = 'profile-b'; await coordinator.acknowledgeLocalReinstallStartup();
    expect(existsSync(path.join(dir, 'readiness.json'))).toBe(false);
    fixture.profile = 'profile-a';
    writeFileSync(path.join(resources, 'app.asar'), 'wrong bytes');
    await coordinator.acknowledgeLocalReinstallStartup();
    expect(existsSync(path.join(dir, 'readiness.json'))).toBe(false);
    writeFileSync(path.join(resources, 'app.asar'), 'installed-asar');
    fixture.bridge.mockImplementationOnce(async () => {
      fixture.profile = 'profile-b';
      return { running: true, present: true, paired: true };
    });
    await coordinator.acknowledgeLocalReinstallStartup();
    expect(existsSync(path.join(dir, 'readiness.json'))).toBe(false);
    fixture.profile = 'profile-a';
    await coordinator.acknowledgeLocalReinstallStartup();
    expect(fixture.resumeReady).toHaveBeenCalledWith(OP);
    expect(readJson(path.join(dir, 'readiness.json'))).toEqual({ schemaVersion: 1, operationId: OP, pid: process.pid,
      version: `${BASE} v2`, buildId: NEW, exePath: exe, ready: true });
    expect(fixture.spawn).not.toHaveBeenCalled();
  });

  it('allows only the exact rollback build and writes its separate readiness receipt', async () => {
    const previous = stage(OLD, 1, false); const c = stage(NEW, 2);
    const dir = operation(c, { phase: 'rollback', step: 'rollback-starting' }, { previous: { ...identity(previous), rollbackSafe: true } });
    writeFileSync(path.join(ops, 'supervisor.lock'), ''); fixture.lockHeld = true;
    const args = [`--local-reinstall-operation=${OP}`];
    expect(await coordinator.allowLocalReinstallStartup(profile, args)).toBe(false);
    expect(await coordinator.allowLocalReinstallStartup(profile, [...args, '--local-reinstall-rollback'])).toBe(true);
    init(); await coordinator.acknowledgeLocalReinstallStartup();
    expect(existsSync(path.join(dir, 'readiness.json'))).toBe(false);
    expect(readJson(path.join(dir, 'rollback-readiness.json'))).toMatchObject({ operationId: OP, buildId: OLD, version: `${BASE} v1`, ready: true });
  });

  it('refuses a managed startup with a malformed executable identity', async () => {
    const c = stage(NEW, 2);
    const dir = operation(c, { phase: 'resuming', step: 'successor-starting' });
    const manifestFile = path.join(dir, 'manifest.json');
    json(manifestFile, { ...readJson(manifestFile), appExe: null });
    writeFileSync(path.join(ops, 'supervisor.lock'), ''); fixture.lockHeld = true;
    fixture.installed = { buildId: NEW, revision: 2 };
    expect(await coordinator.allowLocalReinstallStartup(profile, [`--local-reinstall-operation=${OP}`])).toBe(false);
  });
});
