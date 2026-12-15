import type { AppApi } from '../preload/index.js';
import type { LocalReinstallPhase, LocalReinstallStatus } from '../shared/local-reinstall.js';
import { $ } from './dom.js';
import { currentLanguage, t, ui } from './i18n.js';

function phaseText(phase: LocalReinstallPhase): string {
  switch (phase) {
    case 'idle': return t('No local reinstall is pending.');
    case 'ready': return t('Ready to install');
    case 'preparing': return t('Preparing reinstall…');
    case 'waiting-for-exit': return t('Waiting for the app to close…');
    case 'installing': return t('Installing local build…');
    case 'verifying': return t('Verifying the new app…');
    case 'restoring': return t('Restoring chats…');
    case 'completed': return t('Completed');
    case 'rolling-back': return t('Rolling back…');
    case 'rolled-back': return t('Previous version restored');
    case 'failed': return t('Failed');
    case 'unknown': return t('Installation status uncertain');
  }
}

function terminal(phase: LocalReinstallPhase): boolean {
  return phase === 'completed' || phase === 'rolled-back' || phase === 'failed' || phase === 'unknown';
}

/** The main process owns both the verified candidate and the actual installation receipt. */
export function initLocalReinstall(
  api: Pick<AppApi, 'authorizeLocalReinstall' | 'onLocalReinstallChanged'>,
  showSettings: () => void,
  confirm: (version: string) => Promise<boolean>,
): { apply: (next?: LocalReinstallStatus, displayVersion?: string) => void } {
  const card = $('localReinstallSettings');
  const notice = $('localReinstallNotice');
  const authorize = $<HTMLButtonElement>('localReinstallAuthorize');
  const dismiss = $<HTMLButtonElement>('localReinstallDismiss');
  let status: LocalReinstallStatus | undefined;
  let installedVersion: string | undefined;
  let dismissed: string | undefined;
  let busy = false;
  let error = false;
  let pushed = 0;

  function identity(next: LocalReinstallStatus): string {
    return JSON.stringify([next.buildId, next.phase, next.updatedAt]);
  }

  function matchesReady(buildId: string, candidateVersion: string): boolean {
    return status?.supported !== false && status?.phase === 'ready' && status.buildId === buildId && status.candidateVersion === candidateVersion;
  }

  function paint(): void {
    const next = status;
    card.hidden = !next || next.supported === false;
    notice.hidden = !next || next.supported === false || next.phase === 'idle' || dismissed === identity(next);
    if (!next) return;
    const summary = () => [next.candidateVersion, phaseText(next.phase)].filter(Boolean).join(' · ');
    ui($('localReinstallCurrent'), 'textContent', () => {
      const version = next.currentVersion ?? installedVersion;
      return version ? t('Version {0}', [version]) : '';
    });
    ui($('localReinstallNoticeText'), 'textContent', () => `${t('Local reinstall')} · ${summary()}`);
    ui($('localReinstallStatus'), 'textContent', summary);
    const message = $('localReinstallMessage');
    message.textContent = next.message ?? '';
    message.hidden = !next.message;
    const errorLine = $('localReinstallError');
    ui(errorLine, 'textContent', () => t('Local reinstall could not be started.'));
    errorLine.hidden = !error;
    authorize.hidden = next.supported === false || next.phase !== 'ready' || !next.buildId || !next.candidateVersion;
    authorize.disabled = busy || authorize.hidden;
    authorize.setAttribute('aria-busy', String(busy));
    dismiss.hidden = !terminal(next.phase);

    const rows = [...(next.history ?? [])].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10);
    $('localReinstallHistory').hidden = rows.length === 0;
    $('localReinstallHistoryRows').replaceChildren(...rows.map(row => {
      const line = document.createElement('em');
      ui(line, 'textContent', () => [row.version, phaseText(row.phase),
        Number.isFinite(row.updatedAt) ? new Date(row.updatedAt).toLocaleString(currentLanguage()) : '', row.message].filter(Boolean).join(' · '));
      return line;
    }));
  }

  function receive(next: LocalReinstallStatus, fromPush = false): void {
    // State snapshots may complete after a newer status push. Never restore an older candidate.
    if (!fromPush && status && next.updatedAt !== undefined && status.updatedAt !== undefined && next.updatedAt < status.updatedAt) return;
    if (fromPush) pushed++;
    if (!status || status.buildId !== next.buildId || status.phase !== next.phase) error = false;
    status = next;
    paint();
  }

  api.onLocalReinstallChanged?.(next => receive(next, true));
  $('localReinstallDetails').addEventListener('click', () => {
    showSettings();
    card.scrollIntoView?.({ block: 'nearest' });
    if (!authorize.hidden && !authorize.disabled) authorize.focus();
    else $('localReinstallTitle').focus();
  });
  dismiss.addEventListener('click', () => {
    if (!status || !terminal(status.phase)) return;
    dismissed = identity(status);
    paint();
    if (document.activeElement === dismiss) $('workspaceSettings').focus();
  });

  authorize.addEventListener('click', async () => {
    if (busy || status?.supported === false || status?.phase !== 'ready' || !status.buildId || !status.candidateVersion) return;
    const { buildId, candidateVersion } = status;
    busy = true;
    error = false;
    paint();
    let before = pushed;
    try {
      if (!await confirm(candidateVersion)) return;
      // The version could have been replaced while the person read the dialog. The main process
      // also checks the exact buildId when accepting this explicit authorization.
      if (!matchesReady(buildId, candidateVersion)) return;
      before = pushed;
      const reply = await api.authorizeLocalReinstall(buildId);
      if (!reply.ok) { if (before === pushed) error = true; return; }
      if (before === pushed) receive(reply.data);
    } catch { if (before === pushed) error = true; }
    finally { busy = false; paint(); }
  });

  return { apply: (next, displayVersion) => {
    installedVersion = displayVersion ?? installedVersion;
    if (!next) { paint(); return; }
    // Once the dedicated owner channel is observed, app-state replies can have begun reading
    // before that push. Their wall-clock timestamps aren't an ordering proof (a ready candidate
    // has no operation time yet), so leave subsequent updates to the owner channel.
    if (pushed) { paint(); return; }
    receive(next);
  } };
}
