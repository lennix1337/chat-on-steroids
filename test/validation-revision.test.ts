import { afterEach, beforeEach, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { validateNewRoot } from '../src/main/sandbox.js';
import { captureValidationRevision } from '../src/main/validation-revision.js';
import { compareValidationRevisions } from '../src/shared/validation-revision.js';
import { emptyEvidence } from '../src/main/mcp/call-context.js';
import { flushRecorder, recordToolCall, resetRecorderForTests } from '../src/main/session/recorder.js';
import { createSession, flushSessions, getSession, initSessionStore, rebindSession, resetSessionStoreForTests } from '../src/main/session/store.js';
import { readQualityContext } from '../src/main/session/quality-context.js';
import { prepareHandoff } from '../src/main/session/handoff.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;
let work: string;
beforeEach(async () => {
  dir = await makeTempDir('validation-revision-');
  work = path.join(dir, 'workspace');
  await fs.mkdir(path.join(work, 'src'), { recursive: true });
  const approved = await validateNewRoot(work, []);
  initConfigPath(dir); initSessionStore(dir);
  await saveConfig({ ...defaultConfig(), roots: [{ name: 'work', path: approved }] });
  await fs.writeFile(path.join(work, 'src', 'a.ts'), 'const a = 1;');
  await fs.writeFile(path.join(work, 'src', 'b.ts'), 'const b = 2;');
});
afterEach(async () => {
  await flushRecorder(); await flushSessions(); resetRecorderForTests(); resetSessionStoreForTests();
  await removeTempDir(dir);
});

it('compares exact scoped file bytes even for same-length changes and ignores path ordering', async () => {
  const before = await captureValidationRevision('/work', ['src/a.ts', 'src/b.ts']);
  expect(before.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(compareValidationRevisions(before, await captureValidationRevision('/work', ['src/b.ts', 'src/a.ts']))).toBe('unchanged');
  await fs.writeFile(path.join(work, 'src', 'a.ts'), 'const a = 9;');
  expect(compareValidationRevisions(before, await captureValidationRevision('/work', ['src/a.ts', 'src/b.ts']))).toBe('changed');
  expect(compareValidationRevisions(before, await captureValidationRevision('/work', ['src/a.ts']))).toBe('unavailable');
});

it('refuses evidence for a different actual execution directory', async () => {
  expect((await captureValidationRevision('/work', ['src/a.ts'], work)).revision).toBeDefined();
  expect((await captureValidationRevision('/work', ['src/a.ts'], path.join(work, 'src'))).revision).toBeUndefined();
});

it('refuses traversal, absolute paths, links, credential files, missing files and revoked read permission', async () => {
  await fs.mkdir(path.join(work, 'other'));
  await fs.symlink(path.join(work, 'src'), path.join(work, 'other', 'linked'), 'junction');
  await fs.writeFile(path.join(work, '.env'), 'API_KEY=sample-private-value\n');
  for (const file of ['../src/a.ts', '/work/src/a.ts', 'other/linked/a.ts', '.env', 'missing.ts', 'src']) {
    expect((await captureValidationRevision('/work', [file])).revision, file).toBeUndefined();
  }
  await saveConfig({ ...getConfig(), capabilities: { ...getConfig().capabilities, read: false } });
  expect(await captureValidationRevision('/work', ['src/a.ts'])).toMatchObject({ reason: 'permission' });
});

it('records revision evidence under exact request identity, preserves it through compact and detects later edits', async () => {
  const session = await createSession({ conversationId: 'quality-source' });
  const before = await captureValidationRevision('/work', ['src/a.ts']);
  const after = await captureValidationRevision('/work', ['src/a.ts']);
  const call = await recordToolCall({ tool: 'exec_command', args: { cmd: 'arbitrary command' }, content: [{ type: 'text', text: 'raw-output-sentinel' }],
    outcome: 'ok', durationMs: 10, startedAt: Date.now(), requestId: 'quality-exact', conversationId: 'quality-source', sessionId: session.id,
    evidence: { ...emptyEvidence(), validationRevision: { before, after, exitCode: 0, state: 'unchanged' } } });
  expect(call?.validationRevision?.after?.revision).toBe(before.revision);
  const current = await readQualityContext((await getSession(session.id))!, 'quality-source', 'validation');
  expect(current.calls).toMatchObject([{ scope: 'current-frontend', validation: { state: 'unchanged', exitCode: 0, current: 'matches' } }]);
  expect(JSON.stringify(current)).not.toContain('raw-output-sentinel');
  const handoff = await prepareHandoff({ sessionId: session.id, text: 'Preserve all evidence and continue the requested task. '.repeat(8) });
  expect(handoff.checkpoint.calls[0]?.validation).toMatchObject({ state: 'unchanged', pathCount: 1 });
  expect(await rebindSession(session.id, 'quality-source', 'quality-next', handoff.id)).toBe(true);
  await fs.writeFile(path.join(work, 'src', 'a.ts'), 'const a = 7;');
  const stale = await readQualityContext((await getSession(session.id))!, 'quality-next', 'validation');
  expect(stale.calls).toMatchObject([{ scope: 'committed-ancestor', validation: { current: 'stale' } }]);
});

it('never upgrades a pending snapshot or an ordinary successful command into validation evidence', async () => {
  const session = await createSession({ conversationId: 'pending-quality' });
  const before = await captureValidationRevision('/work', ['src/a.ts']);
  await recordToolCall({ tool: 'exec_command', args: { cmd: 'fixture' }, content: [{ type: 'text', text: 'started' }],
    outcome: 'ok', durationMs: 10, startedAt: Date.now(), requestId: 'pending-exact', conversationId: 'pending-quality', sessionId: session.id,
    evidence: { ...emptyEvidence(), validationRevision: { before, after: null, exitCode: null, state: 'pending' } } });
  await recordToolCall({ tool: 'exec_command', args: { cmd: 'npm test' }, content: [{ type: 'text', text: 'success' }],
    outcome: 'ok', durationMs: 10, startedAt: Date.now(), requestId: 'ordinary-exact', conversationId: 'pending-quality', sessionId: session.id });
  const result = await readQualityContext((await getSession(session.id))!, 'pending-quality', 'validation');
  expect(result.calls).toMatchObject([{ validation: { state: 'pending', exitCode: null, current: 'unavailable' } }]);
});
