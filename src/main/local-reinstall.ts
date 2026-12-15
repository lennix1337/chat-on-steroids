import { app } from 'electron';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, readdir, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { LocalReinstallStatus, LocalReinstallHistoryEntry } from '../shared/local-reinstall.js';
import { APP_VERSION, getDisplayVersion, getLocalBuild } from './version.js';
import { getConfig } from './config.js';
import { getStatus, isServerRunning } from './connection.js';
import { bridgeStatus } from './bridge.js';
import { browserExtensionRequired } from '../shared/types.js';
import { inFlightMcpRequests, inFlightToolCalls } from './mcp/call-context.js';
import { unifiedExecManager } from './codex/manager.js';
import { flushRecorder } from './session/recorder.js';
import { flushSessions } from './session/store.js';
import { flushDurable } from './durable.js';
import { logInfo, logWarn } from './logger.js';
import { setLocalReinstallAdmissionClosed, localReinstallDrainIncomplete } from './local-reinstall-fence.js';
import {
  UUID, candidateVersion, parseCandidate, newerLocalCandidate, regularFile, privateDirectory,
  readLocalJson, digestLocalFile, writeLocalJson, ensurePrivateDirectory, supervisorPhase, terminalLocalPhase,
  type LocalCandidate, type InstallerIdentity, type LocalReinstallManifest
} from './local-reinstall-contract.js';

type Preparation = {
  prepareResume: (operationId: string) => Promise<void>;
  companionReady: () => boolean;
  resumeReady: (operationId: string) => boolean;
  uiReady: () => boolean;
  workspaceBusy: () => boolean;
  quit: () => void;
};
type ActiveOperation = { dir: string; manifest: LocalReinstallManifest; phaseFailed: boolean };
type DiskOperation = { dir: string; manifest: LocalReinstallManifest; status: LocalReinstallStatus; terminal: boolean; retrySafe: boolean };
const exec = promisify(execFile);
let preparation: Preparation | null = null;
let root: string | null = null;
let active: ActiveOperation | null = null;
let managedStartup: { row: DiskOperation; rollback: boolean } | null = null;
let authorizing = false;
let transient: LocalReinstallStatus | null = null;
let monitor: NodeJS.Timeout | undefined;
let reading = false;
let lastProjection = '';
let generation = 0;
let lastEmittedAt = 0;
const listeners = new Set<(status: LocalReinstallStatus) => void>();

function supported(): boolean { return process.platform === 'win32' && app.isPackaged && !!root && !!getLocalBuild(); }
function powershell(): string {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
function status(phase: LocalReinstallStatus['phase'], extra: Partial<LocalReinstallStatus> = {}): LocalReinstallStatus {
  return { phase, currentVersion: getDisplayVersion(), ...extra };
}
function emit(value: LocalReinstallStatus): void {
  const next = JSON.stringify(value);
  if (next === lastProjection) return;
  lastProjection = next;
  lastEmittedAt = Math.max(Date.now(), lastEmittedAt + 1);
  const projected = { ...value, updatedAt: lastEmittedAt };
  for (const listener of listeners) { try { listener(projected); } catch { /* UI lifetime is independent. */ } }
}
function setTransient(phase: LocalReinstallStatus['phase'], c: LocalCandidate, message?: string): void {
  generation++;
  transient = status(phase, { buildId: c.buildId, candidateVersion: candidateVersion(c), message, updatedAt: Date.now() });
  emit(transient);
}
function missing(e: unknown): boolean { return (e as NodeJS.ErrnoException)?.code === 'ENOENT'; }
async function loadCandidate(buildId: string): Promise<{ value: LocalCandidate; identity: InstallerIdentity }> {
  if (!root || !UUID.test(buildId)) throw new Error('Invalid local build identity');
  const candidates = path.join(root, 'candidates');
  const dir = path.join(candidates, buildId);
  await privateDirectory(root); await privateDirectory(candidates); await privateDirectory(dir);
  const value = parseCandidate(await readLocalJson(path.join(dir, 'candidate.json')), buildId);
  const installer = path.join(dir, value.installer);
  await regularFile(installer);
  return { value, identity: { installer, sha256: value.sha256, exeSha256: value.exeSha256,
    asarSha256: value.asarSha256, version: candidateVersion(value), buildId } };
}
async function selectedCandidate(): Promise<Awaited<ReturnType<typeof loadCandidate>> | null> {
  if (!root) return null;
  try {
    await privateDirectory(root);
    const pointer = await readLocalJson(path.join(root, 'candidate.json')) as { schema?: unknown; buildId?: unknown };
    if (pointer?.schema !== 1 || typeof pointer.buildId !== 'string') throw new Error('Invalid candidate selection');
    return await loadCandidate(pointer.buildId);
  } catch (e) { if (missing(e)) return null; throw e; }
}
async function readOperation(dir: string, id: string): Promise<DiskOperation | null> {
  try {
    await privateDirectory(dir);
    const manifest = await readLocalJson(path.join(dir, 'manifest.json')) as LocalReinstallManifest;
    if (manifest?.schemaVersion !== 1 || manifest.operationId !== id || !UUID.test(id) ||
        !UUID.test(manifest.candidate?.buildId ?? '') || typeof manifest.candidate?.version !== 'string' ||
        !/^\d+\.\d+\.\d+ v\d+$/.test(manifest.candidate.version) || !Number.isFinite(manifest.createdAt) ||
        typeof manifest.appExe !== 'string' || typeof manifest.profileId !== 'string' ||
        typeof manifest.resumeConnection !== 'boolean' || typeof manifest.requireBridge !== 'boolean' ||
        typeof manifest.requireCompanion !== 'boolean') return null;
    let state: { schemaVersion?: number; operationId?: string; phase?: string; step?: string; atUtc?: string; retrySafe?: boolean; installerStarted?: boolean } = {};
    try { state = await readLocalJson(path.join(dir, 'state.json')) as typeof state; }
    catch (e) { if (!missing(e)) throw e; }
    const valid = state.schemaVersion === 1 && state.operationId === id;
    const phase = valid ? supervisorPhase(state.phase, state.step) : 'unknown';
    const at = valid && typeof state.atUtc === 'string' ? Date.parse(state.atUtc) : NaN;
    const retrySafe = valid && (state.phase === 'failed' || state.phase === 'blocked') &&
      state.retrySafe === true && state.installerStarted === false;
    return { dir, manifest, terminal: valid && terminalLocalPhase(phase), retrySafe,
      status: status(phase, { buildId: manifest.candidate.buildId, candidateVersion: manifest.candidate.version,
        updatedAt: Number.isFinite(at) ? at : manifest.createdAt }) };
  } catch { return null; }
}

/**
 * Before opening any profile/store, avoid a competing normal launch during NSIS replacement.
 * The supervisor holds FileShare.None on its operation-root lock. An unlocked retained file
 * is not an active installation. Only its exact build/operation successor may pass a held lock.
 */
export async function allowLocalReinstallStartup(userData: string, argv: readonly string[]): Promise<boolean> {
  if (process.platform !== 'win32' || !app.isPackaged) return true;
  const flags = argv.filter(a => a.startsWith('--local-reinstall-operation='));
  const rootDir = path.join(userData, 'local-reinstall');
  const ops = path.join(rootDir, 'operations');
  const lockFile = path.join(ops, 'supervisor.lock');
  let locked = false;
  try { await privateDirectory(rootDir); await privateDirectory(ops); await regularFile(lockFile); }
  catch (e) { return missing(e) && !flags.length; }
  try {
    const handle = await open(lockFile, 'r');
    await handle.close();
  } catch (e) {
    if (missing(e)) return !flags.length;
    locked = true;
  }
  if (!flags.length) return !locked;
  const id = flags.length === 1 ? flags[0]!.slice('--local-reinstall-operation='.length) : '';
  if (!locked || !UUID.test(id)) return false;
  const row = await readOperation(path.join(ops, id), id);
  const rollback = argv.includes('--local-reinstall-rollback');
  const target = rollback ? row?.manifest.previous : row?.manifest.candidate;
  if (!row || !target || row.terminal || row.manifest.appExe.toLowerCase() !== process.execPath.toLowerCase() ||
      (rollback ? row.status.phase !== 'rolling-back' : row.status.phase !== 'restoring') ||
      target.buildId !== getLocalBuild()?.buildId || target.version !== getDisplayVersion()) return false;
  managedStartup = { row, rollback };
  return true;
}
/** Explicit restart preserves the exact old profile's connection intent, not another profile's. */
export function localReinstallConnectionAtLaunch(profileId: string): boolean | undefined {
  return managedStartup ? managedStartup.row.manifest.profileId === profileId && managedStartup.row.manifest.resumeConnection === true : undefined;
}
async function operations(): Promise<DiskOperation[]> {
  if (!root) return [];
  const dir = path.join(root, 'operations');
  try { await privateDirectory(root); await privateDirectory(dir); }
  catch (e) { if (missing(e)) return []; throw e; }
  const ids = (await readdir(dir)).filter(id => UUID.test(id));
  // Only operation directories are read; the unrelated recording/session tree is never scanned.
  const rows: DiskOperation[] = [];
  for (const id of ids) {
    const row = await readOperation(path.join(dir, id), id);
    if (!row) throw new Error('Unverified local operation custody');
    rows.push(row);
  }
  return rows.sort((a, b) => b.manifest.createdAt - a.manifest.createdAt);
}
function historyOf(rows: DiskOperation[]): LocalReinstallHistoryEntry[] {
  return rows.filter(r => terminalLocalPhase(r.status.phase)).slice(0, 30).map(r => ({
    buildId: r.manifest.candidate.buildId, version: r.manifest.candidate.version,
    phase: r.status.phase as LocalReinstallHistoryEntry['phase'], updatedAt: r.status.updatedAt ?? r.manifest.createdAt
  }));
}
export async function localReinstallStatus(): Promise<LocalReinstallStatus> {
  if (!supported()) return status('idle', { supported: false });
  try {
    const rows = await operations();
    const history = historyOf(rows);
    if (authorizing && transient) return { ...transient, history };
    const unsettled = rows.find(r => !r.terminal || (r.status.phase === 'unknown' && !r.retrySafe) ||
      (r.status.phase === 'failed' && !r.retrySafe));
    if (unsettled) return { ...unsettled.status, history };
    const candidate = await selectedCandidate();
    const installed = getLocalBuild();
    if (candidate && newerLocalCandidate(candidate.value, APP_VERSION, installed?.revision ?? 0)) {
      const prior = rows.find(r => r.manifest.candidate.buildId === candidate.value.buildId);
      // Never implicitly retry an ambiguous or failed installation. A new candidate is explicit.
      if (prior && !prior.retrySafe) return { ...prior.status, history };
      return status('ready', { buildId: candidate.value.buildId, candidateVersion: candidate.identity.version, history });
    }
    return rows[0] ? { ...rows[0].status, history } : status('idle', { history });
  } catch { return status('unknown', { message: 'Local update records could not be verified.' }); }
}
export function onLocalReinstallChanged(listener: (s: LocalReinstallStatus) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function initLocalReinstall(userData: string, hooks: Preparation): void {
  root = path.join(userData, 'local-reinstall');
  preparation = hooks;
  if (!supported() || monitor) return;
  const poll = async () => {
    if (reading) return;
    reading = true;
    const owner = generation;
    try {
      const value = await localReinstallStatus();
      if (owner === generation) emit(value);
    } finally { reading = false; }
  };
  monitor = setInterval(() => void poll(), 2_000);
  monitor.unref();
  void poll();
}
export function stopLocalReinstallMonitor(): void { if (monitor) clearInterval(monitor); monitor = undefined; }
async function previousInstaller(): Promise<InstallerIdentity | null> {
  const local = getLocalBuild();
  if (!local) return null;
  try {
    const previous = await loadCandidate(local.buildId);
    if (previous.value.baseVersion !== APP_VERSION || previous.value.revision !== local.revision) return null;
    const [installer, exe, asar] = await Promise.all([
      digestLocalFile(previous.identity.installer), digestLocalFile(process.execPath),
      digestLocalFile(path.join(process.resourcesPath, 'app.asar'))
    ]);
    if (installer !== previous.identity.sha256 || exe !== previous.identity.exeSha256 || asar !== previous.identity.asarSha256) return null;
    return { ...previous.identity, rollbackSafe: true };
  } catch { return null; }
}
async function oldStartTime(): Promise<string> {
  const { stdout } = await exec(powershell(), ['-NoProfile', '-NonInteractive', '-Command',
    `(Get-Process -Id ${process.pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
  { windowsHide: true, timeout: 10_000 });
  const time = stdout.trim();
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/.test(time)) throw new Error('Could not verify the running process lifetime');
  return time;
}
function connectionIntended(): boolean {
  return ['connected', 'offline', 'starting-server', 'connecting-tunnel'].includes(getStatus().state);
}
async function drainForCheckpoint(hooks: Preparation, deadline: number): Promise<void> {
  // Never terminate or rerun a live command to make an installation fit. Refuse and leave CoS open.
  while (inFlightMcpRequests() || inFlightToolCalls() || unifiedExecManager.listProcesses().length || hooks.workspaceBusy()) {
    if (Date.now() >= deadline) throw new Error('Active tools or terminals prevented a safe checkpoint. Finish them before reinstalling.');
    await delay(200);
  }
}
async function beforeDeadline<T>(work: Promise<T>, deadline: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Local reinstall checkpoint deadline expired')), Math.max(0, deadline - Date.now()));
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
async function cancelOperation(op: ActiveOperation): Promise<void> {
  const { dir, manifest } = op;
  await writeLocalJson(path.join(dir, 'cancel.json'), { schemaVersion: 1, operationId: manifest.operationId,
    oldPid: manifest.oldPid, oldStartTimeUtc: manifest.oldStartTimeUtc });
}
async function startSupervisor(dir: string): Promise<{ exit: string | null }> {
  const script = path.join(dir, 'supervisor.ps1');
  const source = path.join(process.resourcesPath, 'local-reinstall-supervisor.ps1');
  await regularFile(source);
  await copyFile(source, script, constants.COPYFILE_EXCL);
  const diagnostic = await open(path.join(dir, 'supervisor-launch.log'), 'wx', 0o600);
  const lifetime: { exit: string | null } = { exit: null };
  try {
    const child = spawn(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-ManifestPath', path.join(dir, 'manifest.json'), '-ShowProgress'], { cwd: dir, detached: true,
      stdio: ['ignore', diagnostic.fd, diagnostic.fd], windowsHide: true });
    child.once('exit', (code, signal) => { lifetime.exit = signal ? `signal ${signal}` : `exit code ${code}`; });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', error => { lifetime.exit = 'process error'; reject(error); });
    });
    child.unref();
    return lifetime;
  } finally { await diagnostic.close(); }
}
async function waitForSupervisor(op: ActiveOperation, lifetime: { exit: string | null }): Promise<void> {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (lifetime.exit) throw new Error(`Supervisor exited before confirming custody (${lifetime.exit}); installation was not started`);
    try {
      const state = await readLocalJson(path.join(op.dir, 'state.json')) as { schemaVersion?: number; operationId?: string; phase?: string; step?: string };
      if (state.schemaVersion !== 1 || state.operationId !== op.manifest.operationId) throw new Error('Invalid supervisor receipt');
      if ((state.phase === 'waiting' && state.step === 'armed') || state.phase === 'armed') return;
      if (state.phase === 'failed' || state.phase === 'blocked' || state.phase === 'manual-intervention') throw new Error('Supervisor refused preflight');
    } catch (e) { if (!missing(e)) throw e; }
    await delay(200);
  }
  throw new Error('Supervisor did not confirm custody; installation was not started');
}

/** Exact approved candidate only. No renderer/agent-controlled executable or arbitrary file path. */
export async function authorizeLocalReinstall(buildId: string): Promise<LocalReinstallStatus> {
  if (!supported() || !preparation || !root || !UUID.test(buildId)) throw new Error('Local updates are unavailable in this build');
  if (authorizing || active) throw new Error('A local update is already being prepared');
  authorizing = true;
  transient = null;
  generation++;
  const hooks = preparation;
  let candidate: Awaited<ReturnType<typeof loadCandidate>> | null = null;
  let op: ActiveOperation | null = null;
  try {
    const projection = await localReinstallStatus();
    if (projection.phase !== 'ready' || projection.buildId !== buildId) throw new Error('The selected local build is no longer available');
    candidate = await loadCandidate(buildId);
    setTransient('preparing', candidate.value, 'Checking the local installer and waiting for active work.');
    if (await digestLocalFile(candidate.identity.installer) !== candidate.identity.sha256) throw new Error('Local installer digest changed');
    const previous = await previousInstaller();
    const profileId = getConfig().tunnel.profileId ?? 'default';
    const beforeBridge = await bridgeStatus();
    const operationId = randomUUID();
    const manifest: LocalReinstallManifest = { schemaVersion: 1, operationId, oldPid: process.pid,
      oldStartTimeUtc: await oldStartTime(), appExe: process.execPath, candidate: candidate.identity,
      previous: candidate.value.baseVersion === APP_VERSION ? previous : null,
      resumeConnection: connectionIntended(),
      profileId, requireBridge: browserExtensionRequired(getConfig()), requireCompanion: beforeBridge.present && beforeBridge.paired,
      createdAt: Date.now() };
    const operationsRoot = path.join(root, 'operations');
    await ensurePrivateDirectory(operationsRoot);
    const dir = path.join(operationsRoot, operationId);
    await mkdir(dir);
    await writeLocalJson(path.join(dir, 'manifest.json'), manifest);
    op = { dir, manifest, phaseFailed: false };
    // The supervisor obtains the exact old process handle and verifies all bytes while CoS still runs.
    const supervisor = await startSupervisor(dir);
    await waitForSupervisor(op, supervisor);
    setLocalReinstallAdmissionClosed(true);
    const deadline = Date.now() + 60_000;
    await drainForCheckpoint(hooks, deadline);
    if ((getConfig().tunnel.profileId ?? 'default') !== profileId) throw new Error('Setup profile changed during preparation');
    await beforeDeadline(hooks.prepareResume(operationId), deadline);
    await beforeDeadline(flushRecorder(), deadline);
    await beforeDeadline(Promise.all([flushSessions(), flushDurable()]), deadline);
    // Check again after the asynchronous storage barrier; an open terminal is never expendable.
    await drainForCheckpoint(hooks, deadline);
    if (Date.now() >= deadline) throw new Error('Local reinstall checkpoint deadline expired');
    if ((getConfig().tunnel.profileId ?? 'default') !== profileId || connectionIntended() !== manifest.resumeConnection) {
      throw new Error('Connection intent changed during local reinstall preparation');
    }
    // A candidate selector changing after approval does not substitute a different installer.
    const armed = await readLocalJson(path.join(dir, 'state.json')) as { schemaVersion?: number; operationId?: string; phase?: string; step?: string };
    if (supervisor.exit || armed.schemaVersion !== 1 || armed.operationId !== operationId || armed.phase !== 'waiting' || armed.step !== 'armed') {
      throw new Error('Supervisor no longer owns this operation');
    }
    active = op;
    setTransient('waiting-for-exit', candidate.value, 'Checkpoint prepared. Closing CoS safely.');
    const result = transient!;
    // Allow the IPC response to leave the renderer before closing its window.
    setImmediate(hooks.quit);
    return result;
  } catch (e) {
    if (op) await cancelOperation(op).catch(() => logWarn('local reinstall: cancellation receipt could not be written; checkpoint remains unauthorized'));
    setLocalReinstallAdmissionClosed(false);
    authorizing = false;
    if (candidate) setTransient('failed', candidate.value, e instanceof Error ? e.message : 'Local update preparation failed');
    logWarn('local reinstall: preparation failed; no installer authorized');
    throw e;
  }
}
export function localReinstallShutdownPhaseFailed(): void { if (active) active.phaseFailed = true; }
export function localReinstallPending(): boolean { return active !== null; }
/** Last shutdown phase: only a strictly successful shutdown can authorize replacing installed bytes. */
export async function commitLocalReinstallCheckpoint(): Promise<void> {
  if (!active) return;
  if (active.phaseFailed || localReinstallDrainIncomplete() || inFlightMcpRequests() || inFlightToolCalls() ||
      unifiedExecManager.listProcesses().length || preparation?.workspaceBusy() ||
      (getConfig().tunnel.profileId ?? 'default') !== active.manifest.profileId) {
    await cancelOperation(active).catch(() => undefined);
    throw new Error('Local reinstall checkpoint is incomplete; replacement refused');
  }
  const { dir, manifest } = active;
  await writeLocalJson(path.join(dir, 'checkpoint.json'), {
    schemaVersion: 1, operationId: manifest.operationId, oldPid: manifest.oldPid,
    oldStartTimeUtc: manifest.oldStartTimeUtc, ready: true
  });
  logInfo('local reinstall: durable checkpoint authorized the independent supervisor');
}

/** Runs only from the exact successor argv; a slow/offline provider does not imply a broken install. */
export async function acknowledgeLocalReinstallStartup(): Promise<void> {
  if (!supported() || !root || !preparation || !managedStartup) return;
  const { row, rollback } = managedStartup;
  const id = row.manifest.operationId;
  const dir = row.dir;
  const target = rollback ? row.manifest.previous : row.manifest.candidate;
  if (!target || target.buildId !== getLocalBuild()?.buildId || target.version !== getDisplayVersion() ||
      (getConfig().tunnel.profileId ?? 'default') !== row.manifest.profileId) return;
  const [exe, asar] = await Promise.all([digestLocalFile(process.execPath), digestLocalFile(path.join(process.resourcesPath, 'app.asar'))]);
  if (exe !== target.exeSha256 || asar !== target.asarSha256) return;
  const until = Date.now() + 120_000;
  while (Date.now() < until) {
    if ((getConfig().tunnel.profileId ?? 'default') !== row.manifest.profileId) return;
    const connection = getStatus();
    const bridge = await bridgeStatus();
    const mcpReady = !row.manifest.resumeConnection || (isServerRunning() && connection.state === 'connected');
    const bridgeReady = !row.manifest.requireBridge || bridge.running;
    const resumeReady = !row.manifest.requireBridge || preparation.resumeReady(id);
    const companionReady = !row.manifest.requireCompanion || preparation.companionReady();
    if (mcpReady && bridgeReady && companionReady && resumeReady && preparation.uiReady()) {
      if ((getConfig().tunnel.profileId ?? 'default') !== row.manifest.profileId) return;
      await writeLocalJson(path.join(dir, rollback ? 'rollback-readiness.json' : 'readiness.json'), {
        schemaVersion: 1, operationId: id, pid: process.pid, version: getDisplayVersion(), buildId: target.buildId,
        exePath: process.execPath, ready: true
      });
      logInfo('local reinstall: successor payload and required connections verified');
      return;
    }
    await delay(500);
  }
  logWarn('local reinstall: successor is running, but required connection readiness is not yet proven');
}
