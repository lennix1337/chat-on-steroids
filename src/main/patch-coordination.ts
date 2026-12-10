import path from 'node:path';

/** Process-local reservations for connector patches. The caller supplies already authorized,
 * canonical local paths and holds the reservation through verification, execution and rollback.
 * A separate worktree has separate paths. Arbitrary shell commands and external editors do not
 * participate; the patch's existing snapshot and rollback checks still apply. */
const active = new Set<string>();

function pathKey(real: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? path.win32.normalize(real).toLowerCase() : path.posix.normalize(real);
}

export type PatchReservation = { release(): void } | { conflicts: string[] };

export function reserveLocalPatchPaths(
  paths: ReadonlyMap<string, string>,
  platform: NodeJS.Platform = process.platform
): PatchReservation {
  const entries = new Map([...paths].map(([real, virtual]) => [pathKey(real, platform), virtual]));
  const conflicts = [...entries].filter(([key]) => active.has(key)).map(([, virtual]) => virtual);
  if (conflicts.length) return { conflicts: conflicts.slice(0, 8) };
  for (const key of entries.keys()) active.add(key);
  let released = false;
  return { release() {
    if (released) return;
    released = true;
    for (const key of entries.keys()) active.delete(key);
  } };
}

// Forget old evidence rather than retaining every source path ever read. Eviction can lose a
// warning, but the increasing process-local sequence never turns eviction into a false conflict.
const MAX_CHANGED_PATHS = 4096;
const MAX_READ_OBSERVATIONS = 8192;
const changed = new Map<string, number>();
const observed = new Map<string, number>();
let generation = 0;

function remember(map: Map<string, number>, key: string, value: number, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

function observationKey(caller: string, key: string): string {
  return JSON.stringify([caller, key]);
}

export type LocalPatchRead = Readonly<{ key: string; generation: number }>;

/** Capture before reading bytes, so a patch committing during the read cannot make old bytes
 * appear current. This token is not retained until the owner reports a successful text read. */
export function beginLocalPatchRead(real: string, platform: NodeJS.Platform = process.platform): LocalPatchRead {
  return { key: pathKey(real, platform), generation };
}

/** Caller must be the exact proven conversation/session, stable across its tool requests. */
export function noteLocalPatchRead(caller: string, observation: LocalPatchRead): void {
  if (!caller) return;
  remember(observed, observationKey(caller, observation.key), observation.generation, MAX_READ_OBSERVATIONS);
}

/** Call while holding the path reservation, before verification or writes. Only previously
 * observed paths with retained proof of a newer successful connector patch are refused. */
export function staleLocalPatchPaths(caller: string, paths: ReadonlyMap<string, string>, platform: NodeJS.Platform = process.platform): string[] {
  if (!caller) return [];
  const stale: string[] = [];
  const seen = new Set<string>();
  for (const [real, virtual] of paths) {
    const key = pathKey(real, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    const readAt = observed.get(observationKey(caller, key));
    const changedAt = changed.get(key);
    if (readAt !== undefined && changedAt !== undefined && changedAt > readAt) stale.push(virtual);
    if (stale.length === 8) break;
  }
  return stale;
}

/** Record real paths from a successful exact patch delta, before releasing the reservation.
 * A proven writer knows its own change, so advance its existing observations only. No data
 * from arbitrary shell writes, external editors or remote file systems is inferred here. */
export function noteLocalPatchChanges(paths: Iterable<string>, platform: NodeJS.Platform = process.platform, caller?: string): void {
  const keys = new Set(Array.from(paths, real => pathKey(real, platform)));
  if (!keys.size) return;
  const next = ++generation;
  for (const key of keys) {
    remember(changed, key, next, MAX_CHANGED_PATHS);
    if (caller) {
      const own = observationKey(caller, key);
      if (observed.has(own)) remember(observed, own, next, MAX_READ_OBSERVATIONS);
    }
  }
}
