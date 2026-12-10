/** Bounded, opt-in observation of explicitly named local source files. */
export interface ValidationRevisionSnapshot {
  workdir: string;
  paths: string[];
  capturedAt: number;
  /** Exact bytes and scoped path identity; no source text. Missing means unavailable. */
  revision?: string;
  reason?: 'invalid-paths' | 'permission' | 'unavailable';
}

export interface ValidationRevisionEvidence {
  before: ValidationRevisionSnapshot;
  after: ValidationRevisionSnapshot | null;
  exitCode: number | null;
  state: 'unchanged' | 'changed' | 'unavailable' | 'pending';
}

export function compareValidationRevisions(before: ValidationRevisionSnapshot, after: ValidationRevisionSnapshot): 'unchanged' | 'changed' | 'unavailable' {
  if (!before.revision || !after.revision) return 'unavailable';
  if (before.workdir !== after.workdir || JSON.stringify(before.paths) !== JSON.stringify(after.paths)) return 'unavailable';
  return before.revision === after.revision ? 'unchanged' : 'changed';
}
