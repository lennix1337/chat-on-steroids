import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const transport = source.slice(source.indexOf('async function call('), source.indexOf('function provision('));
const wake = source.slice(source.indexOf('let wakeSocket = null;'), source.indexOf('async function applyRequestedBrowserPreferences('));

function harness(status = 200, unavailableSocket = false, drain = async () => {}) {
  const sockets: any[] = [];
  const maintain = vi.fn(async () => {});
  const activeTabs = { revoke: vi.fn(async () => {}) };
  class Socket {
    readyState = 0;
    send = vi.fn();
    close = vi.fn(() => { this.readyState = 3; });
    constructor(public url: string) { if (unavailableSocket) throw new Error('WebSocket unavailable'); sockets.push(this); }
  }
  const context = vm.createContext({ WebSocket: Socket, token: 'paired-secret', disconnected: false, port: 8765,
    activeTabs, connectionEpoch: 0, pairing: null, pairingEpoch: -1, pairingReconnect: false, extensionReloadPending: false, setTimeout, clearTimeout,
    discover: async () => ({ port: 8765, compatible: true }), load: async () => {},
    fetchBounded: async () => ({ response: { ok: status === 200, status }, data: {} }),
    REQUEST_TIMEOUT_MS: 15000, TIMED_OUT: 'timed_out', versionHeaders: () => ({}), workerInstanceHeaders: () => ({}), maintain,
    persist: async () => {}, latchAppDisconnect: async () => {}, forgetPort: () => {},
    drainCommandAcks: async () => {}, drain, drainCloses: async () => {} });
  vm.runInContext(`${wake}\n${transport}\nglobalThis.callBridge = call; globalThis.closeWake = closeWakeSocket;`, context);
  return { sockets, maintain, activeTabs, call: context.callBridge as (path: string) => Promise<unknown>, close: context.closeWake as () => void };
}

it('reattaches wake transport on the first authenticated HTTP success before an alarm/status pass', async () => {
  const h = harness();
  await h.call('/events');
  expect(h.sockets).toHaveLength(1);
  const socket = h.sockets[0];
  // The person's browser says which copy it is; the built-in browser's copy says host=cos.
  expect(socket.url).toBe('ws://127.0.0.1:8765/wake?host=browser');
  socket.onopen(); expect(socket.send).toHaveBeenCalledWith('paired-secret');
  socket.onmessage({ data: 'wake' }); expect(h.maintain).toHaveBeenCalledWith(true);
  await h.call('/events'); expect(h.sockets).toHaveLength(1);
  socket.onclose(); await h.call('/events'); expect(h.sockets).toHaveLength(2);
  expect(h.activeTabs.revoke).toHaveBeenCalledTimes(1);
  h.close();
});

it('does not treat failed HTTP as proof of a restored wake channel', async () => {
  const h = harness(503);
  await h.call('/events'); expect(h.sockets).toHaveLength(0);
});
it('preserves an HTTP delivery receipt if WebSocket construction fails', async () => {
  expect(await harness(200, true).call('/events')).toMatchObject({ ok: true, status: 200 });
});

it('reconnects a half-open wake socket without waiting for journal transport', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const drain = vi.fn(() => held);
  const h = harness(200, false, drain);
  try {
    await h.call('/events');
    const socket = h.sockets[0];
    socket.onopen();
    await vi.advanceTimersByTimeAsync(20_000);
    socket.onmessage({ data: 'ping' });
    await vi.advanceTimersByTimeAsync(49_999);
    expect(h.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(h.sockets).toHaveLength(2);
    expect(h.maintain).toHaveBeenCalledWith(true);
    expect(drain).toHaveBeenCalled();
  } finally { h.close(); release(); vi.useRealTimers(); }
});
