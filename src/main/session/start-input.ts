/** Explicit desktop sends bring up the existing connection/browser authorities. */
import { connect, getStatus, onStatusChange } from '../connection.js';
import { bridgeStatus, browserWakeConnected, onBridgeChange, startBridge } from '../bridge.js';
import { wakeBrowserUrl, resetBrowserStartupForTests } from '../browser-startup.js';
import { getConfig } from '../config.js';
import { logInfo } from '../logger.js';
import { getProject } from '../projects.js';
import { enqueueInput, cancelInput, listInputs, noteInputStartupError, retireRemovedOpening, type InputArgs, type InputEntry } from './input.js';

async function wakeBrowser(entry: InputEntry, signal: AbortSignal, retry = false): Promise<void> {
  const marker = `cos-input=${encodeURIComponent(entry.id)}`;
  // The OS-created tab must start on the same surface the extension will elect.
  // A marked root tab cannot send a Project or branch input and would hold its election forever.
  const project = !entry.conversationId && !entry.branch && entry.projectId && entry.purpose !== 'decision' && !entry.lifetime
    ? (await getProject(entry.projectId))?.chatgpt : undefined;
  const marked = `?${marker}#${marker}`;
  const url = entry.conversationId ? `https://chatgpt.com/c/${encodeURIComponent(entry.conversationId)}`
    : entry.branch ? `https://chatgpt.com/c/${encodeURIComponent(entry.branch.conversationId)}${marked}`
    : project?.state === 'linked' ? `https://chatgpt.com/g/${project.id}/project${marked}`
    : project ? 'https://chatgpt.com/' // Project creation still owns the first marked opening.
    : `https://chatgpt.com/${marked}`;
  return wakeBrowserUrl(url, retry, getConfig().ui.backgroundChats === true, {
    current: async () => {
      const queued = !signal.aborted && (await listInputs()).some(row => row.id === entry.id && row.state === 'queued');
      // Reading the outbox also yields: cancellation/shutdown may have revoked this exact attempt.
      const current = !signal.aborted && queued;
      if (!current) logInfo('input startup: skipped browser launch because the input was cancelled, claimed or startup stopped');
      return current;
    }
  });
}
/**
 * Connection setup, not the browser, stopped this send (#882 VM test, 2026-10-04: a fresh install
 * said "Browser startup failed: Add a folder before connecting"). Its own prefix says what to do;
 * retry accepts both, so the message still goes out once Setup is done.
 */
const SETUP_PREFIX = 'Message queued. Finish Setup to send: ';
const BROWSER_PREFIX = 'Message queued. Browser startup failed: ';
class SetupNotReady extends Error {}
const startupError = (error: unknown): string =>
  (error instanceof SetupNotReady ? SETUP_PREFIX : BROWSER_PREFIX) + (error as Error).message;

async function ready(signal?: AbortSignal): Promise<void> {
  await connect();
  signal?.throwIfAborted();
  // startTunnel returns a lifecycle handle before OpenAI /readyz or cloudflared's URL.
  // Await the existing status authority before browser work; local admission is already durable.
  await new Promise<void>((resolve, reject) => {
    let unsubscribe = () => {};
    const timer = setTimeout(() => { unsubscribe(); signal?.removeEventListener('abort', abort); reject(new Error('The connector did not become ready. Check its connection status and try again.')); }, 65000);
    timer.unref?.();
    const abort = () => { clearTimeout(timer); unsubscribe(); reject(signal?.reason); };
    signal?.addEventListener('abort', abort, { once: true });
    const inspect = () => {
      const status = getStatus();
      if (['starting-server', 'connecting-tunnel', 'offline'].includes(status.state)) return;
      clearTimeout(timer); unsubscribe(); signal?.removeEventListener('abort', abort);
      if (status.state === 'connected') resolve();
      else reject(new SetupNotReady(status.detail || 'Finish connection setup before sending.'));
    };
    unsubscribe = onStatusChange(inspect); inspect();
  });
  signal?.throwIfAborted();
  if (!await startBridge()) throw new Error('The browser bridge could not start.');
  signal?.throwIfAborted();
}
/** An OS launch is not evidence that the companion can receive work. */
function companionReady(since: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (browserWakeConnected()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let finished = false;
    let unsubscribe = () => {};
    const settle = (error?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer); unsubscribe(); signal.removeEventListener('abort', abort);
      if (error) reject(error); else resolve();
    };
    const abort = () => settle(signal.reason);
    const inspect = async (expired = false) => {
      if (finished) return;
      try {
        if (browserWakeConnected()) return settle();
        const status = await bridgeStatus();
        // HTTP-only companions can receive work too, but presence from before
        // this startup does not establish a live connection after an OS launch.
        if (browserWakeConnected() || (status.present && status.lastSeenAt !== null && status.lastSeenAt >= since)) settle();
        else if (expired) settle(new Error('The companion extension did not connect. Check the browser extension and try again.'));
      } catch (error) { if (expired) settle(error); }
    };
    const timer = setTimeout(() => void inspect(true), 65_000);
    timer.unref?.();
    unsubscribe = onBridgeChange(() => void inspect());
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort(); else void inspect();
  });
}
async function deliver(entry: InputEntry, signal: AbortSignal, retry = false): Promise<InputEntry> {
  try {
    const since = Date.now();
    await wakeBrowser(entry, signal, retry);
    signal.throwIfAborted();
    const current = (await listInputs()).find(row => row.id === entry.id);
    signal.throwIfAborted();
    if (current?.state !== 'queued') return current ?? entry;
    await companionReady(since, signal);
    signal.throwIfAborted();
    return await noteInputStartupError(entry.id, null) ?? entry;
  } catch (error) {
    signal.throwIfAborted();
    return await noteInputStartupError(entry.id, `Message queued. Browser startup failed: ${(error as Error).message}`) ?? entry;
  }
}
// Only transient startup work lives here; the outbox owns accepted messages.
const starting = new Map<string, AbortController>();
let stopped = false;
export async function cancelDesktopInput(id: string): Promise<boolean> {
  const start = starting.get(id);
  start?.abort(new Error('Input cancelled'));
  return await cancelInput(id) || !!start;
}
export async function retireDesktopOpening(sessionId: string): Promise<void> {
  for (const id of await retireRemovedOpening(sessionId)) starting.get(id)?.abort(new Error('Input cancelled'));
}
async function startAcceptedInput(entry: InputEntry, controller: AbortController): Promise<void> {
  try {
    await ready(controller.signal);
    controller.signal.throwIfAborted();
    const current = (await listInputs()).find(row => row.id === entry.id);
    controller.signal.throwIfAborted();
    if (current?.state === 'queued') await deliver(current, controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) await noteInputStartupError(entry.id, startupError(error));
  } finally {
    if (starting.get(entry.id) === controller) starting.delete(entry.id);
  }
}
export async function sendDesktopInput(input: InputArgs): Promise<InputEntry> {
  if (stopped) throw new Error('The app is shutting down');
  if (input.mode === 'finish') return enqueueInput(input);
  if (starting.has(input.id)) return enqueueInput(input, undefined, { desktopStartup: true });
  const controller = new AbortController(); starting.set(input.id, controller);
  try {
    const entry = await enqueueInput(input, undefined, { desktopStartup: true });
    if (controller.signal.aborted) { await cancelInput(input.id); controller.signal.throwIfAborted(); }
    if (entry.state !== 'queued' || entry.transportIntent === 'tool' || entry.attachmentDelivery === 'tool') {
      starting.delete(input.id); return entry;
    }
    // Return after durable admission, not after connection startup or native delivery.
    void startAcceptedInput(entry, controller).catch(() => undefined);
    return entry;
  } catch (error) {
    if (starting.get(input.id) === controller) starting.delete(input.id);
    throw error;
  }
}
export function stopInputStartup(): void {
  stopped = true;
  for (const controller of starting.values()) controller.abort(new Error('The app is shutting down'));
  starting.clear();
}
export async function retryQueuedInputBrowser(id: string): Promise<InputEntry | null> {
  if (stopped || starting.has(id)) return null;
  const eligible = (entry: InputEntry | undefined): entry is InputEntry => !!entry && entry.state === 'queued' && entry.purpose !== 'decision' && !!(entry.error?.startsWith(BROWSER_PREFIX) || entry.error?.startsWith(SETUP_PREFIX) || entry.error?.startsWith('Local chat setup failed:'));
  if (!eligible((await listInputs()).find(entry => entry.id === id)) || stopped || starting.has(id)) return null;
  const controller = new AbortController(); starting.set(id, controller);
  try {
    const repaired = await noteInputStartupError(id, null, { desktopStartup: true });
    if (repaired?.error?.startsWith('Local chat setup failed:')) return repaired;
    await ready(controller.signal);
    const entry = (await listInputs()).find(row => row.id === id);
    controller.signal.throwIfAborted();
    return entry?.state === 'queued' ? await deliver(entry, controller.signal, true) : null;
  } catch (error) {
    if (controller.signal.aborted) return null;
    return await noteInputStartupError(id, startupError(error));
  } finally { if (starting.get(id) === controller) starting.delete(id); }
}
export function resetInputStartupForTests(): void { stopInputStartup(); stopped = false; resetBrowserStartupForTests(); }
