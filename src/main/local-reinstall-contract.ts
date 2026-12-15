import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename } from 'node:fs/promises';
import type { LocalReinstallPhase } from '../shared/local-reinstall.js';
import { rawPromises, rawCreateReadStream } from './rawfs.js';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[a-f0-9]{64}$/;
const BASE = /^\d+\.\d+\.\d+$/;
export interface LocalCandidate {
  schema: 1; baseVersion: string; revision: number; buildId: string; installer: string;
  sha256: string; exeSha256: string; asarSha256: string;
}
export interface InstallerIdentity {
  installer: string; sha256: string; exeSha256: string; asarSha256: string; version: string; buildId: string;
  rollbackSafe?: boolean;
}
export interface LocalReinstallManifest {
  schemaVersion: 1; operationId: string; oldPid: number; oldStartTimeUtc: string; appExe: string;
  candidate: InstallerIdentity; previous: InstallerIdentity | null; resumeConnection: boolean;
  profileId: string; requireBridge: boolean; requireCompanion: boolean; createdAt: number;
}
export function candidateVersion(c: Pick<LocalCandidate, 'baseVersion' | 'revision'>): string {
  return `${c.baseVersion} v${c.revision}`;
}
export function parseCandidate(value: unknown, buildId: string): LocalCandidate {
  const c = value as Partial<LocalCandidate> | null;
  if (!c || c.schema !== 1 || c.buildId !== buildId || !UUID.test(buildId) ||
      typeof c.baseVersion !== 'string' || !BASE.test(c.baseVersion) ||
      !Number.isSafeInteger(c.revision) || c.revision! < 1 || c.revision! > 999999 ||
      typeof c.installer !== 'string' || !/^Chat-On-Steroids-Setup-\d+\.\d+\.\d+-v\d+-(x64|arm64)\.exe$/.test(c.installer) ||
      c.installer !== `Chat-On-Steroids-Setup-${c.baseVersion}-v${c.revision}-${process.arch}.exe` ||
      ![c.sha256, c.exeSha256, c.asarSha256].every(s => typeof s === 'string' && SHA.test(s))) {
    throw new Error('Invalid local candidate manifest');
  }
  return c as LocalCandidate;
}
export function newerLocalCandidate(c: LocalCandidate, base: string, revision: number): boolean {
  const a = c.baseVersion.split('.').map(Number), b = base.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return c.revision > revision;
}
export async function regularFile(file: string): Promise<void> {
  // Electron presents app.asar as a virtual directory. Verify the physical payload.
  const s = await rawPromises.lstat(file);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) throw new Error('Local update file is not a private regular file');
}
export async function privateDirectory(dir: string): Promise<void> {
  const s = await rawPromises.lstat(dir);
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error('Local update directory is linked or invalid');
}
export async function readLocalJson(file: string): Promise<unknown> {
  await regularFile(file);
  const s = await rawPromises.lstat(file);
  if (s.size > 64 * 1024) throw new Error('Local update record too large');
  return JSON.parse((await rawPromises.readFile(file, 'utf8')).replace(/^\uFEFF/, '')) as unknown;
}
export async function digestLocalFile(file: string): Promise<string> {
  await regularFile(file);
  const hash = createHash('sha256');
  // Electron's patched fs treats app.asar as a directory; hash the installed bytes.
  for await (const chunk of rawCreateReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export async function writeLocalJson(file: string, data: unknown): Promise<void> {
  const temp = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(data), 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temp, file);
}
export async function ensurePrivateDirectory(dir: string): Promise<void> {
  try { await mkdir(dir); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  await privateDirectory(dir);
}
export function supervisorPhase(phase: unknown, step: unknown): LocalReinstallPhase {
  if (phase === 'failed' && step === 'rolled-back') return 'rolled-back';
  if (phase === 'completed' && step === 'succeeded') return 'completed';
  if (step === 'manual-intervention' || phase === 'blocked') return 'unknown';
  if (phase === 'failed') return 'failed';
  if (phase === 'rollback' || String(phase).startsWith('rollback-')) return 'rolling-back';
  if (phase === 'waiting' || phase === 'armed') return 'waiting-for-exit';
  if (phase === 'installing' || phase === 'candidate-installing' || phase === 'candidate-launching') return 'installing';
  if (phase === 'verifying' || phase === 'candidate-installed') return 'verifying';
  if (phase === 'resuming' || phase === 'successor-launching' || phase === 'successor-starting') return 'restoring';
  if (phase === 'preparing') return 'preparing';
  return 'unknown';
}
export function terminalLocalPhase(phase: LocalReinstallPhase): phase is 'completed' | 'rolled-back' | 'failed' | 'unknown' {
  return phase === 'completed' || phase === 'rolled-back' || phase === 'failed' || phase === 'unknown';
}
