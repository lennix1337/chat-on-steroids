import nodePath from 'node:path';
import { effectiveCapabilities, getConfig } from './config.js';
import { noteAgentContextTokens, persistCriticalSwarmNow, stageSpawn, markStagedWorkerWorktree, swarmStateForCaller,
  stageDependentSpawn, pendingDependentSpawnInputs, failDependentSpawn, requestWorkerBootstraps,
  beginDependentSpawnRequest,
  type Caller, type SpawnInput, type SpawnResult } from './agents.js';
import { logWarn } from './logger.js';
import { primeWorkspace, setWorkspaceFor } from './workspace.js';
import { findSessionByConversation } from './session/store.js';
import { getSessionProject } from './projects.js';
import { conversationAccessRefusal } from './session/conversation-access.js';
import { isChatBlocked } from './session/blocked-chats.js';
import { resolvePath } from './sandbox.js';
import { isGitRepository } from './toolchain.js';
import { allocWorkerWorkspace, validateWorkerWorkspaceLease, WorkerWorktreeError, type WorkerWorktreeLease, type WorkerWorkspace } from './worktrees/index.js';

/**
 * Re-measures how full each sleeping worker's chat is before status or a possible wake.
 *
 * The context ceiling is what makes a stop final, and it is measured from the app's own
 * durable session for that conversation rather than from anything a model reported. The
 * broker keeps the figure in memory and in its snapshot, but a chat that grew while this app
 * was not running, or one whose snapshot predates the measurement entirely, would otherwise
 * be woken into a conversation with no room left in it. Reading it again before a wake makes
 * the ceiling survive a crash rather than a restart quietly handing back a worker the prime
 * was already told was finished.
 */
export async function measureSleepingWorkers(caller: Caller): Promise<void> {
  const state = swarmStateForCaller(caller);
  if (state.agents.length === 0) return;
  const chats = [...new Set(state.agents.flatMap(info =>
    info.role === 'worker' && info.state === 'sleeping' && info.conversationId ? [info.conversationId] : []))];
  // Read independent sessions concurrently, but bound disk work when several retained
  // families are visible. Apply the measurements in their original order.
  for (let offset = 0; offset < chats.length; offset += 8) {
    const batch = chats.slice(offset, offset + 8);
    const summaries = await Promise.all(batch.map(chat => findSessionByConversation(chat, { requireUnique: true }).catch(() => null)));
    for (const [index, summary] of summaries.entries()) {
      if (summary) noteAgentContextTokens(batch[index]!, summary.contextTokens);
    }
  }
  // Measurement is usually telemetry, but crossing the worker ceiling revokes durable revival
  // authority and can terminalize a parked worker. `status` also calls this helper, so there is
  // no later message/spawn acceptance barrier we can rely on: make every critical revision seen
  // through the end of measurement durable before publishing the resulting state to the model.
  try {
    if (!(await persistCriticalSwarmNow())) {
      throw new Error('the broker has no immediate durable persistence sink');
    }
  } catch (error) {
    throw new Error(
      `Worker context/revival state could not cross its durable barrier. Retry the agents call. (${error instanceof Error ? error.message : String(error)})`
    );
  }
}

/** Publish a staged broker mutation only after its exact revision is durable. */
export async function acceptAgentMutation(
  staged: { commit(): void | boolean; rollback(): void },
  failure: string,
  commitFailure: string = failure,
  admission?: { validate(): Promise<void>; assertCurrent(): void }
): Promise<void> {
  try {
    let durable: boolean;
    try {
      durable = await persistCriticalSwarmNow();
    } catch (error) {
      throw new Error(`${failure} (${error instanceof Error ? error.message : String(error)})`);
    }
    if (!durable) throw new Error(failure);
    // The durable write itself awaits filesystem IO. Recheck live ownership after it,
    // then check the current policy synchronously beside the broker's commit.
    if (admission) {
      await admission.validate();
      admission.assertCurrent();
    }
    if (staged.commit() === false) throw new Error(commitFailure);
  } catch (error) {
    staged.rollback();
    if (admission) {
      // A rejected admission can happen after the persistence sink successfully wrote
      // the staged topology. Publish the compensating rollback before returning the
      // rejection, otherwise an immediate restart could restore unaccepted workers.
      try {
        if (!(await persistCriticalSwarmNow())) {
          throw new Error('the broker has no immediate durable persistence sink');
        }
      } catch (rollbackError) {
        throw new Error(`Worker admission rollback could not be made durable (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`);
      }
    }
    throw error;
  }
}

/** Allocate and accept new workers before publishing their workspaces or opening chats. */
export async function spawnAgentWorkers(
  input: SpawnInput,
  workspace: () => Promise<WorkerWorkspace | null>,
  canIsolate: () => boolean,
  admission?: { validate(): Promise<void>; assertCurrent(): void; workspace?: WorkerWorkspace | null }
): Promise<SpawnResult & { isolationNotes: string[] }> {
  admission?.assertCurrent();
  if (input.queue_dependencies) {
    const request = beginDependentSpawnRequest(input.caller.conversationId);
    try {
      const source = await workspace();
      request.assertCurrent();
      admission?.assertCurrent();
      if (isChatBlocked(input.caller.conversationId)) throw new Error('DEPENDENCY_CANCELLED: prime chat blocked.');
      const queued = stageDependentSpawn({ ...input, dependentWorkspace: source });
      await acceptAgentMutation(queued, 'The queued dependency batch could not cross its durable acceptance barrier.', undefined, {
        validate: async () => { await admission?.validate(); },
        assertCurrent: () => { request.assertCurrent(); admission?.assertCurrent(); }
      });
      return { created: [], becamePrime: false, runId: queued.runId, queued: queued.queued, isolationNotes: [] };
    } finally { request.release(); }
  }
  const staged = stageSpawn(input);
  // Newly staged admissions alone may own Git branches. A repeated spawn may show
  // existing workers in `created`, but must never reallocate their checkouts.
  const allocated: WorkerWorktreeLease[] = [];
  const admittedLeases: WorkerWorktreeLease[] = [];
  const isolationNotes: string[] = [];
  let sourceDirty = false;
  let allocationAttempted = false;
  try {
    // The Goal step reviewer (#1832) reads the step's uncommitted changes, so it never gets a checkout of its own.
    if (staged.newlyStaged && input.workers.every(worker => worker.reviewer === true)) {
      isolationNotes.push('The reviewer works in the Goal chat\'s own folder, so it sees the step\'s uncommitted changes.');
    } else if (staged.newlyStaged && getConfig().multiAgent.autoWorktrees === true) {
      // A selected Local Project is durable even before this prime has made its first
      // file call. Fetch that binding explicitly instead of relying on the cwd cache.
      const source = await workspace();
      // Unfiled chats without any selected/learned folder can still delegate ordinary
      // work. Once a source exists, a Git checkout must pass strict isolation checks.
      // A server folder (#1469) has no checkout on this computer to branch from; its path may even
      // name an unrelated local folder, so it is never inspected here.
      const onServer = !!source && getConfig().roots.some(root => root.remote &&
        (source.virtual === `/${root.name}` || source.virtual.startsWith(`/${root.name}/`)));
      if (!source) {
        isolationNotes.push('No workspace is selected; workers were spawned without isolated Git worktrees.');
      } else if (onServer) {
        isolationNotes.push('Workers in a project on a server share its folder; separate worktrees are only made for projects on this computer.');
      } else if (isGitRepository(source.real)) {
        if (!canIsolate()) {
          throw new Error('WORKTREE_PERMISSION_REQUIRED: worker isolation requires Command, Create and Edit, with Read-only disabled.');
        }
        for (const agentId of staged.newlyStagedWorkerIds) {
          allocationAttempted = true;
          const lease = await allocWorkerWorkspace({
            runId: staged.runId,
            agentId,
            primeWorkspace: source,
            approvedRoots: getConfig().roots
          });
          if (lease.newlyCreated) allocated.push(lease);
          // Allocation awaited Git with the then-current approved roots. Revocation,
          // rename or replacement during that wait must prevent worker admission.
          await validateWorkerWorkspaceLease(lease, getConfig().roots);
          admittedLeases.push(lease);
          sourceDirty ||= lease.sourceDirty;
          markStagedWorkerWorktree(staged.runId, agentId);
        }
        if (getConfig().multiAgent.autoWorktrees !== true) {
          throw new Error('WORKTREE_POLICY_CHANGED: automatic worker isolation was disabled during the spawn.');
        }
        isolationNotes.push(`${staged.newlyStagedWorkerIds.length} newly staged worker(s) received isolated Git worktrees.`);
        if (sourceDirty) {
          isolationNotes.push('Warning: the source checkout has uncommitted changes. Workers start from the committed Git base revision, so those uncommitted changes were not copied into their worktrees.');
        }
      } else {
        isolationNotes.push('The selected workspace is not a Git repository; no worktrees were allocated.');
      }
    }
    staged.prepareDurability();
    await acceptAgentMutation(staged,
      'The worker run could not cross its durable acceptance barrier. The spawn was rolled back; retry this same request.',
      undefined,
      admittedLeases.length || admission || input.depends_on?.length ? {
        validate: async () => {
          await admission?.validate();
          for (const lease of admittedLeases) {
            await validateWorkerWorkspaceLease(lease, getConfig().roots);
          }
        },
        assertCurrent: () => {
          staged.assertDependencies();
          admission?.assertCurrent();
          if (!admittedLeases.length) return;
          const liveConfig = getConfig();
          if (liveConfig.multiAgent.autoWorktrees !== true) {
            throw new Error('WORKTREE_POLICY_CHANGED: automatic worker isolation was disabled during the spawn.');
          }
          for (const lease of admittedLeases) {
            if (!liveConfig.roots.some(root => root.name === lease.approvedRoot.name &&
              nodePath.resolve(root.path) === nodePath.resolve(lease.approvedRoot.path))) {
              throw new WorkerWorktreeError('WORKTREE_ROOT_CHANGED', 'the owning approved root was revoked during worker admission');
            }
          }
        }
      } : undefined);
  } catch (error) {
    staged.rollback();
    // An unaccepted spawn never opened a worker chat, but user files can appear in a
    // checkout between a Git status check and `git worktree remove`. Even non-force
    // removal may erase ignored files. Retain these newly created leases on failure;
    // they are not broker-admitted and can be inspected/disposed of explicitly later.
    // In particular, a retry must not take another user's branch or remove its files.
    if (allocated.length) {
      const retained = allocated.map(lease => lease.worktreePath).join(', ');
      logWarn(`multi-agent: spawn failed (${error instanceof Error ? error.message : String(error)}); ${allocated.length} unaccepted managed worktree(s) retained for safe inspection: ${retained}`);
      throw new Error(`WORKTREE_ROLLBACK_RETAINED: ${allocated.length} unaccepted Git checkout(s) were kept to protect user files. Inspect the local app logs for their locations and the allocation error.`);
    }
    if (allocationAttempted) {
      // Even the first failed allocation can include a native path in a Git or
      // filesystem error (for example an unsafe managed parent directory).
      // Only a trusted worktree error code crosses the model-facing boundary.
      logWarn(`multi-agent: worker allocation failed: ${error instanceof Error ? error.message : String(error)}`);
      const code = error instanceof WorkerWorktreeError ? error.code : 'WORKTREE_ALLOCATION_FAILED';
      // A fixed, path-free reason the user can act on may cross; any other stays in the log.
      const hint = code === 'WORKTREE_STORAGE_UNAVAILABLE'
        ? 'Worker checkouts are kept next to the repository, inside an approved folder, so the approved folder must contain the repository rather than be it. Ask the user to approve the folder that contains this repository, or to turn off "Isolate new workers in Git worktrees" in Settings.'
        : 'See local app logs for details.';
      throw new Error(`${code}: isolated Git checkout allocation failed. ${hint} The worker spawn was rolled back.`);
    }
    throw error;
  }
  // Keep provisional workspaces out of the cwd cache until the broker has accepted
  // their owners. A failed stage retains its checkout but exposes no orphan cwd.
  for (const lease of admittedLeases) {
    setWorkspaceFor(`agent:${lease.runId}:${lease.agentId}`, lease.workspace);
  }
  if (admission?.workspace) {
    for (const agentId of staged.newlyStagedWorkerIds) {
      if (!admittedLeases.some(lease => lease.agentId === agentId)) setWorkspaceFor(`agent:${staged.runId}:${agentId}`, admission.workspace);
    }
  }
  const { created, becamePrime, runId, defaultNotes } = staged;
  return { created, becamePrime, runId, defaultNotes, isolationNotes };
}

let dependencyDrain: Promise<void> | null = null;

/** Called by the existing bridge change/maintenance lane, including startup after restore. */
export function drainDependentSpawns(): Promise<void> {
  if (dependencyDrain) return dependencyDrain;
  // Defer entry so synchronous broker notifications cannot open a recursive drain.
  dependencyDrain = Promise.resolve().then(async () => {
    for (const { input, ready, reason } of pendingDependentSpawnInputs()) {
      // Feature Off is a pause of retained families, not an implicit Clear or Stop.
      if (!getConfig().multiAgent.enabled) return;
      const id = input.caller.conversationId;
      const failure = reason ?? (!id || isChatBlocked(id) ? 'DEPENDENCY_CANCELLED: the prime conversation is unavailable or blocked.' : undefined);
      if (failure) {
        await failDependentSpawn(input, failure);
        continue;
      }
      if (!ready) continue;
      try {
        const source = input.dependentWorkspace ?? null;
        const validate = async () => {
          if (!getConfig().multiAgent.enabled) throw new Error('DEPENDENCY_PAUSED: multi-agent mode is disabled.');
          if (await conversationAccessRefusal(id)) throw new Error('DEPENDENCY_CANCELLED: prime chat access was revoked.');
          const summary = await findSessionByConversation(id!, { requireUnique: true });
          const current = (summary ? await getSessionProject(summary.id) : null) ?? primeWorkspace(id!);
          // A restart can forget a learned cwd, but it cannot change the frozen task's root.
          if (current && (!source || current.virtual !== source.virtual || current.real !== source.real))
            throw new Error('DEPENDENCY_WORKSPACE_CHANGED: the prime workspace changed since this batch was queued.');
          if (source) {
            const resolved = await resolvePath(getConfig().roots, source.virtual, { remote: true });
            if (resolved.virtual !== source.virtual || resolved.real !== source.real)
              throw new Error('DEPENDENCY_WORKSPACE_CHANGED: the queued workspace no longer resolves to the approved folder.');
          }
        };
        const assertCurrent = () => {
          if (!getConfig().multiAgent.enabled) throw new Error('DEPENDENCY_PAUSED: multi-agent mode is disabled.');
          if (isChatBlocked(id)) throw new Error('DEPENDENCY_CANCELLED: prime chat access was revoked.');
        };
        await validate();
        const result = await spawnAgentWorkers(input, async () => source, () => {
          const caps = effectiveCapabilities(getConfig());
          return caps.command && caps.create && caps.edit;
        }, { validate, assertCurrent, workspace: source });
        requestWorkerBootstraps(result.created.map(worker => worker.id), result.runId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The normal broker checks both quotas, the global chat cap, competing staged
        // mutations and the exact predecessor again. Capacity refusals are not failures.
        if (!getConfig().multiAgent.enabled || /^(GLOBAL_WORKER_LIMIT|CHATS_AT_ONCE|SPAWN_IN_PROGRESS|PRIME_TRANSFER_IN_PROGRESS|DEPENDENCY_NOT_READY|DEPENDENCY_PAUSED):|^That would make \d+ live workers;/.test(message)) continue;
        logWarn(`dependent worker admission failed: ${message}`);
        const code = /^([A-Z][A-Z_]+):/.exec(message)?.[1];
        await failDependentSpawn(input, `${code ?? 'DEPENDENCY_ADMISSION_FAILED'}: queued worker admission could not proceed. See the app logs for details.`);
      }
    }
  }).finally(() => { dependencyDrain = null; });
  return dependencyDrain;
}
