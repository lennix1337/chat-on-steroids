/** Explicit local installer restart checkpoint. The bridge retains all delivery authority. */
import { getConfig } from './config.js';
import { readDurable, writeDurableNow } from './durable.js';
import { snapshotLocalReinstallTurns, restoreLocalReinstallTurns } from './bridge.js';

export const LOCAL_REINSTALL_RESUME_STATE = 'local-reinstall-resume';
export const LOCAL_REINSTALL_RESUME_MAX_AGE = 60 * 60_000;
export interface LocalReinstallTurn {
  sessionId: string;
  conversationId: string;
  turnId: string;
  questionId: string;
  evidenceAt: number;
  until: number;
  model: 'pro' | 'other' | 'unknown';
  deliberate?: true;
}
interface Snapshot {
  version: 1;
  operationId: string;
  profileId: string;
  capturedAt: number;
  turns: LocalReinstallTurn[];
}
const uuid = (value: unknown): value is string => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const identity = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200;
const timestamp = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function localReinstallOperation(argv: readonly string[]): string | null {
  const matches = argv.filter(arg => arg.startsWith('--local-reinstall-operation='));
  if (matches.length !== 1) return null;
  const id = matches[0]!.slice('--local-reinstall-operation='.length);
  return uuid(id) ? id : null;
}

/** One explicit operation, one setup profile, one bounded restart window. */
export function validateLocalReinstallSnapshot(value: unknown, operationId: string, profileId: string, now: number): Snapshot | null {
  if (!value || typeof value !== 'object') return null;
  const saved = value as Partial<Snapshot>;
  if (saved.version !== 1 || !uuid(saved.operationId) || saved.operationId !== operationId ||
      saved.profileId !== profileId || !timestamp(saved.capturedAt) || saved.capturedAt > now ||
      now - saved.capturedAt > LOCAL_REINSTALL_RESUME_MAX_AGE || !Array.isArray(saved.turns) || saved.turns.length > 256) return null;
  const seen = new Set<string>();
  const sessions = new Set<string>();
  for (const turn of saved.turns) {
    if (!turn || !uuid(turn.sessionId) || !uuid(turn.conversationId) || !identity(turn.turnId) || !identity(turn.questionId) ||
        !timestamp(turn.evidenceAt) || turn.evidenceAt > saved.capturedAt || !timestamp(turn.until) ||
        turn.until < turn.evidenceAt || !['pro', 'other', 'unknown'].includes(turn.model) ||
        (turn.deliberate !== undefined && turn.deliberate !== true) ||
        seen.has(turn.conversationId) || sessions.has(turn.sessionId)) return null;
    seen.add(turn.conversationId);
    sessions.add(turn.sessionId);
  }
  return saved as Snapshot;
}

export interface LocalReinstallResumeStatus {
  operationId: string | null;
  prepared: boolean;
  restored: number;
  skipped: number;
  restoredAt: number | null;
  companionReady: boolean;
}
let status: LocalReinstallResumeStatus = { operationId: null, prepared: false, restored: 0, skipped: 0,
  restoredAt: null, companionReady: false };
export function localReinstallResumeStatus(): LocalReinstallResumeStatus { return { ...status }; }
export function noteLocalReinstallCompanionReady(): void {
  if (status.operationId && status.restoredAt !== null) status.companionReady = true;
}

/** Called only by the authorized installation operation after admission is closed. */
export async function prepareLocalReinstallResume(operationId: string): Promise<void> {
  if (!uuid(operationId)) throw new Error('Invalid local reinstall operation');
  const profileId = getConfig().tunnel.profileId ?? 'default';
  const turns = await snapshotLocalReinstallTurns();
  const capturedAt = Date.now();
  if ((getConfig().tunnel.profileId ?? 'default') !== profileId) throw new Error('Setup profile changed during reinstall preparation');
  const snapshot = { version: 1, operationId, profileId, capturedAt, turns };
  if (!validateLocalReinstallSnapshot(snapshot, operationId, profileId, capturedAt)) throw new Error('Invalid local reinstall checkpoint');
  await writeDurableNow(LOCAL_REINSTALL_RESUME_STATE, snapshot);
  status = { operationId, prepared: true, restored: 0, skipped: 0, restoredAt: null, companionReady: false };
}

/** The bridge calls this behind its startup admission barrier, after command recovery. */
export async function restoreLocalReinstallResume(argv: readonly string[] = process.argv): Promise<void> {
  const operationId = localReinstallOperation(argv);
  if (!operationId || (status.operationId === operationId && status.restoredAt !== null)) return;
  const profileId = getConfig().tunnel.profileId ?? 'default';
  const saved = validateLocalReinstallSnapshot(await readDurable<unknown>(LOCAL_REINSTALL_RESUME_STATE), operationId, profileId, Date.now());
  if (!saved) return;
  if ((getConfig().tunnel.profileId ?? 'default') !== profileId) return;
  const restored = await restoreLocalReinstallTurns(saved.turns);
  // No Send or browser action was authorized by restoring the activity grants.
  // The existing command/outbox ledgers own every subsequent action and receipt.
  await writeDurableNow(LOCAL_REINSTALL_RESUME_STATE, null);
  status = { operationId, prepared: true, restored, skipped: saved.turns.length - restored,
    restoredAt: Date.now(), companionReady: false };
}
