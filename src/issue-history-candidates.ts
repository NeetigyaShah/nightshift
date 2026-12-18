import { createHash } from 'node:crypto';
import type { IssueTriagePacket } from './issue-triage.ts';

export const historyCandidateLimits = Object.freeze({ pageItems: 40, pagesPerBatch: 3, shortlist: 10 });

type Repository = Readonly<IssueTriagePacket['repository']>;
type Subject = Readonly<Pick<IssueTriagePacket['issue'], 'number' | 'revision' | 'title' | 'body'>>;
type Entry = { kind: 'issue'; state: 'open' | 'closed' } | { kind: 'pull'; state: 'merged' };
const hintKinds = ['error', 'symbol', 'symptom'] as const;
const matchKinds = [...hintKinds, 'title'] as const;
type Hint = Readonly<{ kind: typeof hintKinds[number]; text: string }>;
export type HistoryQuery = Readonly<{ repository: Repository; subject: Subject; hints?: readonly Hint[] }>;
export type HistoryRecord = Readonly<Entry & { repository: Repository; number: number; title: string; body: string }>;

type Span = Readonly<{ field: 'title' | 'body'; offset: number; length: number }>;
type Reason = Readonly<{ kind: typeof matchKinds[number]; hits: readonly Readonly<{ subject: Span; candidate: Span }>[] }>;
/** Locators into the exact snapshot text (UTF-16 offsets). This is a retrieval lead, not an equivalence claim. */
export type HistoryCandidate = Readonly<Entry & { number: number; reasons: readonly Reason[] }>;
type Shortlist = { candidates: readonly HistoryCandidate[]; truncated: boolean };

type Fields = Record<string, unknown>;
const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const natural = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const positive = (v: unknown): v is number => natural(v) && v > 0;
const unsafe = /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u;
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && !unsafe.test(v);
const line = (v: unknown, max: number): v is string => text(v, max) && !!v && v.trim() === v && !/[\n\t]/u.test(v);
const title = (v: unknown): v is string => line(v, 240);
const body = (v: unknown): v is string => text(v, 4000);
const digest = (v: unknown): v is string => typeof v === 'string' && v.length === 64 && /^[a-f0-9]{64}$/u.test(v);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const wordPattern = /[\p{L}\p{N}\p{M}_]+/gu;
const symbolPattern = /[$\p{L}_][$\p{L}\p{N}\p{M}_]*(?:\.[$\p{L}_][$\p{L}\p{N}\p{M}_]*)*/gu;
const words = (value: string) => [...value.matchAll(wordPattern)].map(m => ({ token: m[0].toLowerCase(), offset: m.index, length: m[0].length }));
const generic = new Set(['about', 'again', 'after', 'before', 'could', 'error', 'from', 'have', 'issue', 'please', 'report', 'that', 'their', 'this', 'when', 'with', 'would']);

function repository(v: unknown): Repository | undefined {
  if (!object(v) || !line(v.id, 20) || !/^[1-9][0-9]*$/u.test(v.id) || !line(v.slug, 140) ||
      !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/iu.test(v.slug) || ['.', '..'].includes(v.slug.split('/')[1]!)) return;
  return { id: v.id, slug: v.slug.toLowerCase() };
}

function normalizeQuery(v: unknown) {
  if (!object(v) || !object(v.subject)) return;
  const repo = repository(v.repository);
  const { number, revision, title: t, body: b } = v.subject;
  if (!repo || !positive(number) || !digest(revision) || !title(t) || !body(b)) return;
  const hints: Hint[] = [];
  if (v.hints !== undefined) {
    if (!Array.isArray(v.hints) || v.hints.length > 12) return;
    for (const hint of v.hints) {
      if (!object(hint) || !line(hint.text, 200)) return;
      const { kind, text: value } = hint;
      if (kind === 'error' ? !words(value).length : kind === 'symbol' ? ![...value.matchAll(symbolPattern)].some(m => m[0] === value)
        : kind === 'symptom' ? words(value).length < 2 : true) return;
      if (kind === 'error' || kind === 'symbol' || kind === 'symptom') {
        if (!hints.some(h => h.kind === kind && h.text === value)) hints.push({ kind, text: value });
      }
    }
  }
  hints.sort((a, b) => compare(a.kind, b.kind) || compare(a.text, b.text));
  return { repository: repo, subject: { number, revision, title: t, body: b }, hints };
}

type Query = NonNullable<ReturnType<typeof normalizeQuery>>;
function entry(v: Fields): Entry | undefined {
  if (v.kind === 'issue' && (v.state === 'open' || v.state === 'closed')) return { kind: v.kind, state: v.state };
  if (v.kind === 'pull' && v.state === 'merged') return { kind: v.kind, state: v.state };
}

function record(v: unknown, scope: Repository) {
  if (!object(v) || !positive(v.number) || !title(v.title) || !body(v.body)) return;
  const repo = repository(v.repository), category = entry(v);
  if (!category || repo?.id !== scope.id || repo.slug !== scope.slug) return;
  return { category, number: v.number, title: v.title, body: v.body };
}

type NormalizedRecord = NonNullable<ReturnType<typeof record>>;
type MatchText = Pick<Subject, 'title' | 'body'>;
const fields = ['title', 'body'] as const;
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function hintSpan(value: MatchText, hint: Hint): Span | undefined {
  for (const field of fields) {
    const content = value[field];
    if (hint.kind === 'symptom') {
      const tokens = words(content), phrase = words(hint.text).map(w => w.token);
      const index = tokens.findIndex((_, i) => phrase.every((w, j) => tokens[i + j]?.token === w));
      if (index < 0) continue;
      const first = tokens[index]!, last = tokens[index + phrase.length - 1]!;
      return { field, offset: first.offset, length: last.offset + last.length - first.offset };
    }
    const match = hint.kind === 'symbol' ? [...content.matchAll(symbolPattern)].find(m => m[0] === hint.text)
      : new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_$])${escapeRegex(hint.text)}(?![\\p{L}\\p{N}\\p{M}_$])`, 'u').exec(content);
    if (match) return { field, offset: match.index, length: match[0].length };
  }
}

function titleReason(subject: string, candidate: string): Reason | undefined {
  const tokens = words(candidate);
  const hits: Reason['hits'][number][] = [];
  const seen = new Set<string>();
  for (const left of words(subject)) {
    if (left.token.length < 4 || generic.has(left.token) || seen.has(left.token)) continue;
    seen.add(left.token);
    const right = tokens.find(r => r.token === left.token);
    if (!right) continue;
    hits.push({ subject: { field: 'title', offset: left.offset, length: left.length },
      candidate: { field: 'title', offset: right.offset, length: right.length } });
    if (hits.length === 2) return { kind: 'title', hits };
  }
}

const score = (c: HistoryCandidate) => c.reasons.reduce((n, r) => n + (8 >> matchKinds.indexOf(r.kind)), 0);
const rank = (a: HistoryCandidate, b: HistoryCandidate) => score(b) - score(a) || a.number - b.number;

function match(query: Query, row: NormalizedRecord): HistoryCandidate | undefined {
  const reasons: Reason[] = [];
  for (const hint of query.hints) {
    if (reasons.some(r => r.kind === hint.kind)) continue;
    const subject = hintSpan(query.subject, hint);
    if (!subject) continue;
    const candidate = hintSpan(row, hint);
    if (candidate) reasons.push({ kind: hint.kind, hits: [{ subject, candidate }] });
  }
  const byTitle = titleReason(query.subject.title, row.title);
  if (byTitle) reasons.push(byTitle);
  if (reasons.length) return { ...row.category, number: row.number, reasons };
}

function select(query: Query, rows: readonly NormalizedRecord[]) {
  const groups = new Map<number, NormalizedRecord | null>();
  for (const row of rows) {
    if (row.number === query.subject.number) continue;
    const previous = groups.get(row.number);
    if (previous === undefined) groups.set(row.number, row);
    else if (previous && (previous.category.kind !== row.category.kind || previous.category.state !== row.category.state ||
        previous.title !== row.title || previous.body !== row.body)) groups.set(row.number, null);
  }
  let searched = 0;
  const candidates: HistoryCandidate[] = [];
  for (const row of groups.values()) {
    if (!row) continue;
    searched++;
    const candidate = match(query, row);
    if (candidate) candidates.push(candidate);
  }
  return { searched, candidates };
}

/** Pure ranking for one bounded collection. Reject invalid rows, collapse identical records, and discard conflicting identities. */
export function retrieveHistoryCandidates(query: HistoryQuery, records: readonly HistoryRecord[]):
  ({ status: 'ok'; searched: number; matched: number } & Shortlist) | { status: 'invalid-input' | 'record-limit' } {
  const scope = normalizeQuery(query);
  if (!scope || !Array.isArray(records)) return { status: 'invalid-input' };
  if (records.length > historyCandidateLimits.pageItems) return { status: 'record-limit' };
  const rows = records.flatMap(row => record(row, scope.repository) ?? []);
  const { searched, candidates } = select(scope, rows);
  return { status: 'ok', searched, matched: candidates.length, truncated: candidates.length > historyCandidateLimits.shortlist,
    candidates: candidates.sort(rank).slice(0, historyCandidateLimits.shortlist) };
}

export type HistoryPageRequest = Readonly<{ repository: Repository; snapshot: string; cursor: string | null; limit: number }>;
export type HistoryPage = Readonly<{
  records: readonly HistoryRecord[];
} & ({ complete: true; nextCursor: null } | { complete: false; nextCursor: string })>;

export type HistoryCheckpoint = Readonly<{
  version: 1;
  binding: string;
  cursor: string | null;
  complete: boolean;
  beforeNumber: number | null;
  pages: number;
  /** Distinct eligible records evaluated, including nonmatches; excludes self and discarded conflicts. */
  searched: number;
  matched: number;
  candidates: readonly HistoryCandidate[];
}>;

export type HistoryBatch = Readonly<{
  query: HistoryQuery;
  snapshot: string;
  checkpoint?: unknown;
  readPage(request: HistoryPageRequest): Promise<HistoryPage>;
  persist(checkpoint: HistoryCheckpoint): Promise<void>;
}>;

type Progress = { checkpoint: HistoryCheckpoint; truncated: boolean };
export type HistoryBatchResult =
  | { status: 'invalid-input' | 'invalid-checkpoint' }
  | ({ status: 'partial' | 'complete' } & Progress)
  | ({ status: 'interrupted'; reason: 'source-failed' | 'invalid-page' | 'save-failed' } & Progress);

const opaque = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !/[\x00-\x1f\x7f]/u.test(v);
const keys = (v: Fields, names: readonly string[]) => Object.keys(v).length === names.length && names.every(k => Object.hasOwn(v, k));

function span(v: unknown, limits: { title: number; body: number }): v is Span {
  return object(v) && keys(v, ['field', 'offset', 'length']) && (v.field === 'title' || v.field === 'body') &&
    natural(v.offset) && positive(v.length) && v.offset + v.length <= limits[v.field];
}

function savedCandidate(v: unknown, query: Query): v is HistoryCandidate {
  if (!object(v) || !keys(v, ['kind', 'state', 'number', 'reasons']) || !entry(v) || !positive(v.number) ||
      v.number === query.subject.number || !Array.isArray(v.reasons) || !v.reasons.length || v.reasons.length > matchKinds.length) return false;
  let previous = -1;
  for (const reason of v.reasons) {
    if (!object(reason) || !keys(reason, ['kind', 'hits'])) return false;
    const index = matchKinds.findIndex(kind => kind === reason.kind);
    if (index <= previous || !Array.isArray(reason.hits) || reason.hits.length !== (reason.kind === 'title' ? 2 : 1)) return false;
    previous = index;
    for (const hit of reason.hits) {
      if (!object(hit) || !keys(hit, ['subject', 'candidate']) ||
          !span(hit.subject, { title: query.subject.title.length, body: query.subject.body.length }) ||
          !span(hit.candidate, { title: 240, body: 4000 }) ||
          (reason.kind === 'title' && (hit.subject.field !== 'title' || hit.candidate.field !== 'title'))) return false;
    }
  }
  return true;
}

function validCheckpoint(v: unknown, query: Query, binding: string): v is HistoryCheckpoint {
  if (!object(v) || !keys(v, ['version', 'binding', 'cursor', 'complete', 'beforeNumber', 'pages', 'searched', 'matched', 'candidates']) ||
      v.version !== 1 || v.binding !== binding || typeof v.complete !== 'boolean' || !natural(v.pages) || !natural(v.searched) ||
      !natural(v.matched) || v.matched > v.searched || v.searched > v.pages * historyCandidateLimits.pageItems ||
      !Array.isArray(v.candidates) || v.candidates.length !== Math.min(v.matched, historyCandidateLimits.shortlist)) return false;
  if (v.pages === 0) return !v.complete && v.cursor === null && v.beforeNumber === null;
  if (v.complete ? v.cursor !== null : !opaque(v.cursor)) return false;
  if (!positive(v.beforeNumber)) return v.beforeNumber === null && v.complete && v.pages === 1 && v.searched === 0;
  const seen = new Set<number>();
  let previous: HistoryCandidate | undefined;
  for (const c of v.candidates) {
    if (!savedCandidate(c, query) || c.number < v.beforeNumber || seen.has(c.number) || (previous && rank(previous, c) >= 0)) return false;
    seen.add(c.number);
    previous = c;
  }
  return true;
}

function acceptPage(value: unknown, checkpoint: HistoryCheckpoint, query: Query): HistoryCheckpoint | undefined {
  if (!object(value) || typeof value.complete !== 'boolean' || !Array.isArray(value.records) ||
      value.records.length > historyCandidateLimits.pageItems) return;
  const cursor = value.nextCursor;
  if (value.complete ? cursor !== null : !opaque(cursor) || cursor === checkpoint.cursor || !value.records.length) return;
  let beforeNumber = checkpoint.beforeNumber;
  const rows: NormalizedRecord[] = [];
  for (const item of value.records) {
    const row = record(item, query.repository);
    if (!row || (checkpoint.beforeNumber !== null && row.number >= checkpoint.beforeNumber)) return;
    beforeNumber = Math.min(beforeNumber ?? row.number, row.number);
    rows.push(row);
  }
  const { searched, candidates } = select(query, rows);
  const next = { ...checkpoint, cursor: typeof cursor === 'string' ? cursor : null, beforeNumber, complete: value.complete,
    pages: checkpoint.pages + 1, searched: checkpoint.searched + searched, matched: checkpoint.matched + candidates.length,
    candidates: [...checkpoint.candidates, ...candidates].sort(rank).slice(0, historyCandidateLimits.shortlist) };
  if (natural(next.pages) && natural(next.searched) && natural(next.matched)) return next;
}

/**
 * Neetigya's later run/report adapter owns authorization, I/O and serialized checkpoint writes. It must traverse
 * one immutable, authorized snapshot of ALL open/closed issues and merged PRs (no title/date filter), with descending,
 * nonoverlapping GitHub number ranges across pages. Rows may be unordered within a page. It must retain the exact text
 * used for citations, provide stable, non-secret snapshot/continuation tokens, and signal completion only at the end.
 * Tokens are never interpreted as URLs or numbers. The cross-page number boundary catches overlaps without an unbounded ID set.
 * A malformed, foreign or overlapping page is not acknowledged; same-page conflicting identities are discarded.
 *
 * Persist each accepted page atomically (including the final one) and resolve only when durable. The module keeps the
 * last acknowledged checkpoint on failure; reload durable state before retrying if a write's outcome is uncertain.
 * Resume with that serialized checkpoint and the same binding. `partial` means more pages remain; `truncated` means
 * the eligible matches seen so far exceed the shortlist, independent of scan completion. Neither rank nor absence proves a verdict.
 */
export async function scanHistoryCandidates(input: HistoryBatch): Promise<HistoryBatchResult> {
  const query = normalizeQuery(input.query);
  const { snapshot, checkpoint: saved, readPage, persist } = input;
  if (!query || !opaque(snapshot) || typeof readPage !== 'function' || typeof persist !== 'function') return { status: 'invalid-input' };
  const binding = createHash('sha256').update(JSON.stringify([1, snapshot, query])).digest('hex');
  if (saved !== undefined && !validCheckpoint(saved, query, binding)) return { status: 'invalid-checkpoint' };
  let checkpoint: HistoryCheckpoint = saved === undefined ? { version: 1, binding, cursor: null, complete: false,
    beforeNumber: null, pages: 0, searched: 0, matched: 0, candidates: [] } : structuredClone(saved);
  const progress = (): Progress => ({ checkpoint, truncated: checkpoint.matched > checkpoint.candidates.length });
  for (let i = 0; !checkpoint.complete && i < historyCandidateLimits.pagesPerBatch; i++) {
    let page: HistoryPage;
    try {
      page = await readPage({ repository: { ...query.repository }, snapshot, cursor: checkpoint.cursor, limit: historyCandidateLimits.pageItems });
    } catch { return { status: 'interrupted', reason: 'source-failed', ...progress() }; }
    const next = acceptPage(page, checkpoint, query);
    if (!next) return { status: 'interrupted', reason: 'invalid-page', ...progress() };
    try { await persist(structuredClone(next)); }
    catch { return { status: 'interrupted', reason: 'save-failed', ...progress() }; }
    checkpoint = next;
  }
  return { status: checkpoint.complete ? 'complete' : 'partial', ...progress() };
}