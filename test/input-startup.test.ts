import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InputArgs, InputEntry } from '../src/main/session/input.js';
const ports = vi.hoisted(() => ({ probe: vi.fn(), backgroundChats: false, running: false as boolean | null, connect: vi.fn(), status: { state: 'connected', detail: '' },
  browser: { connected: false, present: false, lastSeenAt: null as number | null }, open: vi.fn(), bridge: vi.fn(), enqueue: vi.fn(), cancel: vi.fn(), note: vi.fn(), rows: [] as InputEntry[], listeners: new Set<() => void>(), bridgeListeners: new Set<() => void>() }));
vi.mock('../src/main/connection.js', () => ({ connect: ports.connect, getStatus: () => ports.status, onStatusChange: (fn: () => void) => { ports.listeners.add(fn); return () => ports.listeners.delete(fn); } }));
vi.mock('../src/main/bridge.js', () => ({ bridgeStatus: async () => ({ ...ports.browser }), browserWakeConnected: () => ports.browser.connected, startBridge: ports.bridge,
  onBridgeChange: (fn: () => void) => { ports.bridgeListeners.add(fn); return () => ports.bridgeListeners.delete(fn); } }));
vi.mock('../src/main/browser.js', () => ({ openInPreferredBrowser: ports.open, isPreferredBrowserRunning: ports.probe }));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ ui: { backgroundChats: ports.backgroundChats } }) }));
const projectLookup = vi.hoisted(() => vi.fn());
vi.mock('../src/main/projects.js', () => ({ getProject: projectLookup }));
vi.mock('../src/main/session/input.js', () => ({ enqueueInput: ports.enqueue, cancelInput: ports.cancel, noteInputStartupError: ports.note, listInputs: async () => ports.rows }));
import { sendDesktopInput, cancelDesktopInput, retryQueuedInputBrowser, resetInputStartupForTests, stopInputStartup } from '../src/main/session/start-input.js';
const request: InputArgs = { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', sessionId: null, text: 'Please start', mode: 'auto', dueAt: 0, model: null, reasoningEffort: null };
beforeEach(() => {
  vi.resetAllMocks(); resetInputStartupForTests();
  projectLookup.mockResolvedValue(null);
  ports.probe.mockImplementation(async () => ports.running);
  ports.rows = []; ports.listeners.clear(); ports.bridgeListeners.clear(); ports.backgroundChats = false; ports.running = false;
  ports.status = { state: 'connected', detail: '' }; ports.browser = { connected: false, present: false, lastSeenAt: null };
  ports.bridge.mockResolvedValue(8765); ports.open.mockImplementation(async () => {
    ports.browser.connected = true;
    for (const listener of ports.bridgeListeners) listener();
    return 'chrome.exe';
  });
  ports.enqueue.mockImplementation(async (input: InputArgs): Promise<InputEntry> => {
    const row: InputEntry = { ...input, ...(input.delivery === 'tool' ? { transportIntent: 'tool' as const } : {}),
      state: 'queued', owner: null, createdAt: 1, conversationId: input.sessionId ? 'exact-conversation' : null };
    ports.rows.push(row); return row;
  });
  ports.cancel.mockImplementation(async id => { const row = ports.rows.find(entry => entry.id === id); if (!row) return false; row.state = 'cancelled'; return true; });
  ports.note.mockImplementation(async (id, error) => { const row = ports.rows.find(entry => entry.id === id); if (row) row.error = error ?? undefined; return row; });
});
afterEach(() => { resetInputStartupForTests(); vi.useRealTimers(); });
it('accepts input before readiness, but waits for the connector before opening the browser', async () => {
  ports.status = { state: 'connecting-tunnel', detail: 'Starting tunnel' };
  const pending = sendDesktopInput(request);
  await vi.waitFor(() => expect(ports.listeners.size).toBe(1));
  expect(ports.enqueue).toHaveBeenCalledTimes(1); expect(ports.open).not.toHaveBeenCalled();
  expect(ports.enqueue).toHaveBeenCalledWith(request, undefined, { desktopStartup: true });
  ports.status = { state: 'connected', detail: '' };
  for (const listener of ports.listeners) listener();
  await pending;
  expect(ports.enqueue).toHaveBeenCalledTimes(1); expect(ports.listeners.size).toBe(0);
});
it('leaves explicit tool delivery on the durable queue without browser startup', async () => {
  const row = await sendDesktopInput({ ...request, sessionId: 'session-existing', delivery: 'tool' });
  expect(row).toMatchObject({ state: 'queued', delivery: 'tool', transportIntent: 'tool' });
  await Promise.resolve();
  expect(ports.connect).not.toHaveBeenCalled();
  expect(ports.bridge).not.toHaveBeenCalled();
  expect(ports.open).not.toHaveBeenCalled();
});
it('says Setup, not the browser, stopped a send on a fresh install, and still sends after Setup', async () => {
  ports.status = { state: 'disconnected', detail: 'Add a folder before connecting.' };
  await sendDesktopInput(request);
  await vi.waitFor(() => expect(ports.rows[0]?.error).toBe('Message queued. Finish Setup to send: Add a folder before connecting.'));
  expect(ports.open).not.toHaveBeenCalled();
  ports.status = { state: 'connected', detail: '' };
  await retryQueuedInputBrowser(request.id);
  expect(ports.open).toHaveBeenCalledTimes(1);
  expect(ports.rows[0]).toMatchObject({ id: request.id, state: 'queued', error: undefined });
});
it('retries only the failed browser wake for the same queued UUID', async () => {
  ports.open.mockRejectedValueOnce(new Error('startup refused'));
  await sendDesktopInput(request);
  await vi.waitFor(() => expect(ports.rows[0]?.error).toContain('Browser startup failed'));
  await Promise.all([retryQueuedInputBrowser(request.id), retryQueuedInputBrowser(request.id)]);
  expect(ports.open).toHaveBeenCalledTimes(2);
  expect(ports.note).toHaveBeenCalledWith(request.id, null, { desktopStartup: true });
  expect(ports.enqueue).toHaveBeenCalledTimes(1);
  expect(ports.rows).toHaveLength(1);
  expect(ports.rows[0]).toMatchObject({ id: request.id, state: 'queued', error: undefined });
  expect(await retryQueuedInputBrowser(request.id)).toBeNull();
  ports.rows[0]!.state = 'browser'; ports.rows[0]!.error = 'Message queued. Browser startup failed: old';
  expect(await retryQueuedInputBrowser(request.id)).toBeNull();
});
it('publishes before connection startup and opens exactly one marked bootstrap while Chrome starts', async () => {
  let release!: () => void;
  ports.open.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve('chrome.exe'); }));
  const first = sendDesktopInput(request);
  await vi.waitFor(() => expect(ports.open).toHaveBeenCalledTimes(1));
  const second = sendDesktopInput({ ...request, id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff' });
  await vi.waitFor(() => expect(ports.enqueue).toHaveBeenCalledTimes(2));
  expect(ports.open).toHaveBeenCalledTimes(1); release(); await Promise.all([first, second]);
  const url = new URL(ports.open.mock.calls[0]![0]);
  expect(url.searchParams.get('cos-input')).toBe(request.id);
  expect(ports.enqueue.mock.invocationCallOrder[0]).toBeLessThan(ports.connect.mock.invocationCallOrder[0]!);
});

it.each(['linked', 'pending', 'branch'] as const)('cold startup opens the correct native surface (%s)', async kind => {
  const project = `g-p-${'e'.repeat(32)}`;
  const source = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  projectLookup.mockResolvedValue({ chatgpt: kind === 'linked' ? { state: 'linked', id: project } : { state: 'pending' } });
  await sendDesktopInput({ ...request, projectId: 'local-project', ...(kind === 'branch' ? {
    branch: { sessionId: 'source-session', conversationId: source, messageId: '2b06482d-0dc6-4847-bf7a-2e1a0f671e89' }
  } : {}) });
  await vi.waitFor(() => expect(ports.open).toHaveBeenCalledTimes(1));
  const url = new URL(ports.open.mock.calls[0]![0]);
  expect(url.pathname).toBe(kind === 'linked' ? `/g/${project}/project` : kind === 'branch' ? `/c/${source}` : '/');
  expect(url.searchParams.get('cos-input')).toBe(kind === 'pending' ? null : request.id);
  expect(url.hash).toBe(kind === 'pending' ? '' : `#cos-input=${request.id}`);
});
it('preserves setup failures on the accepted queue without opening a browser', async () => {
  ports.status = { state: 'disconnected', detail: 'Add a folder before connecting.' };
  expect(await sendDesktopInput(request)).toMatchObject({ state: 'queued' });
  await vi.waitFor(() => expect(ports.rows[0]?.error).toContain('Add a folder'));
  expect(ports.enqueue).toHaveBeenCalledTimes(1); expect(ports.open).not.toHaveBeenCalled();
});
it('keeps a failed browser launch queued and opens existing targets by exact identity', async () => {
  ports.open.mockRejectedValueOnce(new Error('Chrome refused startup'));
  expect(await sendDesktopInput({ ...request, sessionId: 'session-existing' })).toMatchObject({ state: 'queued' });
  await vi.waitFor(() => expect(ports.open).toHaveBeenCalledWith('https://chatgpt.com/c/exact-conversation'));
  await vi.waitFor(() => expect(ports.note).toHaveBeenCalled());
  expect(ports.note).toHaveBeenCalledWith(request.id, expect.stringContaining('Message queued. Browser startup failed'));
  ports.browser = { connected: true, present: true, lastSeenAt: 10 };
  await sendDesktopInput(request); expect(ports.open).toHaveBeenCalledTimes(1);
  ports.browser = { connected: false, present: false, lastSeenAt: 10 };
  await sendDesktopInput(request); await vi.waitFor(() => expect(ports.open).toHaveBeenCalledTimes(2));
});

it('cancels accepted input while waiting for connection without opening Chrome', async () => {
  ports.status = { state: 'connecting-tunnel', detail: '' };
  expect(await sendDesktopInput(request)).toMatchObject({ state: 'queued' });
  await vi.waitFor(() => expect(ports.listeners.size).toBe(1));
  expect(await cancelDesktopInput(request.id)).toBe(true);
  expect(ports.rows[0]?.state).toBe('cancelled');
  await vi.waitFor(() => expect(ports.listeners.size).toBe(0));
  ports.status = { state: 'connected', detail: '' }; for (const listener of ports.listeners) listener();
  expect(ports.open).not.toHaveBeenCalled();
});
it('leaves delivery with the existing browser while its wake transport reconnects', async () => {
  ports.running = true;
  ports.browser = { connected: false, present: true, lastSeenAt: Date.now() - 1000 };
  await sendDesktopInput(request);
  expect(ports.open).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(ports.bridgeListeners.size).toBe(1));
  expect(ports.note).not.toHaveBeenCalled();
  ports.browser.lastSeenAt = Date.now();
  for (const listener of ports.bridgeListeners) listener();
  await vi.waitFor(() => expect(ports.note).toHaveBeenCalled());
  expect(ports.bridgeListeners.size).toBe(0);
  expect(ports.rows[0]).toMatchObject({ state: 'queued', error: undefined });
});
it('preserves background placement for a cold authored send and its explicit retry', async () => {
  ports.backgroundChats = true;
  ports.open.mockRejectedValueOnce(new Error('startup refused'));
  await sendDesktopInput(request);
  await vi.waitFor(() => expect(ports.rows[0]?.error).toContain('Browser startup failed'));
  await retryQueuedInputBrowser(request.id);
  expect(ports.open).toHaveBeenCalledTimes(2);
  for (const call of ports.open.mock.calls) expect(call[1]).toEqual({ backgroundStartup: true });
  expect(ports.enqueue).toHaveBeenCalledTimes(1);
});
it('cancels an enqueue that commits after the user stopped startup', async () => {
  let commit!: () => void;
  ports.enqueue.mockImplementation(() => new Promise(resolve => { commit = () => resolve({ ...request, state: 'queued' }); }));
  const pending = sendDesktopInput(request);
  const rejected = expect(pending).rejects.toThrow('Input cancelled');
  await vi.waitFor(() => expect(ports.enqueue).toHaveBeenCalled());
  expect(await cancelDesktopInput(request.id)).toBe(true);
  commit(); await rejected;
  expect(ports.cancel).toHaveBeenCalledWith(request.id);
  expect(ports.open).not.toHaveBeenCalled();
});

it.each([true, null])('queues authored input without activating a running or unknown browser (%s)', async state => {
  ports.running = state;
  await sendDesktopInput(request);
  expect(ports.open).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(ports.bridgeListeners.size).toBe(1));
  ports.browser.connected = true;
  for (const listener of ports.bridgeListeners) listener();
  await vi.waitFor(() => expect(ports.note).toHaveBeenCalled());
  expect(ports.rows[0]).toMatchObject({ state: 'queued', error: undefined });
});

it('keeps a cold launch queued with a retry reason when no companion ever authenticates', async () => {
  vi.useFakeTimers();
  ports.open.mockResolvedValueOnce('chrome.exe');
  ports.browser = { connected: false, present: true, lastSeenAt: Date.now() - 1000 };
  await sendDesktopInput(request);
  await vi.advanceTimersByTimeAsync(0);
  expect(ports.open).toHaveBeenCalledTimes(1);
  expect(ports.note).not.toHaveBeenCalled();
  expect(ports.bridgeListeners.size).toBe(1);
  await vi.advanceTimersByTimeAsync(65_000);
  expect(ports.rows[0]).toMatchObject({ state: 'queued', error: expect.stringContaining('The companion extension did not connect') });
  expect(ports.bridgeListeners.size).toBe(0);
  ports.browser.present = false;
  await retryQueuedInputBrowser(request.id);
  expect(ports.open).toHaveBeenCalledTimes(2);
  expect(ports.rows[0]).toMatchObject({ id: request.id, state: 'queued', error: undefined });
});

it('ends cold-start readiness when cancelled without reporting a stale failure', async () => {
  vi.useFakeTimers();
  ports.open.mockResolvedValueOnce('chrome.exe');
  await sendDesktopInput(request);
  await vi.advanceTimersByTimeAsync(0);
  expect(ports.bridgeListeners.size).toBe(1);
  expect(await cancelDesktopInput(request.id)).toBe(true);
  await vi.advanceTimersByTimeAsync(65_000);
  expect(ports.bridgeListeners.size).toBe(0);
  expect(ports.note).not.toHaveBeenCalled();
  expect(ports.rows[0]).toMatchObject({ state: 'cancelled' });
});

it.each(['cancel', 'shutdown'])('revokes explicit retry before readiness on %s', async action => {
  ports.open.mockRejectedValueOnce(new Error('startup refused'));
  await sendDesktopInput(request);
  await vi.waitFor(() => expect(ports.rows[0]?.error).toContain('Browser startup failed'));
  ports.status = { state: 'connecting-tunnel', detail: '' };
  const retry = retryQueuedInputBrowser(request.id);
  await vi.waitFor(() => expect(ports.listeners.size).toBe(1));
  if (action === 'cancel') await cancelDesktopInput(request.id); else stopInputStartup();
  ports.status = { state: 'connected', detail: '' }; for (const listener of ports.listeners) listener();
  expect(await retry).toBeNull();
  expect(ports.open).toHaveBeenCalledTimes(1);
  if (action === 'shutdown') await expect(sendDesktopInput({ ...request, id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff' })).rejects.toThrow('shutting down');
});


it.each([false, true].flatMap(retry => ['cancel', 'shutdown', 'claimed', 'none'].map(action => [retry, action] as const)))(
  'revalidates input startup after the process probe (retry=%s, action=%s)', async (retry, action) => {
    if (retry) {
      ports.open.mockRejectedValueOnce(new Error('startup refused'));
      await sendDesktopInput(request);
      await vi.waitFor(() => expect(ports.rows[0]?.error).toContain('Browser startup failed'), { timeout: 5000 });
      ports.open.mockClear(); ports.note.mockClear();
    }
    let enter!: () => void, release!: (running: boolean) => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<boolean>(resolve => { release = resolve; });
    ports.probe.mockImplementation(() => { enter(); return gate; });
    const pending = retry ? retryQueuedInputBrowser(request.id) : sendDesktopInput(request);
    await entered;
    if (action === 'cancel') expect(await cancelDesktopInput(request.id)).toBe(true);
    else if (action === 'shutdown') stopInputStartup();
    else if (action === 'claimed') ports.rows[0]!.state = 'browser';
    const notes = ports.note.mock.calls.length;
    release(false);
    await pending;
    if (action === 'none') await vi.waitFor(() => expect(ports.note.mock.calls.length).toBeGreaterThan(notes), { timeout: 5000 });
    else expect(ports.note.mock.calls.length).toBe(notes);
    expect(ports.open).toHaveBeenCalledTimes(action === 'none' ? 1 : 0);
    if (action === 'cancel') expect(ports.rows[0]?.state).toBe('cancelled');
    if (action === 'claimed') expect(ports.rows[0]?.state).toBe('browser');
  }
);
