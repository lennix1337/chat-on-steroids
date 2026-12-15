/** Public projection only: no installer paths, credentials or executable commands. */
export type LocalReinstallPhase =
  | 'idle' | 'ready' | 'preparing' | 'waiting-for-exit' | 'installing' | 'verifying'
  | 'restoring' | 'completed' | 'rolling-back' | 'rolled-back' | 'failed' | 'unknown';

export interface LocalReinstallHistoryEntry {
  buildId: string;
  version: string;
  phase: 'completed' | 'rolled-back' | 'failed' | 'unknown';
  updatedAt: number;
  message?: string;
}

export interface LocalReinstallStatus {
  phase: LocalReinstallPhase;
  /** False when this runtime has no local reinstall supervisor. */
  supported?: boolean;
  /** Exact verified candidate identity. Only ready candidates can be authorized. */
  buildId?: string;
  currentVersion?: string;
  candidateVersion?: string;
  message?: string;
  updatedAt?: number;
  history?: readonly LocalReinstallHistoryEntry[];
}
