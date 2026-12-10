/** One browser startup owner for explicit work and durable recovery. */
import { bridgeStatus, browserWakeConnected } from './bridge.js';
import { isPreferredBrowserRunning, openInPreferredBrowser } from './browser.js';
import { getConfig } from './config.js';

let waking: { lastSeenAt: number | null; selected: string; work: Promise<void>; finished: boolean; observedRunning: boolean } | null = null;
/** One browser startup per absence episode, shared by authored sends, discovery and owed recovery. */
export async function wakeBrowserUrl(url: string, retry = false, backgroundStartup = false,
  authority?: { current(): boolean | Promise<boolean> }): Promise<void> {
  if (authority && !await authority.current()) return;
  const browser = await bridgeStatus();
  if (browserWakeConnected()) { waking = null; return; }
  const selected = getConfig().ui.chatBrowser ?? 'chrome';
  // The companion can be missing because its protocol is incompatible or MV3 is
  // suspended. Only process absence permits an OS launch; forwarding a URL to
  // an existing Chrome process can activate it even with minimized startup flags.
  const prior = waking;
  const priorFinished = prior?.finished === true;
  const running = await isPreferredBrowserRunning();
  // The process query yields. Off, a collected reply or a new navigation can revoke
  // the exact recovery meanwhile; a missing socket alone never proves Chrome exited.
  if (authority && !await authority.current()) return;
  // Both the process probe and durable recovery validation may yield.
  if (selected !== (getConfig().ui.chatBrowser ?? 'chrome')) return;
  if (browserWakeConnected()) { waking = null; return; }
  if (running !== false) {
    // Seeing the launched process alive ends its absence episode, even if the
    // extension has not authenticated yet. A later confirmed exit is a new one.
    if (running === true && waking === prior && prior?.selected === selected) {
      prior.observedRunning = true;
      if (prior.finished) waking = null;
    }
    return;
  }
  // A probe that overlaps a launch cannot spend that launch's opening authority,
  // even if the OS handoff finished or the HTTP presence timestamp changed meanwhile.
  if (waking?.selected === selected && (waking !== prior || !priorFinished)) return waking.work;
  if (waking === prior && priorFinished && (retry || prior?.observedRunning)) waking = null;
  // Until the extension registers, another explicit send belongs to the same startup.
  // A changed browser choice starts a distinct attempt without adopting the old family.
  if (waking?.lastSeenAt === browser.lastSeenAt && waking.selected === selected) return waking.work;
  const work = (async () => {
    await (backgroundStartup ? openInPreferredBrowser(url, { backgroundStartup: true }) : openInPreferredBrowser(url));
  })();
  const attempt = { lastSeenAt: browser.lastSeenAt, selected, work, finished: false, observedRunning: false };
  waking = attempt;
  try { await work; } finally { attempt.finished = true; }
}

/** The user's startup connection preference also starts the selected external companion. */
export async function wakeBrowserAtStartup(current: () => boolean): Promise<void> {
  const allowed = () => current() && getConfig().ui.autoConnect &&
    getConfig().ui.browserOnly !== true && getConfig().ui.chatBrowser !== 'cos';
  if (!allowed()) return;
  await wakeBrowserUrl('https://chatgpt.com/', false, true, { current: allowed });
}
export function resetBrowserStartupForTests(): void { waking = null; }
