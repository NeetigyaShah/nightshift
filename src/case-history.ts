import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pilotEvidenceText } from './pilot.ts';
import { stateIO, trustedStateDirectory } from './state-path.ts';
import { withoutCredentials } from './triage-model.ts';

/**
 * Exact repo/issue evidence history for one case, assembled only from durable records written by NightCrew itself:
 * the issue-triage decision, the issue-history review, and the sanitized stage outputs of earlier attempts. It never reads
 * session exports, run logs or raw issue text, is bounded, and performs no writes. Every field is data, never authority.
 */
export type CaseContext = {
  version: 1;
  repo: string;
  issue: number;
  triage?: { revision: string; state: string; reason: string; status?: string; classification?: string; confidence?: string;
    labels?: string[]; abstention?: string };
  history?: { outcome: string; candidates: { number: number; kind: string; state: string }[];
    finding?: { status: string; reason: string; target?: { kind: string; number: number } }; authoritativeUrl?: string; evidenceReasons?: string[] };
  attempts?: { case: string; stage: string; outcome: string }[];
  conversation?: { case: string; role: 'investigator' | 'inspector'; stage: string; text: string }[];
};
export type CaseContextOptions = {
  /** The case being worked: its own rows are omitted, except verifications before `before` (for the inspector). */
  current?: string;
  before?: number;
};

const maxExcerpts = 8, maxExcerpt = 600, maxConversation = 4000, maxJson = 12 * 1024;
const slugPattern = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}(?![\s\S])/;
const outcomes = ['repair', 'duplicate', 'already-fixed', 'report-only', 'verified', 'fix-rejected', 'infrastructure', 'not-admitted', 'failed', 'blocked',
  'recorded', 'published', 'waiting'];
type Row = Record<string, unknown>;

function withoutLinks(value: string): string {
  // Keep prose; drop links (which can carry tokens) and local paths.
  return value.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi, '[link withheld]')
    .replace(/(^|[\s([={"'`])(?:[a-z]:[\\/]|~?[\\/]|(?:\.{1,2}[\\/])+|[\w.-]+[\\/])[^\s<>"'`]+/gi, '$1[path withheld]');
}
/** A value containing anything credential-like is dropped whole; the rest is redacted, flattened and bounded. */
function clean(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value.length > 8192 || !withoutCredentials(value)) return;
  const text = withoutLinks(pilotEvidenceText(value)).replace(/\s+/g, ' ').trim();
  if (!text) return;
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
const record = (value: unknown): Row | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
function parse(value: unknown): Row | undefined {
  if (typeof value !== 'string') return;
  try { return record(JSON.parse(value)); } catch { return; }
}
const has = (db: DatabaseSync, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const outcome = (value: unknown) => typeof value === 'string' && outcomes.includes(value) ? value : undefined;
const bound = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined;

function triageView(db: DatabaseSync, repo: string, issue: number) {
  if (!has(db, 'issue_triage_v1_case')) return;
  const row = db.prepare(`SELECT id,revision,state,reason,reviewed FROM issue_triage_v1_case
    WHERE number=? AND lower(url)=? ORDER BY rowid DESC LIMIT 1`).get(issue, `https://github.com/${repo}/issues/${issue}`.toLowerCase());
  if (!row) return;
  const decision = parse(row.reviewed);
  const labels = Array.isArray(decision?.labels) ? decision.labels.slice(0, 8).flatMap(label => {
    const value = clean(record(label)?.value, 60);
    return value ? [value] : [];
  }) : undefined;
  const triage: NonNullable<CaseContext['triage']> = { revision: String(row.revision).slice(0, 80), state: String(row.state).slice(0, 16),
    reason: clean(row.reason, 80) ?? 'unrecorded' };
  const fields: [keyof typeof triage, string | undefined][] = [['status', clean(decision?.status, 40)],
    ['classification', clean(record(decision?.classification)?.value, 40)], ['confidence', clean(record(decision?.confidence)?.level, 40)],
    ['abstention', clean(decision?.abstention, 80)]];
  for (const [key, value] of fields) if (value) (triage as Record<string, unknown>)[key] = value;
  if (labels?.length) triage.labels = labels;
  const caseId = String(row.id), revision = String(row.revision);
  return { triage, caseId, revision };
}

function historyView(db: DatabaseSync, repo: string, caseId: string, revision: string) {
  if (!has(db, 'issue_history_runtime_v1_case')) return;
  const row = db.prepare('SELECT result FROM issue_history_runtime_v1_case WHERE case_id=? AND revision=?').get(caseId, revision);
  const result = parse(row?.result);
  const outcomeText = clean(result?.outcome, 40);
  if (!result || !outcomeText) return;
  const candidates = (Array.isArray(result.candidates) ? result.candidates : []).slice(0, 10).flatMap(value => {
    const c = record(value), number = bound(c?.number), kind = clean(c?.kind, 10), state = clean(c?.state, 10);
    return number && kind && state ? [{ number, kind, state }] : [];
  });
  const view: NonNullable<CaseContext['history']> = { outcome: outcomeText, candidates };
  const review = record(result.review), finding = record(review?.finding);
  const status = clean(finding?.status, 40), reason = clean(finding?.reason, 120);
  if (status && reason) {
    const target = record(finding?.target), number = bound(target?.number), kind = clean(target?.kind, 10);
    view.finding = { status, reason, ...(number && kind ? { target: { kind, number } } : {}) };
  }
  const target = view.finding?.target;
  if (target && (target.kind === 'issue' || target.kind === 'pull')) {
    const url = `https://github.com/${repo}/${target.kind === 'pull' ? 'pull' : 'issues'}/${target.number}`;
    if (review?.authoritativeUrl === url) view.authoritativeUrl = url;
  }
  const reasons = (Array.isArray(review?.evidenceReasons) ? review.evidenceReasons : []).slice(0, 4).flatMap(r => clean(r, 80) ?? []);
  if (reasons.length) view.evidenceReasons = reasons;
  return view;
}

const stageList = ['assessment', 'verification', 'verification-1', 'verification-2', 'verification-3', 'publication'];
function priorWork(db: DatabaseSync, repo: string, issue: number, options: CaseContextOptions) {
  if (!has(db, 'cases') || !has(db, 'outputs')) return {};
  const cases = db.prepare(`SELECT id,status FROM cases WHERE repo = ? COLLATE NOCASE AND CASE WHEN json_valid(signal) THEN
    json_extract(signal,'$.kind')='issue' AND json_extract(signal,'$.issue')=? AND json_extract(signal,'$.repo')=? COLLATE NOCASE ELSE 0 END
    ORDER BY updated DESC,id LIMIT 8`).all(repo, issue, repo) as { id: string; status: string }[];
  const query = db.prepare(`SELECT stage, CASE WHEN length(CAST(value AS BLOB)) <= 65536 THEN value END AS value FROM outputs
    WHERE case_id=? AND stage IN (${stageList.map(() => '?').join(',')})`);
  const attempts: NonNullable<CaseContext['attempts']> = [];
  const conversation: NonNullable<CaseContext['conversation']> = [];
  for (const { id, status } of cases.reverse()) {
    const current = id === options.current;
    if (current && options.before === undefined) continue;
    const rows = new Map((query.all(id, ...stageList) as { stage: string; value: unknown }[]).map(r => [r.stage, parse(r.value)]));
    const label = id.slice(0, 12);
    for (const stage of stageList) {
      const row = rows.get(stage);
      const round = /^verification-(\d)$/.exec(stage)?.[1];
      // The current case contributes only inspections that finished before this round.
      if (!row || (current && (!round || Number(round) >= options.before!))) continue;
      const parts = (...values: unknown[]) => values.flatMap(v => clean(v, 300) ?? []);
      if (stage === 'assessment') {
        const kind = outcome(row.disposition);
        if (!kind) continue;
        attempts.push({ case: label, stage, outcome: kind });
        const text = parts(row.reason, row.rootCause && `Root cause: ${String(row.rootCause).slice(0, 300)}`,
          ...(Array.isArray(row.evidence) ? row.evidence.slice(0, 2) : [])).join(' | ');
        if (text) conversation.push({ case: label, role: 'investigator', stage, text: text.slice(0, maxExcerpt) });
      } else if (stage === 'publication') {
        const kind = outcome(row.outcome) ?? outcome(row.status);
        if (kind) attempts.push({ case: label, stage, outcome: kind });
      } else if (typeof row.passed === 'boolean') {
        attempts.push({ case: label, stage, outcome: row.passed ? 'verified' : row.retryable === true ? 'fix-rejected' : status === 'done' ? 'failed' : 'infrastructure' });
        const text = parts(row.reason, ...(Array.isArray(row.evidence) ? row.evidence.slice(0, 3) : [])).join(' | ');
        if (text) conversation.push({ case: label, role: 'inspector', stage, text: text.slice(0, maxExcerpt) });
      }
    }
  }
  let kept = conversation.slice(-maxExcerpts), total = kept.reduce((n, e) => n + e.text.length, 0);
  while (total > maxConversation && kept.length) total -= kept.shift()!.text.length;
  return { attempts: attempts.slice(-24), conversation: kept };
}

/** Build the bounded exact-issue context from an open database, or undefined when no matching source exists. */
export function buildCaseContext(db: DatabaseSync, repo: string, issue: number, options: CaseContextOptions = {}): CaseContext | undefined {
  if (!slugPattern.test(repo) || !Number.isSafeInteger(issue) || issue < 1) throw new Error('Invalid case history identity');
  const found = triageView(db, repo, issue);
  const view: CaseContext = { version: 1, repo, issue };
  if (found) {
    view.triage = found.triage;
    const history = historyView(db, repo, found.caseId, found.revision);
    if (history) view.history = history;
  }
  const { attempts, conversation } = priorWork(db, repo, issue, options);
  if (attempts?.length) view.attempts = attempts;
  if (conversation?.length) view.conversation = conversation;
  if (!view.triage && !view.attempts) return;
  // Shed the oldest free text first so the whole record stays model- and report-safe.
  while (view.conversation?.length && JSON.stringify(view).length > maxJson) view.conversation.shift();
  if (view.conversation && !view.conversation.length) delete view.conversation;
  return JSON.stringify(view).length > maxJson ? undefined : view;
}

/**
 * Read-only view for the report: no initialization, queue, service call or write. Synchronous. Returns undefined when
 * the state holds nothing for this exact repository and issue.
 */
export function readCaseHistory(stateDir: string, repo: string, issue: number): CaseContext | undefined {
  if (!slugPattern.test(repo) || !Number.isSafeInteger(issue) || issue < 1) throw new Error('Invalid case history identity');
  const path = join(trustedStateDirectory(stateDir), 'cases.sqlite');
  if (!stateIO(() => lstatSync(path, { throwIfNoEntry: false }))) return;
  return stateIO(() => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return buildCaseContext(db, repo, issue, { current: undefined, before: undefined }); } finally { db.close(); }
  });
}

/** Only the bounded, validated shape may travel to a worker as case data. */
export function isCaseContext(value: unknown): value is CaseContext {
  const view = record(value);
  return !!view && view.version === 1 && JSON.stringify(view).length <= maxJson &&
    Object.keys(view).every(key => ['version', 'repo', 'issue', 'triage', 'history', 'attempts', 'conversation'].includes(key));
}
