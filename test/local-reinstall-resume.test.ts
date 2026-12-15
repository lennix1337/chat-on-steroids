import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  profile: 'profile-a', snapshot: null as unknown,
  snapshotTurns: vi.fn(), restoreTurns: vi.fn(), write: vi.fn()
}));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ tunnel: { profileId: mocks.profile } }) }));
vi.mock('../src/main/durable.js', () => ({ readDurable: async () => mocks.snapshot,
  writeDurableNow: async (name: string, value: unknown) => { mocks.write(name, value); mocks.snapshot = value; } }));
vi.mock('../src/main/bridge.js', () => ({ snapshotLocalReinstallTurns: mocks.snapshotTurns, restoreLocalReinstallTurns: mocks.restoreTurns }));

const operation = '11111111-1111-4111-8111-111111111111';
const otherOperation = '22222222-2222-4222-8222-222222222222';
const args = [`--local-reinstall-operation=${operation}`];
const turn = () => ({ sessionId: '33333333-3333-4333-8333-333333333333', conversationId: '44444444-4444-4444-8444-444444444444',
  turnId: 'turn-a', questionId: 'question-a', evidenceAt: Date.now() - 5_000, until: Date.now() + 60_000, model: 'other' });

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.profile = 'profile-a';
  mocks.snapshot = null;
  mocks.snapshotTurns.mockResolvedValue([turn()]);
  mocks.restoreTurns.mockResolvedValue(1);
});

describe('local reinstall resume checkpoint', () => {
  it('restores only matching explicit restart and consumes the checkpoint once', async () => {
    const resume = await import('../src/main/local-reinstall-resume.js');
    await resume.prepareLocalReinstallResume(operation);
    const stored = mocks.snapshot;
    await resume.restoreLocalReinstallResume(['--reinstalled']);
    await resume.restoreLocalReinstallResume([`--local-reinstall-operation=${otherOperation}`]);
    mocks.profile = 'profile-b';
    await resume.restoreLocalReinstallResume(args);
    expect(mocks.restoreTurns).not.toHaveBeenCalled();
    expect(mocks.snapshot).toBe(stored);
    mocks.profile = 'profile-a';
    resume.noteLocalReinstallCompanionReady();
    expect(resume.localReinstallResumeStatus().companionReady).toBe(false);
    await resume.restoreLocalReinstallResume(args);
    expect(mocks.restoreTurns).toHaveBeenCalledTimes(1);
    expect(mocks.snapshot).toBeNull();
    expect(resume.localReinstallResumeStatus()).toMatchObject({ operationId: operation, restored: 1, skipped: 0, companionReady: false });
    resume.noteLocalReinstallCompanionReady();
    expect(resume.localReinstallResumeStatus().companionReady).toBe(true);
    await resume.restoreLocalReinstallResume(args);
    expect(mocks.restoreTurns).toHaveBeenCalledTimes(1);
  });

  it('rejects duplicate identities, stale snapshots, ambiguous launch flags and future evidence', async () => {
    const resume = await import('../src/main/local-reinstall-resume.js');
    const now = Date.now();
    const saved = { version: 1, operationId: operation, profileId: mocks.profile, capturedAt: now, turns: [turn()] };
    expect(resume.validateLocalReinstallSnapshot(saved, operation, mocks.profile, now)).not.toBeNull();
    expect(resume.validateLocalReinstallSnapshot({ ...saved, turns: [turn(), turn()] }, operation, mocks.profile, now)).toBeNull();
    expect(resume.validateLocalReinstallSnapshot(saved, operation, mocks.profile, now + resume.LOCAL_REINSTALL_RESUME_MAX_AGE + 1)).toBeNull();
    expect(resume.validateLocalReinstallSnapshot({ ...saved, turns: [{ ...turn(), evidenceAt: now + 1 }] }, operation, mocks.profile, now)).toBeNull();
    expect(resume.localReinstallOperation([...args, ...args])).toBeNull();
  });
});
