import { afterAll, beforeAll, expect, it } from 'vitest';
import { appendEvent, answerUserRequest, createSession, fileUserRequest, flushSessions, initSessionStore,
  readHandoff, resetSessionStoreForTests, updateSessionPlan } from '../src/main/session/store.js';
import { handoffAuthoredText, prepareHandoff, resumeBootstrapMatches, resumeBootstrapText } from '../src/main/session/handoff.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { MAX_CHATGPT_MESSAGE_CHARS } from '../src/shared/user-prompt.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;
beforeAll(async () => { dir = await makeTempDir('clf-handoff-checkpoint-'); initDurableStore(dir); initSessionStore(dir); });
afterAll(async () => { await flushSessions(); await flushDurable(); resetSessionStoreForTests(); resetDurableForTests(); await removeTempDir(dir); });

const authored = 'Continue the existing work and preserve every user requirement. '.repeat(8).trim();

it('freezes all pending request IDs and the saved plan, and retains the unclipped authored brief across restart', async () => {
  const session = await createSession({ conversationId: 'checkpoint-source' });
  const plan = { plan: [{ step: 'Preserve old tests', status: 'in_progress' as const }] };
  await updateSessionPlan(session.id, 'checkpoint-source', plan, 100);
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    const filed = await fileUserRequest(session.id, { command: `verify ${i}`, folder: '/work/app', remote: false,
      purpose: `Verify ${i}`, expected: [], conversationId: 'checkpoint-source' });
    if (!('request' in filed)) throw new Error('request refused');
    ids.push(filed.request.id);
  }
  const full = authored + '\n' + 'middle evidence '.repeat(8_000) + '\nNEXT: verify the current state.';
  const token = 'abcdefghijklmnop';
  const handoff = await prepareHandoff({ sessionId: session.id, text: full, continuationToken: token });
  expect(handoff.checkpoint.plan).toEqual({ ...plan, updatedAt: 100 });
  expect(handoff.checkpoint.openRequestIds).toEqual(ids);
  for (const id of ids) expect(handoff.text).toContain(id);
  expect(resumeBootstrapText(handoff.text, token).length).toBeLessThanOrEqual(MAX_CHATGPT_MESSAGE_CHARS);
  expect(handoff.text).toContain('full authored brief is retained');
  expect(handoff.text).toContain('NEXT: verify the current state.');
  expect(handoffAuthoredText(handoff)).toBe(full);
  await answerUserRequest(session.id, ids[0]!, 'done');
  await updateSessionPlan(session.id, 'checkpoint-source', { plan: [] }, 200);
  await flushSessions(); resetSessionStoreForTests(); initSessionStore(dir);
  const saved = await readHandoff(session.id, handoff.id);
  expect(saved).toBeTruthy();
  expect(handoffAuthoredText(saved!)).toBe(full);
  expect(resumeBootstrapMatches(resumeBootstrapText(saved!.text, token), handoff.text)).toBe(true);
  const reopened = await prepareHandoff({ sessionId: session.id, text: handoffAuthoredText(saved!)! });
  expect(reopened.checkpoint.openRequestIds).toEqual(ids.slice(1));
  expect(reopened.text).not.toContain(ids[0]);
  expect(reopened.text).not.toContain('Preserve old tests');
});

it('copies exact recent call outcomes only, and does not treat a running command as completed', async () => {
  const session = await createSession({ conversationId: 'evidence-source' });
  const record = async (callId: string, conversationId: string, attributionMethod: 'request_id' | 'generation') =>
    appendEvent(session.id, { kind: 'tool_call', time: Date.now(), source: 'mcp', call: {
      callId, tool: 'exec_command', attribution: attributionMethod, attributionMethod, requestId: `request-${callId}`,
      conversationId, args: { text: 'SECRET-ARG', chars: 10, truncated: false }, result: { text: 'SECRET-RESULT', chars: 13, truncated: false },
      outcome: 'ok', durationMs: 1, summary: { title: 'run', kind: 'run', tone: 'neutral' }, process: { sessionId: '1234' }
    } });
  await record('exact-call', 'evidence-source', 'request_id');
  await record('foreign-call', 'other-chat', 'request_id');
  await record('provisional-call', 'evidence-source', 'generation');
  const handoff = await prepareHandoff({ sessionId: session.id, text: authored });
  expect(handoff.checkpoint.calls.map(call => call.callId)).toEqual(['exact-call']);
  expect(handoff.text).toContain('completion not recorded');
  expect(handoff.text).not.toContain('foreign-call');
  expect(handoff.text).not.toContain('provisional-call');
  expect(JSON.stringify(handoff)).not.toContain('SECRET-ARG');
  expect(JSON.stringify(handoff)).not.toContain('SECRET-RESULT');
  expect(handoffAuthoredText(handoff)).toBe(authored);
  expect(handoff.checkpoint.fullBrief).toBeUndefined();
});
