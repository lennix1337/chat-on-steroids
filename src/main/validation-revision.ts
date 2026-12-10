import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { effectiveCapabilities, getConfig } from './config.js';
import { rawPromises as fs } from './rawfs.js';
import { isContained, nativePathIdentity, resolvePath } from './sandbox.js';
import { maskSecrets } from './secrets-shield.js';
import type { ValidationRevisionSnapshot } from '../shared/validation-revision.js';

export const MAX_VALIDATION_PATHS = 12;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * MAX_FILE_BYTES;

export function sameSourceFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Shared bounded read for project documentation and explicit validation snapshots. */
export async function readBoundedSource(real: string, maxBytes: number, revalidate: () => Promise<void>) {
  const before = await fs.lstat(real);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes) throw new Error('Source unavailable');
  const handle = await fs.open(real, 'r');
  try {
    const stat = await handle.stat();
    if (!sameSourceFile(before, stat)) throw new Error('Source changed while opening');
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error('Source changed while reading');
      offset += bytesRead;
    }
    await revalidate();
    if (!sameSourceFile(stat, await handle.stat()) || !sameSourceFile(stat, await fs.lstat(real))) throw new Error('Source changed while reading');
    return { data, stat, revision: createHash('sha256').update(data).digest('hex') };
  } finally { await handle.close(); }
}

/** Relative exact files only. No globs, traversal, aliases, secrets, or remote paths. */
function sourcePaths(paths: readonly string[]): string[] | null {
  if (!paths.length || paths.length > MAX_VALIDATION_PATHS) return null;
  const result: string[] = [];
  for (const input of paths) {
    if (typeof input !== 'string' || !input.length || input.length > 500 || /[\u0000-\u001f\u007f:*?<>|\x22]/.test(input)) return null;
    const value = input.replace(/\\/g, '/');
    const segments = value.split('/');
    if (segments.some(segment => !segment || segment === '.' || segment === '..' ||
      /^\.git$/i.test(segment) || /^\.env(?:\.|$)/i.test(segment) || /(?:^|[._-])(?:secrets?|credentials?|passwords?|private.key)(?:[._-]|$)/i.test(segment))) return null;
    result.push(value);
  }
  if (new Set(result.map(value => process.platform === 'win32' ? value.toLowerCase() : value)).size !== result.length) return null;
  return result.sort();
}

function canRead(): boolean { return effectiveCapabilities(getConfig()).read; }

/** Captures one bounded local path set, not a whole tree or dependency closure. */
export async function captureValidationRevision(workdir: string, paths: readonly string[], expectedReal?: string): Promise<ValidationRevisionSnapshot> {
  const normalized = sourcePaths(paths);
  const snapshot: ValidationRevisionSnapshot = { workdir, paths: normalized ?? [], capturedAt: Date.now() };
  if (!normalized) return { ...snapshot, reason: 'invalid-paths' };
  if (!canRead()) return { ...snapshot, reason: 'permission' };
  try {
    const root = await resolvePath(getConfig().roots, workdir);
    if (expectedReal !== undefined && nativePathIdentity(root.real) !== nativePathIdentity(expectedReal))
      return { ...snapshot, reason: 'unavailable' };
    snapshot.workdir = root.virtual;
    const rootStat = await fs.lstat(root.real);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Source folder unavailable');
    const rootIdentity = nativePathIdentity(root.real);
    const verifyRoot = async (): Promise<void> => {
      if (!canRead()) throw new Error('Read permission revoked');
      const current = await resolvePath(getConfig().roots, root.virtual);
      const stat = await fs.lstat(current.real);
      if (nativePathIdentity(current.real) !== rootIdentity || !stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== rootStat.dev || stat.ino !== rootStat.ino) throw new Error('Source folder changed');
    };
    const verifyPath = async (relative: string): Promise<string> => {
      await verifyRoot();
      const target = await resolvePath(getConfig().roots, relative, { base: root.virtual });
      const segments = relative.split('/');
      let lexical = root.real;
      for (const segment of segments) {
        lexical = path.join(lexical, segment);
        if ((await fs.lstat(lexical)).isSymbolicLink()) throw new Error('Links are not validation sources');
      }
      if (!isContained(root.real, target.real) || nativePathIdentity(target.real) !== nativePathIdentity(lexical)) throw new Error('Source location changed');
      return target.real;
    };
    const hash = createHash('sha256').update(JSON.stringify([rootIdentity, rootStat.dev, rootStat.ino]));
    const observed: Array<{ relative: string; real: string; stat: Stats }> = [];
    let remaining = MAX_TOTAL_BYTES;
    for (const relative of normalized) {
      const real = await verifyPath(relative);
      const { data, stat, revision } = await readBoundedSource(real, Math.min(MAX_FILE_BYTES, remaining), async () => {
        if (nativePathIdentity(await verifyPath(relative)) !== nativePathIdentity(real)) throw new Error('Source location changed');
      });
      // Do not publish a digest of recognized credentials, even though the raw content is omitted.
      const decoded = data.toString('utf8');
      if (maskSecrets(decoded).masked.length || /-----BEGIN [^\n]*PRIVATE KEY/.test(decoded)) throw new Error('Source contains credentials');
      remaining -= data.length;
      observed.push({ relative, real, stat });
      hash.update(JSON.stringify([relative, revision]));
    }
    // The files were read serially. Recheck all observations before claiming this snapshot.
    for (const { relative, real, stat } of observed) {
      if (nativePathIdentity(await verifyPath(relative)) !== nativePathIdentity(real) || !sameSourceFile(stat, await fs.lstat(real))) throw new Error('Source changed during capture');
    }
    await verifyRoot();
    return { ...snapshot, capturedAt: Date.now(), revision: hash.digest('hex') };
  } catch { return { ...snapshot, reason: canRead() ? 'unavailable' : 'permission' }; }
}
