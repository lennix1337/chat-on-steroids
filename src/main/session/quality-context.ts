import type { SessionEvent, SessionSummary } from '../../shared/session.js';
import { committedResumeAncestorsFromSummary } from '../../shared/session.js';
import { compareValidationRevisions, type ValidationRevisionSnapshot } from '../../shared/validation-revision.js';
import { captureValidationRevision, MAX_VALIDATION_PATHS } from '../validation-revision.js';
import { readRecentEvents, readSessionPlan, readSessionUserRequests } from './store.js';

type RecordedCall = Extract<SessionEvent, { kind: 'tool_call' }>;
const MAX_SOURCE_CHECKS = 3;

function validSnapshot(value: ValidationRevisionSnapshot | null | undefined): value is ValidationRevisionSnapshot {
  return !!value && typeof value.workdir === 'string' && value.workdir.startsWith('/') && value.workdir.length <= 4096 &&
    Array.isArray(value.paths) && value.paths.length > 0 && value.paths.length <= MAX_VALIDATION_PATHS &&
    value.paths.every(file => typeof file === 'string' && file.length > 0 && file.length <= 500) &&
    typeof value.revision === 'string' && /^[a-f0-9]{64}$/.test(value.revision);
}

function matchesQuery(event: RecordedCall, query: string | undefined): boolean {
  if (!query) return true;
  const call = event.call;
  if (query === 'validation') return !!call.validationRevision;
  const searchable = [event.seq, call.callId, call.tool, call.summary.title, call.outcome].join(' ').toLowerCase();
  return query.split(/\s+/).every(term => searchable.includes(term));
}

/** Exact local journal evidence. A revision match is limited to named files and endpoint observations. */
export async function readQualityContext(session: SessionSummary, conversationId: string, query?: string) {
  const ancestors = committedResumeAncestorsFromSummary(session, conversationId);
  const accepted = new Set([conversationId, ...ancestors]);
  const normalized = query?.trim().toLowerCase();
  const exact = (event: SessionEvent): event is RecordedCall => event.kind === 'tool_call' && event.source === 'mcp' &&
    event.call.attributionMethod === 'request_id' && !!event.call.conversationId && accepted.has(event.call.conversationId);
  const [plan, requests, events, validations] = await Promise.all([
    readSessionPlan(session.id), readSessionUserRequests(session.id),
    readRecentEvents(session.id, normalized === 'plan' ? 1 : 20, { kinds: ['tool_call'], maxBytes: 2 * 1024 * 1024,
      acceptEvent: event => exact(event) && matchesQuery(event, normalized) }),
    normalized ? Promise.resolve([]) : readRecentEvents(session.id, 8, { kinds: ['tool_call'], maxBytes: 2 * 1024 * 1024,
      acceptEvent: event => exact(event) && !!event.call.validationRevision })
  ]);
  const latest = new Map<string, RecordedCall>();
  for (const event of [...events, ...validations]) {
    if (!exact(event)) continue;
    const previous = latest.get(event.call.callId);
    if (!previous || previous.seq < event.seq) latest.set(event.call.callId, event);
  }
  const records = [...latest.values()].sort((a, b) => b.seq - a.seq);
  const sourceChecks = new Map<string, ValidationRevisionSnapshot>();
  const calls = [];
  for (const event of records) {
    const call = event.call;
    const evidence = call.validationRevision;
    let validation: Record<string, unknown> | undefined;
    if (evidence) {
      let current = 'unavailable';
      const after = evidence.after;
      if (evidence.state === 'unchanged' && validSnapshot(evidence.before) && validSnapshot(after) &&
          compareValidationRevisions(evidence.before, after) === 'unchanged') {
        const key = JSON.stringify([after.workdir, after.paths]);
        if (!sourceChecks.has(key) && sourceChecks.size < MAX_SOURCE_CHECKS) {
          sourceChecks.set(key, await captureValidationRevision(after.workdir, after.paths));
        }
        const now = sourceChecks.get(key);
        const comparison = now ? compareValidationRevisions(after, now) : null;
        current = comparison === 'unchanged' ? 'matches' : comparison === 'changed' ? 'stale' : comparison ?? 'not-checked';
      }
      validation = { state: evidence.state, exitCode: evidence.exitCode, current,
        ...(validSnapshot(after) ? { revision: after.revision, capturedAt: after.capturedAt, workdir: after.workdir,
          pathCount: after.paths.length,
          ...(normalized === call.callId.toLowerCase() || normalized === String(event.seq) ? { paths: after.paths } : {}) } : {}) };
    }
    calls.push({ seq: event.seq, callId: call.callId, conversationId: call.conversationId, time: event.time,
      scope: call.conversationId === conversationId ? 'current-frontend' : 'committed-ancestor', tool: call.tool,
      outcome: call.outcome, process: call.process ?? null, title: call.summary.title, changedFiles: call.changes?.length ?? 0,
      ...(validation ? { validation } : {}) });
  }
  return { plan: normalized === 'plan' || !plan ? plan : { updatedAt: plan.updatedAt, plan: plan.plan.map(({ step, status }) => ({ step, status })) },
    openUserRequests: requests.filter(row => row.state === 'open').map(row => row.id), calls,
    note: (ancestors.length ? 'Exact current-frontend and committed-ancestor tool records only.' : 'Recent exact current-frontend tool records only.') +
      ' Bounded recent sample. Query a callId for its named paths or query=plan for full plan details. Validation records contain command exit and explicit source-file snapshots, not test assertions. Matching revisions show only the named files matched before/after command and at the current read; transient edits, omitted dependencies, environment and actual test coverage are unverified. A successful tool response or worker report is not a requirement audit or independent review. Revalidate after edits and report missing checks.' };
}
