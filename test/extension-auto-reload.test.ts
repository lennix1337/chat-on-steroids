import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';

const background = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const code = background.slice(background.indexOf('let extensionReloadPending = false;'), background.indexOf('async function maintainOnce() {'));
const restoreCode = background.slice(background.indexOf('async function restoreExtensionReloadRecovery('), background.indexOf('let connectionWriteQueue =', background.indexOf('async function restoreExtensionReloadRecovery(')));

function worker(options: { running?: string; pings?: Array<object | null>; prepared?: object; attempt?: string; firefox?: boolean; openings?: Record<string, object>; clock?: { now: number }; journal?: unknown[]; closes?: unknown[]; duringPersist?: () => void; duringCheckpoint?: () => void; failCheckpoint?: boolean; documents?: Record<string, string>; stored?: Record<string, unknown>; session?: Record<string, unknown>; token?: string } = {}) {
  const store: Record<string, unknown> = options.attempt ? { extensionReloadAttempt: options.attempt } : {};
  Object.assign(store, options.stored ?? {});
  const session: Record<string, unknown> = options.session ?? {};
  const reload = vi.fn();
  const call = vi.fn(async () => ({ ok: true, data: options.prepared ?? { build: 'bbbbbbbbbbbb', ready: true } }));
  const pings = options.pings ?? [{ ok: true, busy: false }];
  const context = vm.createContext({
    CHATGPT_TAB_URLS: ['https://chatgpt.com/*'], workerStampReady: Promise.resolve(), workerStampValue: options.running ?? 'aaaaaaaaaaaa', call,
    connectionEpoch: 0, token: options.token ?? 'paired', browserId: 'browser-one', disconnected: false, MAX_JOURNAL: 4000,
    ...(options.clock ? { Date: { now: () => options.clock!.now } } : {}),
    inputOpenings: options.openings ?? {}, stopOpenings: {}, commandAckOutbox: [], deferredRevivals: [],
    journal: options.journal ?? [], closeOutbox: options.closes ?? [],
    tabDocuments: options.documents ?? {},
    persistLive: async () => options.duringPersist?.(),
    persistJournal: async () => true,
    tabReply: async (id: number) => pings[id - 1] ?? null,
    conversationForTab: (tab: { id: number }) => `chat-${tab.id}`,
    chrome: { runtime: { reload, ...(options.firefox ? { getBrowserInfo: async () => ({ name: 'Firefox' }) } : {}) }, tabs: { query: async () => pings.map((_, index) => ({ id: index + 1 })) },
      storage: { local: { get: async (key: string) => ({ [key]: store[key] }), set: async (value: Record<string, unknown>) => {
        if (value.extensionReloadRecovery) {
          if (options.failCheckpoint) throw new Error('QUOTA_BYTES');
          options.duringCheckpoint?.();
        }
        Object.assign(store, structuredClone(value));
      }, remove: async (key: string) => { delete store[key]; } }, session: {
        get: async (key: string) => ({ [key]: session[key] }), set: async (value: Record<string, unknown>) => Object.assign(session, structuredClone(value))
      } } }, console
  });
  vm.runInContext(`${code}\n${restoreCode}\nglobalThis.run = reloadForExtensionUpdate; globalThis.hold = () => extensionUpdateHold; globalThis.restore = restoreExtensionReloadRecovery;`, context);
  const run = (offer: unknown = { build: 'bbbbbbbbbbbb', busy: false }, busy: { inputs?: string[]; commands?: string[]; sending?: string[]; activeChats?: string[] } = {}) =>
    (context.run as Function)(offer, new Set(busy.inputs ?? []), new Set(busy.commands ?? []), busy.sending ? new Set(busy.sending) : null, new Set(busy.activeChats ?? []));
  return { run, reload, call, store, session, restore: (saved: unknown, live: Record<string, unknown>) => (context.restore as Function)(saved, live), hold: () => (context.hold as Function)() as string | null };
}

it('reloads into the offered build once everything is idle and the folder is ready', async () => {
  const h = worker({ pings: [{ ok: true, busy: false }, null] }); // a tab without a receiver has nothing running
  await h.run();
  expect(h.call).toHaveBeenCalledWith('/extension/update', expect.objectContaining({ method: 'POST' }));
  expect(h.reload).toHaveBeenCalledTimes(1);
  expect(h.store.extensionReloadAttempt).toBe('aaaaaaaaaaaa>bbbbbbbbbbbb');
});

it.each([
  ['an input in flight', undefined, { inputs: ['i'] }],
  ['a command in flight', undefined, { commands: ['x'] }],
  ['a running tool call in the app', { build: 'bbbbbbbbbbbb', busy: true }, {}],
  ['an app that does not say', { build: 'bbbbbbbbbbbb' }, {}]
])('waits while there is %s', async (_label, offer, busy) => {
  const h = worker();
  await h.run(offer, busy);
  expect(h.call).not.toHaveBeenCalled();
  expect(h.reload).not.toHaveBeenCalled();
});

it('waits for a generating page and for an older page that cannot say whether it is busy', async () => {
  for (const ping of [{ ok: true, busy: true }, { ok: true, recorderVersion: 21 }]) {
    const h = worker({ pings: [ping] });
    await h.run();
    expect(h.reload).not.toHaveBeenCalled();
  }
});

it('does not reload an unresponsive recorder for a chat the app still owns as active', async () => {
  const h = worker({ pings: [null] });
  await h.run(undefined, { activeChats: ['chat-1'] });
  expect(h.hold()).toBe('chat-busy');
  expect(h.call).not.toHaveBeenCalled();
  await h.run(undefined, { activeChats: ['another-chat'] });
  expect(h.reload).toHaveBeenCalledTimes(1);
});

it('never reloads for no offer, the same build, a folder that is not ready, or a repeated attempt', async () => {
  for (const [options, offer] of [
    [{}, null], [{}, { build: 'not-a-stamp', busy: false }], [{ running: 'bbbbbbbbbbbb' }, undefined],
    [{ prepared: { build: 'bbbbbbbbbbbb', ready: false } }, undefined],
    [{ attempt: 'aaaaaaaaaaaa>bbbbbbbbbbbb' }, undefined]
  ] as const) {
    const h = worker(options as never);
    await h.run(offer as never);
    expect(h.reload).not.toHaveBeenCalled();
  }
});

it.each([
  ['an input in flight', undefined, { inputs: ['i'] }, {}, 'sending'],
  ['a command in flight', undefined, { commands: ['x'] }, {}, 'commands'],
  ['a running tool call in the app', { build: 'bbbbbbbbbbbb', busy: true }, {}, {}, 'app-busy'],
  ['a generating page', undefined, {}, { pings: [{ ok: true, busy: true }] }, 'chat-busy'],
  ['a repeated attempt', undefined, {}, { attempt: 'aaaaaaaaaaaa>bbbbbbbbbbbb' }, 'already-tried'],
  ['a folder that is not ready', undefined, {}, { prepared: { build: 'bbbbbbbbbbbb', ready: false } }, 'folder-not-ready']
])('says why it waits to update: %s', async (_label, offer, busy, options, reason) => {
  // 2026-10-03: an idle browser kept the old build after an app update and nothing said why.
  const h = worker(options as never);
  await h.run(offer as never, busy);
  expect(h.reload).not.toHaveBeenCalled();
  expect(h.hold()).toBe(reason);
});

it('clears the reason once nothing is offered or the update goes ahead', async () => {
  const h = worker({ pings: [{ ok: true, busy: true }] });
  await h.run();
  expect(h.hold()).toBe('chat-busy');
  await h.run(null);
  expect(h.hold()).toBeNull();
  const ready = worker();
  await ready.run();
  expect(ready.reload).toHaveBeenCalledTimes(1);
  expect(ready.hold()).toBeNull();
});

// A signed Firefox add-on is installed from its .xpi: Firefox updates it through its update
// manifest, and reloading the worker only reloads the same build. Nothing is copied or reloaded.
it('leaves updating to Firefox itself', async () => {
  const h = worker({ firefox: true });
  await h.run();
  expect(h.call).not.toHaveBeenCalled();
  expect(h.reload).not.toHaveBeenCalled();
  expect(h.hold()).toBe('browser-updates-itself');
});

// 2.1.47 round (the user's Mac): an automatic Continue queued in a chat ChatGPT had blocked waited
// for hours, and the update waited with it: every open message counted as "being sent".
it('updates past a message that only waits in the queue, but not past one being sent or prepared', async () => {
  const queued = worker();
  await queued.run(undefined, { inputs: ['q'], sending: [] });
  expect(queued.reload).toHaveBeenCalledTimes(1);

  const claimed = worker();
  await claimed.run(undefined, { inputs: ['s'], sending: ['s'] });
  expect(claimed.reload).not.toHaveBeenCalled();
  expect(claimed.hold()).toBe('sending');

  // A tab this browser is opening or preparing for the queued message counts: reloading would drop it mid-way.
  for (const stage of ['opening', 'preparing']) {
    const preparing = worker({ openings: { q: { tab: 7, stage } } });
    await preparing.run(undefined, { inputs: ['q'], sending: [] });
    expect(preparing.reload).not.toHaveBeenCalled();
    expect(preparing.hold()).toBe('sending');
  }
  // A tab only kept for it (ready, the send check holding the message) prepares nothing (CodeRabbit).
  const kept = worker({ openings: { q: { tab: 7, stage: 'ready' } } });
  await kept.run(undefined, { inputs: ['q'], sending: [] });
  expect(kept.reload).toHaveBeenCalledTimes(1);

  // An app that does not list the messages being sent keeps the old, careful rule.
  const older = worker();
  await older.run(undefined, { inputs: ['q'] });
  expect(older.reload).not.toHaveBeenCalled();
  expect(older.hold()).toBe('sending');
});

it('waits when the app says a message went out since its last status (CodeRabbit on #1901)', async () => {
  const h = worker({ prepared: { ready: false, hold: 'sending' } });
  await h.run(undefined, { inputs: [], sending: [] });
  expect(h.reload).not.toHaveBeenCalled();
  expect(h.hold()).toBe('sending');
});

// 2026-10-31: on the maintainer's Mac a long Goal chat answered almost without a pause, so the
// update waited on "a ChatGPT tab is still answering" for hours. After 30 minutes of waiting only for
// answering pages it goes ahead at a moment when no tool call runs and nothing is being sent.
it('updates past answering pages after waiting 30 minutes for them, at a moment with no tool call and nothing sent', async () => {
  const clock = { now: 1_000_000 };
  const h = worker({ pings: [{ ok: true, busy: true }], clock });
  await h.run();
  expect(h.hold()).toBe('chat-busy');
  clock.now += 29 * 60_000;
  await h.run();
  expect(h.reload).not.toHaveBeenCalled();
  clock.now += 2 * 60_000;
  // A tool call runs right now: still waits.
  await h.run({ build: 'bbbbbbbbbbbb', busy: true });
  expect(h.hold()).toBe('app-busy');
  // Something is being sent: still waits.
  await h.run(undefined, { inputs: ['i'] });
  expect(h.reload).not.toHaveBeenCalled();
  await h.run();
  expect(h.reload).toHaveBeenCalledTimes(1);
  expect(h.call).toHaveBeenCalledWith('/extension/update', { method: 'POST', body: JSON.stringify({ pastBusyChatsMs: 31 * 60_000 }) });
});

it('counts the wait for answering pages per offered build', async () => {
  const clock = { now: 1_000_000 };
  const h = worker({ pings: [{ ok: true, busy: true }], clock });
  await h.run({ build: 'cccccccccccc', busy: false });
  clock.now += 31 * 60_000;
  // A different build is offered now: its wait starts over.
  await h.run();
  expect(h.reload).not.toHaveBeenCalled();
  expect(h.hold()).toBe('chat-busy');
});

it('waits when the app says a tool call started since its last status (CodeRabbit on #1961)', async () => {
  const h = worker({ prepared: { ready: false, hold: 'app-busy' } });
  await h.run();
  expect(h.reload).not.toHaveBeenCalled();
  expect(h.hold()).toBe('app-busy');
});

it('checkpoints pending observations and departures instead of treating an idle browser as busy', async () => {
  const journal = [{ conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', event: { kind: 'user_message', text: 'retained' } }];
  const closes = [{ conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', byExtension: true }];
  const h = worker({ journal, closes });
  await h.run();
  expect(h.reload).toHaveBeenCalledTimes(1);
  expect(h.store.extensionReloadRecovery).toMatchObject({ journal, closes });
  expect(h.session.extensionReloadRecoveryId).toBe('aaaaaaaaaaaa>bbbbbbbbbbbb');
  const restarted = worker({ stored: h.store });
  const live: Record<string, unknown> = {};
  await restarted.restore(restarted.store.extensionReloadRecovery, live);
  expect(live.journal).toEqual(journal);
  expect(live.closeOutbox).toEqual([{ ...closes[0], recheckPresence: true }]);
  expect(restarted.store.extensionReloadRecovery).toBeUndefined();
});

it('does not replace the journal when the old browser session survived an interrupted reload', async () => {
  const first = worker({ journal: [{ event: { kind: 'progress' } }] });
  await first.run();
  const live = { ...first.session, journal: [{ event: { kind: 'user_message', text: 'newer' } }] };
  const restarted = worker({ stored: first.store });
  await restarted.restore(restarted.store.extensionReloadRecovery, live);
  expect(live.journal).toEqual([{ event: { kind: 'user_message', text: 'newer' } }]);
  expect(restarted.store.extensionReloadRecovery).toBeUndefined();
  expect(restarted.store.extensionReloadAttempt).toBeUndefined();
});

it('never attaches recovered provisional rows to a recycled browser tab or a different pairing', async () => {
  const first = worker({ journal: [{ provisional: 'reload-tab-42', event: { kind: 'user_message' } }], documents: { '42': 'old-document' } });
  await first.run();
  const wrongOwner = worker({ stored: first.store, token: 'another-pairing' });
  const wrongLive = {};
  await wrongOwner.restore(wrongOwner.store.extensionReloadRecovery, wrongLive);
  expect(wrongLive).toEqual({});
  expect(wrongOwner.store.extensionReloadRecovery).toBeDefined();
  const restarted = worker({ stored: first.store });
  const live: Record<string, unknown> = {};
  await restarted.restore(restarted.store.extensionReloadRecovery, live);
  expect(live.journal).toEqual([{ provisional: 'tab-42:old-document', event: { kind: 'user_message' } }]);
});

it('does not reload when the durable checkpoint cannot be stored', async () => {
  const journal = [{ event: { kind: 'user_message' } }];
  const h = worker({ journal, failCheckpoint: true });
  await h.run();
  expect(h.hold()).toBe('recovery-storage');
  expect(h.reload).not.toHaveBeenCalled();
  expect(journal).toHaveLength(1);
  expect(h.store.extensionReloadAttempt).toBeUndefined();
});

it('does not reload if another observation arrives while the checkpoint is being stored', async () => {
  const journal = [{ event: { kind: 'user_message' } }];
  const h = worker({ journal, duringCheckpoint: () => journal.push({ event: { kind: 'assistant_message' } }) });
  await h.run();
  expect(h.hold()).toBe('observations');
  expect(h.reload).not.toHaveBeenCalled();
  expect(journal).toHaveLength(2);
  expect(h.store.extensionReloadRecovery).toBeUndefined();
  expect(h.store.extensionReloadAttempt).toBeUndefined();
});

it('does not spend a reload permit after slow storage has consumed its safe window', async () => {
  const clock = { now: 1_000_000 };
  const h = worker({ clock, journal: [{ event: { kind: 'user_message' } }], duringCheckpoint: () => { clock.now += 10_001; } });
  await h.run();
  expect(h.reload).not.toHaveBeenCalled();
  expect(h.store.extensionReloadRecovery).toBeUndefined();
  expect(h.store.extensionReloadAttempt).toBeUndefined();
});

it('defers a reload when observations arrive during the final persistence barrier', async () => {
  const journal: unknown[] = [];
  let race = true;
  const h = worker({ journal, duringPersist: () => { if (race) journal.push({}); } });
  await h.run();
  expect(h.hold()).toBe('observations');
  expect(h.reload).not.toHaveBeenCalled();
  expect(h.store.extensionReloadAttempt).toBeUndefined();
  race = false;
  journal.pop();
  await h.run();
  expect(h.reload).toHaveBeenCalledTimes(1);
});

it('honors the app command barrier and automatically retries after it clears', async () => {
  const h = worker({ prepared: { ready: false, hold: 'commands' } });
  await h.run();
  expect(h.hold()).toBe('commands');
  expect(h.reload).not.toHaveBeenCalled();
  h.call.mockResolvedValueOnce({ ok: true, data: { ready: true, build: 'bbbbbbbbbbbb' } });
  await h.run();
  expect(h.reload).toHaveBeenCalledTimes(1);
});

it('commits only one reload for simultaneous update checks', async () => {
  const h = worker();
  await Promise.all([h.run(), h.run()]);
  expect(h.reload).toHaveBeenCalledTimes(1);
});
