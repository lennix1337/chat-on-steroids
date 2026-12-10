import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import {
  bindConversation, cancelDependentSpawnsForPrime, onSpawnRequest, onSwarmPersistNow, pendingWorkerSpawns,
  persistCriticalSwarmNow, primeWaitDependencyState, queuedDependentSpawnsForCaller, releaseQuiescentRun,
  resetAgentsForTests, restoreSwarm, snapshotSwarm, spawn, stageFinishAgent, waitForPrimeReport,
  offerMessages, acknowledgeOffers, PRIME_ID
} from '../src/main/agents.js';
import { drainDependentSpawns, spawnAgentWorkers } from '../src/main/agent-admission.js';
import { initSessionStore, resetSessionStoreForTests } from '../src/main/session/store.js';
import { resetWorkspaces } from '../src/main/workspace.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const prime = { conversationId: 'dependent-prime' };
let directory: string;
let durable: ReturnType<typeof snapshotSwarm>;
const queue = (dependency: { worker_id: string; assignment_id: string }, task = 'use prepared result') =>
  spawnAgentWorkers({ caller: prime, workers: [{ task }], depends_on: [dependency], queue_dependencies: true }, async () => null, () => false);

async function config(maxWorkers = 1, globalMaxWorkers = 0) {
  const defaults = defaultConfig();
  await saveConfig({ ...defaults, multiAgent: { ...defaults.multiAgent, enabled: true, maxWorkers, globalMaxWorkers } });
}

function predecessor() {
  const first = spawn({ caller: prime, workers: [{ task: 'prepare inputs' }] });
  expect(bindConversation('worker-1', 'dependent-worker')).toBe(true);
  return { runId: first.runId, dependency: { worker_id: 'worker-1', assignment_id: first.created[0]!.assignmentId! } };
}

async function complete(dependency: { assignment_id: string }, outcome: 'success' | 'failed' | 'cancelled' = 'success') {
  const staged = stageFinishAgent({ conversationId: 'dependent-worker' }, 'predecessor report', { assignment_id: dependency.assignment_id, outcome });
  expect(await persistCriticalSwarmNow()).toBe(true);
  staged.commit();
}

function restore() {
  const saved = structuredClone(durable);
  resetAgentsForTests();
  onSwarmPersistNow(async snapshot => { durable = structuredClone(snapshot); });
  restoreSwarm(saved);
}

beforeAll(async () => {
  directory = await makeTempDir('cos-dependent-spawns-');
  initConfigPath(directory);
  initSessionStore(directory);
});

beforeEach(async () => {
  resetAgentsForTests();
  resetWorkspaces();
  await config();
  durable = null;
  onSwarmPersistNow(async snapshot => { durable = structuredClone(snapshot); });
});

afterAll(async () => {
  resetAgentsForTests();
  resetSessionStoreForTests();
  await removeTempDir(directory);
});

describe('durable opt-in dependency queue', () => {
  it('queues without opening, reuses an identical retry, and admits exactly once after restart', async () => {
    const { runId, dependency } = predecessor();
    const opened = vi.fn();
    onSpawnRequest(opened);
    const pending = await queue(dependency);
    expect(pending.created).toEqual([]);
    expect(pending.queued?.status).toBe('pending');
    expect((await queue(dependency)).queued?.id).toBe(pending.queued?.id);
    expect(opened).not.toHaveBeenCalled();
    await drainDependentSpawns();
    expect(opened).not.toHaveBeenCalled();
    expect(primeWaitDependencyState(prime.conversationId, runId, [dependency])).toBe('pending');
    restore();
    await complete(dependency);
    releaseQuiescentRun({}, runId);
    expect(primeWaitDependencyState(prime.conversationId, runId, [dependency])).toBe('settled');
    const resumed = vi.fn();
    onSpawnRequest(resumed);
    await Promise.all([drainDependentSpawns(), drainDependentSpawns()]);
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(pendingWorkerSpawns().map(worker => worker.id)).toEqual(['worker-2']);
    expect(queuedDependentSpawnsForCaller(prime)).toEqual([expect.objectContaining({ id: pending.queued?.id, status: 'admitted', worker_ids: ['worker-2'] })]);
    restore();
    const afterRestart = vi.fn();
    onSpawnRequest(afterRestart);
    expect(afterRestart).toHaveBeenCalledTimes(1); // same invited worker, normal bootstrap recovery
    await drainDependentSpawns();
    expect(afterRestart).toHaveBeenCalledTimes(1);
    expect((await queue(dependency)).queued?.status).toBe('admitted');
    expect(pendingWorkerSpawns().map(worker => worker.id)).toEqual(['worker-2']);
  });

  it('keeps a ready batch pending until the global cap frees a slot and reports pending wait', async () => {
    await config(1, 1);
    const { runId, dependency } = predecessor();
    await queue(dependency);
    await complete(dependency);
    offerMessages(PRIME_ID, false, runId);
    acknowledgeOffers(PRIME_ID, false, Number.POSITIVE_INFINITY, runId);
    releaseQuiescentRun({}, runId);
    const other = { conversationId: 'different-prime' };
    const otherRun = spawn({ caller: other, workers: [{ task: 'occupy the sole global slot' }] });
    expect(bindConversation('worker-1', 'other-worker', otherRun.runId)).toBe(true);
    await drainDependentSpawns();
    expect(queuedDependentSpawnsForCaller(prime)[0]?.status).toBe('pending');
    expect(await waitForPrimeReport(prime, Date.now(), 5)).toBe('timeout');
    const staged = stageFinishAgent({ conversationId: 'other-worker' }, 'done');
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    await drainDependentSpawns();
    expect(queuedDependentSpawnsForCaller(prime)[0]?.status).toBe('admitted');
  });

  it.each(['failed', 'cancelled'] as const)('settles an unsuccessful predecessor (%s) without creating a successor', async outcome => {
    const { dependency } = predecessor();
    await queue(dependency);
    await complete(dependency, outcome);
    await drainDependentSpawns();
    expect(queuedDependentSpawnsForCaller(prime)[0]).toMatchObject({ status: 'failed', reason: expect.stringContaining('DEPENDENCY_UNSUCCESSFUL') });
    expect(pendingWorkerSpawns()).toEqual([]);
    restore();
    await drainDependentSpawns();
    expect(queuedDependentSpawnsForCaller(prime)[0]?.status).toBe('failed');
    expect(pendingWorkerSpawns()).toEqual([]);
  });

  it('durably cancels every queued batch on Stop even when predecessors later succeed', async () => {
    const { dependency } = predecessor();
    await queue(dependency, 'one successor');
    await queue(dependency, 'another successor');
    expect(await cancelDependentSpawnsForPrime(prime.conversationId)).toBe(2);
    restore();
    await complete(dependency);
    await drainDependentSpawns();
    expect(queuedDependentSpawnsForCaller(prime).map(batch => batch.status)).toEqual(['failed', 'failed']);
    expect(pendingWorkerSpawns()).toEqual([]);
  });

  it('fences a queued spawn whose workspace lookup was still pending when Stop arrived', async () => {
    const { dependency } = predecessor();
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const pending = spawnAgentWorkers({ caller: prime, workers: [{ task: 'late successor' }],
      depends_on: [dependency], queue_dependencies: true }, async () => { await waiting; return null; }, () => false);
    const rejected = expect(pending).rejects.toThrow(/DEPENDENCY_CANCELLED/);
    await cancelDependentSpawnsForPrime(prime.conversationId);
    release();
    await rejected;
    expect(queuedDependentSpawnsForCaller(prime)).toEqual([]);
    await complete(dependency);
    await drainDependentSpawns();
    expect(pendingWorkerSpawns()).toEqual([]);
  });

  it('withdraws a successor whose admission write races the user stopping the prime', async () => {
    const { runId, dependency } = predecessor();
    await queue(dependency);
    await complete(dependency);
    releaseQuiescentRun({}, runId);
    const opened = vi.fn();
    onSpawnRequest(opened);
    let enterWrite!: () => void;
    const entered = new Promise<void>(resolve => { enterWrite = resolve; });
    let releaseWrite!: () => void;
    const released = new Promise<void>(resolve => { releaseWrite = resolve; });
    let paused = false;
    onSwarmPersistNow(async snapshot => {
      durable = structuredClone(snapshot);
      if (!paused && snapshot?.activeRuns?.some(run => run.agents.some(row => row.info.id === 'worker-2'))) {
        paused = true;
        enterWrite();
        await released;
      }
    });
    const admitting = drainDependentSpawns();
    await entered;
    const cancelled = cancelDependentSpawnsForPrime(prime.conversationId);
    releaseWrite();
    await Promise.all([admitting, cancelled]);
    expect(opened).not.toHaveBeenCalled();
    expect(primeWaitDependencyState(prime.conversationId, runId, [dependency])).toBe('settled');
    expect(queuedDependentSpawnsForCaller(prime)[0]?.status).toBe('failed');
    restore();
    await drainDependentSpawns();
    expect(pendingWorkerSpawns()).toEqual([]);
    expect(queuedDependentSpawnsForCaller(prime)[0]?.status).toBe('failed');
  });

  it('does not publish a queued batch if its acceptance write fails', async () => {
    const { dependency } = predecessor();
    let failed = false;
    onSwarmPersistNow(async snapshot => {
      if (!failed) { failed = true; throw new Error('test write failed'); }
      durable = structuredClone(snapshot);
    });
    await expect(queue(dependency)).rejects.toThrow(/acceptance barrier/);
    expect(queuedDependentSpawnsForCaller(prime)).toEqual([]);
    restore();
    await complete(dependency);
    await drainDependentSpawns();
    expect(pendingWorkerSpawns()).toEqual([]);
  });
});
