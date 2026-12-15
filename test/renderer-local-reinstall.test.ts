import { expect, it, vi } from 'vitest';
import type { LocalReinstallStatus } from '../src/shared/local-reinstall.js';
import { mountChat, waitFor } from './renderer-state.harness.js';

vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), newTab: vi.fn(() => null),
  tabs: vi.fn(() => []), selectTab: vi.fn(), closeTab: vi.fn()
}) }));
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));

const ready = (buildId: string, candidateVersion: string, updatedAt: number): LocalReinstallStatus => ({
  phase: 'ready', buildId, candidateVersion, currentVersion: '2.1.59 v1', updatedAt
});

it('requires explicit authorization of the still-current displayed local build', async () => {
  let changed!: (status: LocalReinstallStatus) => void;
  const authorizeLocalReinstall = vi.fn().mockResolvedValue({ ok: true, data: { ...ready('build-b', '2.1.59 v3', 3), phase: 'preparing' } });
  const { window: w } = await mountChat({ displayVersion: '2.1.59 v1', localReinstall: ready('build-a', '2.1.59 v2', 1) }, [], {
    authorizeLocalReinstall,
    onLocalReinstallChanged: fn => { changed = fn; return () => undefined; }
  });
  const doc = w.document;
  const button = doc.getElementById('localReinstallAuthorize') as HTMLButtonElement;
  const dialog = () => doc.getElementById('updateRestartDialog') as HTMLDialogElement | null;
  expect(doc.getElementById('localReinstallCurrent')!.textContent).toContain('2.1.59 v1');
  expect(doc.getElementById('localReinstallNoticeText')!.textContent).toContain('2.1.59 v2');
  expect(authorizeLocalReinstall).not.toHaveBeenCalled();
  (doc.getElementById('localReinstallDetails') as HTMLButtonElement).click();
  expect(doc.querySelector('[data-panel="general"]')!.classList.contains('is-active')).toBe(true);
  button.click();
  await waitFor(() => expect(dialog()?.open).toBe(true));
  expect(dialog()!.textContent).toContain('2.1.59 v2');
  expect(doc.activeElement?.textContent).toBe('Keep working');
  (doc.activeElement as HTMLButtonElement).click();
  await waitFor(() => expect(button.disabled).toBe(false));
  expect(authorizeLocalReinstall).not.toHaveBeenCalled();

  button.click();
  await waitFor(() => expect(dialog()?.open).toBe(true));
  changed(ready('build-b', '2.1.59 v3', 2));
  dialog()!.querySelector<HTMLButtonElement>('.update-restart-go')!.click();
  await waitFor(() => expect(button.disabled).toBe(false));
  expect(authorizeLocalReinstall).not.toHaveBeenCalled();

  button.click();
  await waitFor(() => expect(dialog()?.open).toBe(true));
  expect(dialog()!.textContent).toContain('2.1.59 v3');
  dialog()!.querySelector<HTMLButtonElement>('.update-restart-go')!.click();
  await waitFor(() => expect(authorizeLocalReinstall).toHaveBeenCalledExactlyOnceWith('build-b'));
  await waitFor(() => expect(doc.getElementById('localReinstallStatus')!.textContent).toContain('Preparing reinstall'));
  expect(button.hidden).toBe(true);
});

it('preserves newer progress across stale app state and keeps terminal history available', async () => {
  let changed!: (status: LocalReinstallStatus) => void;
  const pending = ready('build-a', '2.1.59 v2', 1);
  const { window: w, state, push } = await mountChat({ localReinstall: pending }, [], {
    onLocalReinstallChanged: fn => { changed = fn; return () => undefined; }
  });
  const doc = w.document;
  const notice = doc.getElementById('localReinstallNotice')!;
  const button = doc.getElementById('localReinstallAuthorize') as HTMLButtonElement;
  const status = doc.getElementById('localReinstallStatus')!;
  changed({ ...pending, phase: 'verifying', updatedAt: 2 });
  push({ ...state, localReinstall: pending });
  expect(status.textContent).toContain('Verifying the new app');
  expect(button.hidden).toBe(true);

  changed({ ...pending, phase: 'completed', currentVersion: '2.1.59 v2', updatedAt: 3, history: [
    { buildId: 'build-a', version: '2.1.59 v2', phase: 'completed', updatedAt: 3 }
  ] });
  expect(notice.hidden).toBe(false);
  expect(notice.textContent).toContain('Completed');
  expect(doc.getElementById('localReinstallHistoryRows')!.textContent).toContain('2.1.59 v2');
  (doc.getElementById('localReinstallDismiss') as HTMLButtonElement).click();
  expect(notice.hidden).toBe(true);
  push({ ...state, localReinstall: pending });
  expect(notice.hidden).toBe(true);
  expect(doc.getElementById('localReinstallHistory')!.hidden).toBe(false);
  expect(doc.getElementById('localReinstallCurrent')!.textContent).toContain('2.1.59 v2');

  // A new candidate has no operation timestamp yet. A state reply from the old operation
  // must not replace the direct owner projection just because it has a timestamp.
  changed({ phase: 'ready', buildId: 'build-b', candidateVersion: '2.1.59 v3', currentVersion: '2.1.59 v2' });
  push({ ...state, localReinstall: { ...pending, phase: 'completed', updatedAt: 3 } });
  expect(status.textContent).toContain('2.1.59 v3');
  expect(button.hidden).toBe(false);
  expect(notice.hidden).toBe(false);

  changed({ phase: 'idle', supported: false });
  expect(doc.getElementById('localReinstallSettings')!.hidden).toBe(true);
  expect(notice.hidden).toBe(true);
});
