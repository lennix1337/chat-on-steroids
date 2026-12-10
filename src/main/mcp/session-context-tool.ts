import { z } from 'zod';
import { currentCaller } from './call-context.js';
import { fail, failIdentity, guard, type SurfaceRegistrar } from './kernel.js';
import { toolDeclaration } from './tool-declarations.js';
import { getSession, readHandoff } from '../session/store.js';
import { committedResumeAncestorsFromSummary } from '../../shared/session.js';
import { readQualityContext } from '../session/quality-context.js';
import { handoffAuthoredText } from '../session/handoff.js';
import { searchProjectMemory } from '../project-memory.js';
import { chatsAtOnceStatus } from '../chats-at-once.js';
import { maskSecrets } from '../secrets-shield.js';
import { workerReportIndexForCaller } from '../agents.js';

/** Read-only evidence for the exact current session; no model-supplied session or project ID. */
export function registerSessionContextTool(reg: SurfaceRegistrar): void {
  reg.register('session_context', toolDeclaration('session_context', () => ({
    description: 'Exact session context: ranked project docs; handoff by offset/query; quality evidence (query=validation); own-family reports; local timings. Evidence is not proof of task completion.',
    inputSchema: z.object({ action: z.enum(['memory', 'handoff', 'quality', 'reports', 'metrics']),
      query: z.string().min(1).max(200).optional(), offset: z.number().int().min(0).max(1_000_000).optional(),
      run_id: z.string().uuid().optional() }).strict().superRefine((args, ctx) => {
      if ((args.action === 'memory' && !args.query?.trim()) || ((args.action === 'metrics' || args.action === 'reports') && args.query !== undefined)) ctx.addIssue({ code: 'custom', path: ['query'], message: 'query is required for memory and optional for handoff or quality' });
      if (args.offset !== undefined && args.action !== 'handoff') ctx.addIssue({ code: 'custom', path: ['offset'], message: 'offset is for handoff only' });
      if (args.run_id !== undefined && args.action !== 'reports') ctx.addIssue({ code: 'custom', path: ['run_id'], message: 'run_id is for reports only' });
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  })), args => guard('session_context', async () => {
    if (!reg.sessionToolsLive) return reg.featureDisabled('Session recording', 'Settings → Chat');
    if (!reg.caps.read) return fail('Reading permission is required.');
    const { sessionId, conversationId } = currentCaller();
    if (!sessionId || !conversationId) return failIdentity('Exact current session identity is required.');
    const session = await getSession(sessionId);
    if (!session || session.conversationId !== conversationId) return failIdentity('The session frontend changed.');
    let value: unknown;
    if (args.action === 'memory') {
      if (!reg.caps.browse || !reg.caps.search) return fail('Browse and search permissions are required.');
      value = await searchProjectMemory(sessionId, args.query!);
    } else if (args.action === 'handoff') {
      const handoffId = session.lastCommittedResumeHandoffId ?? session.lastHandoffId;
      const saved = handoffId ? await readHandoff(sessionId, handoffId) : null;
      const authored = saved && handoffAuthoredText(saved);
      const full = authored && maskSecrets(authored).text;
      if (!full || !saved) return fail('No readable saved handoff for this session.');
      const committed = handoffId === session.lastCommittedResumeHandoffId;
      if (committed && saved.provenance && (saved.provenance.sourceConversationId !== committedResumeAncestorsFromSummary(session, conversationId)[0] ||
          (saved.provenance.sourceGeneration !== null && session.chatIds[saved.provenance.sourceGeneration - 1] !== saved.provenance.sourceConversationId))) return fail('Saved handoff source does not match the committed session lineage.');
      const provenance = { handoffId: saved.id, status: committed ? 'committed' : 'saved-uncommitted', createdAt: saved.createdAt,
        source: saved.provenance ?? null, totalChars: full.length };
      let offset = Math.min(args.offset ?? 0, full.length);
      if (offset > 0 && /[\uDC00-\uDFFF]/.test(full[offset] ?? '') && /[\uD800-\uDBFF]/.test(full[offset - 1]!)) offset--;
      let end = Math.min(offset + 8000, full.length);
      if (end < full.length && /[\uD800-\uDBFF]/.test(full[end - 1]!)) end--;
      if (args.query?.trim()) {
        const query = args.query.trim();
        const matches: Array<{ offset: number; text: string }> = [];
        const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
        pattern.lastIndex = offset;
        let hit = pattern.exec(full);
        while (hit && matches.length < 8) {
          let start = Math.max(offset, hit.index - 100);
          if (/[\uDC00-\uDFFF]/.test(full[start] ?? '') && /[\uD800-\uDBFF]/.test(full[start - 1] ?? '')) start--;
          let stop = Math.min(hit.index + hit[0].length + 300, full.length);
          if (stop < full.length && /[\uD800-\uDBFF]/.test(full[stop - 1]!)) stop--;
          matches.push({ offset: start, text: full.slice(start, stop) });
          hit = pattern.exec(full);
        }
        value = { ...provenance, matches, nextOffset: hit?.index ?? null, note: 'Literal query in saved authored text; use offset without query for the surrounding brief.' };
      } else value = { ...provenance, offset, nextOffset: end < full.length ? end : null, text: full.slice(offset, end) };
    } else if (args.action === 'metrics') {
      value = { ...chatsAtOnceStatus(), scope: 'process-local timings; not provider latency or quota' };
    } else if (args.action === 'reports') {
      value = { reports: workerReportIndexForCaller({ ...currentCaller(), ...(args.run_id ? { runId: args.run_id } : {}) }), note: 'Bounded own-family assignment report index. Empty results can mean no selected owned family; use agents status and run_id if needed. A report is a claim, not independent validation. The owning prime or the worker who authored it can retrieve details with agents action=report.' };
    } else {
      value = await readQualityContext(session, conversationId, args.query);
    }
    const current = await getSession(sessionId);
    if (!reg.caps.read || !reg.sessionToolsLive) return fail('Session context permission changed during the read.');
    if (current?.conversationId !== conversationId || current.projectId !== session.projectId ||
        current.lastCommittedResumeHandoffId !== session.lastCommittedResumeHandoffId ||
        (args.action === 'handoff' && current.lastHandoffId !== session.lastHandoffId)) return failIdentity('The session frontend or context changed during the read.');
    return { content: [{ type: 'text', text: maskSecrets(JSON.stringify(value)).text }] };
  }));
}
