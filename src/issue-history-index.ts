import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { HistoryQuery, HistoryRecord } from './issue-history-candidates.ts';

export const historyIndexLimits = Object.freeze({ pageItems: 40, payloadBytes: 2 * 1024 * 1024,
  title: 240, body: 4000, queryTerms: 24, results: 10 });
const version = 1;
const prefix = 'issue_history_v1';
type Repository = HistoryRecord['repository'];
/** A source-ordered version for this identity, not the time the adapter received the page. */
export type HistoryIndexRecord = HistoryRecord & Readonly<{ sourceVersion: number }>;
export type HistoryIndexPosition = Readonly<{
  version: typeof version; repository: Repository; generation: number; page: number;
  snapshot: string | null; cursor: string | null;
}>;
type Mode = 'backfill' | 'refresh' | 'reconcile';
type Status = 'unstarted' | 'partial' | 'ready' | 'ready-empty';
export type HistoryIndexProgress = Readonly<{
  position: HistoryIndexPosition; mode: Mode | null; status: Status; watermark: string | null;
  coverage: Readonly<{ indexed: number; fullyIndexed: number; clipped: number }>;
}>;
export type StartHistoryIndex = Readonly<{ expected: HistoryIndexPosition; snapshot: string } &
  ({ mode: 'backfill' | 'reconcile' } | { mode: 'refresh'; fromWatermark: string })>;
export type HistoryIndexPage = Readonly<{ expected: HistoryIndexPosition; records: readonly HistoryIndexRecord[] } &
  ({ complete: false; nextCursor: string } | { complete: true; watermark: string })>;
export type HistoryIndexRef = Readonly<{ number: number; revision: string }>;
export type HistoryIndexCandidate = HistoryIndexRef & Pick<HistoryRecord, 'kind' | 'state'> & Readonly<{
  score: number; clipped: readonly ('title' | 'body')[];
}>;
export type HistoryIndexSearch = Readonly<{
  progress: HistoryIndexProgress; candidates: readonly HistoryIndexCandidate[];
  /** Clipped mirror records eligible for this search, excluding the subject. */
  searchableClipped: number;
  truncated: boolean; queryClipped: boolean; queryTermsLimited: boolean;
}>;

type Fault = 'invalid-repository' | 'invalid-options' | 'invalid-start' | 'stale-position' | 'invalid-page' | 'payload-limit' |
  'snapshot-conflict' | 'invalid-query' | 'invalid-evidence-ref' | 'database-error';
export class HistoryIndexError extends Error {
  readonly code: Fault;
  constructor(code: Fault) {
    super(code);
    this.name = 'HistoryIndexError';
    this.code = code;
  }
}
const fail = (code: Fault): never => { throw new HistoryIndexError(code); };
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const opaque = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !/[\x00-\x1f\x7f]/u.test(v);
const digest = (v: unknown): v is string => typeof v === 'string' && v.length === 64 && /^[a-f0-9]{64}$/u.test(v);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function repository(v: unknown): Repository | undefined {
  if (!object(v) || typeof v.id !== 'string' || !/^[1-9][0-9]{0,19}$/u.test(v.id) ||
      typeof v.slug !== 'string' || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/iu.test(v.slug) ||
      ['.', '..'].includes(v.slug.split('/')[1]!)) return;
  return { id: v.id, slug: v.slug.toLowerCase() };
}
function sameRepository(value: unknown, scope: Repository): boolean {
  const actual = repository(value);
  return actual?.id === scope.id && actual.slug === scope.slug;
}
function scopeOf(value: unknown): Repository { return repository(value) ?? fail('invalid-repository'); }

function dbWork<T>(work: () => T): T {
  try { return work(); } catch (error) {
    if (error instanceof HistoryIndexError) throw error;
    return fail('database-error');
  }
}
function transaction<T>(db: DatabaseSync, write: boolean, work: () => T): T {
  return dbWork(() => {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* Preserve the original failure, sanitized by dbWork. */ }
      throw error;
    }
  });
}

// Tokenize only within the prefix. When clipped mid-run, drop that run rather than indexing a fabricated token.
function indexedPrefix(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max;
  if (!/\s/u.test(value[end]!)) while (end && !/\s/u.test(value[end - 1]!)) end--;
  return value.slice(0, end);
}
const stop = new Set(['about', 'after', 'before', 'could', 'error', 'from', 'have', 'issue', 'please', 'report', 'that', 'this', 'when', 'with', 'would']);
const words = /[\p{L}\p{N}\p{M}_]+/gu;
const errors = /\b(?:[A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)+(?:\[\d+\])?|[A-Z]{1,12}\d{2,})(?![\w-])/gu;
const symbols = /[$\p{L}_][$\p{L}\p{N}\p{M}_]*(?:\.[$\p{L}_][$\p{L}\p{N}\p{M}_]*)*/gu;
const fold = (value: string) => value.normalize('NFC').toLowerCase();

// Synonym groups are fixed, not repository data. The trusted caller must opt in to their use at query time.
type Synonym = 'timeout';
export type HistoryIndexOptions = Readonly<{ approvedSynonyms?: readonly Synonym[] }>;

function terms(text: string) {
  const tokens = [...text.matchAll(words)].map(m => fold(m[0]));
  const strong = new Set<string>();
  for (const m of text.matchAll(errors)) strong.add(`e:${fold(m[0])}`);
  for (const m of text.matchAll(symbols)) {
    const name = m[0];
    if (name.includes('.') || /[a-z][A-Z]/u.test(name)) strong.add(`s:${fold(name)}`);
  }
  if (tokens.some((word, i) => word === 'timeout' || (word === 'timed' && tokens[i + 1] === 'out'))) strong.add('syn:timeout');
  const plain = new Set(tokens.filter(token => token.length >= 4 && !stop.has(token)).map(token => `w:${token}`));
  return { strong, plain };
}
const encode = (term: string) => `t${hash(term)}`;
const indexedTerms = (value: string, max: number) => {
  const { strong, plain } = terms(indexedPrefix(value, max));
  return [...strong, ...plain].map(encode).join(' ');
};

function queryTerms(query: HistoryQuery, allowTimeoutSynonym: boolean) {
  const hintTerms = new Set<string>();
  if (query.hints !== undefined) {
    if (!Array.isArray(query.hints) || query.hints.length > 12) return fail('invalid-query');
    for (const hint of query.hints) {
      if (!object(hint) || (hint.kind !== 'error' && hint.kind !== 'symbol' && hint.kind !== 'symptom') ||
          typeof hint.text !== 'string' || !hint.text.trim() || hint.text.length > 200) return fail('invalid-query');
      const { strong, plain } = terms(hint.text);
      for (const term of [...strong, ...plain]) hintTerms.add(term);
    }
  }
  const title = terms(indexedPrefix(query.subject.title, historyIndexLimits.title));
  const body = terms(indexedPrefix(query.subject.body, historyIndexLimits.body));
  const distinct = new Set([...hintTerms, ...title.strong, ...body.strong, ...title.plain, ...body.plain]);
  if (!allowTimeoutSynonym) distinct.delete('syn:timeout');
  return { tokens: [...distinct].slice(0, historyIndexLimits.queryTerms).map(encode), limited: distinct.size > historyIndexLimits.queryTerms };
}

const schema = `
  CREATE TABLE IF NOT EXISTS ${prefix}_progress (
    repo_id TEXT PRIMARY KEY NOT NULL, slug TEXT UNIQUE NOT NULL, generation INTEGER NOT NULL,
    mode TEXT NOT NULL, snapshot TEXT NOT NULL, active INTEGER NOT NULL, page INTEGER NOT NULL,
    cursor TEXT, before_number INTEGER, watermark TEXT, indexed INTEGER NOT NULL, clipped INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ${prefix}_record (
    id INTEGER PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES ${prefix}_progress(repo_id), number INTEGER NOT NULL,
    kind TEXT NOT NULL, state TEXT NOT NULL, source_version INTEGER NOT NULL, revision TEXT NOT NULL,
    title BLOB NOT NULL, body BLOB NOT NULL, title_clipped INTEGER NOT NULL, body_clipped INTEGER NOT NULL,
    UNIQUE(repo_id, number)
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS ${prefix}_fts USING fts5(scope, title, body, tokenize='ascii');
`;

type State = {
  repo_id: string; slug: string; mode: Mode; snapshot: string; generation: number; page: number; active: 1 | 0;
  cursor: string | null; before_number: number | null; watermark: string | null; indexed: number; clipped: number;
};
function view(scope: Repository, state?: State): HistoryIndexProgress {
  const indexed = state?.indexed ?? 0, clipped = state?.clipped ?? 0;
  return { position: { version, repository: { ...scope }, generation: state?.generation ?? 0, page: state?.page ?? 0,
    snapshot: state?.snapshot ?? null, cursor: state?.cursor ?? null }, mode: state?.mode ?? null,
    status: !state ? 'unstarted' : state.active ? 'partial' : indexed ? 'ready' : 'ready-empty',
    watermark: state?.watermark ?? null, coverage: { indexed, clipped, fullyIndexed: indexed - clipped } };
}

function checkExpected(expected: unknown, scope: Repository, state?: State): void {
  const position = view(scope, state).position;
  if (!object(expected) || expected.version !== version || !sameRepository(expected.repository, scope) ||
      expected.generation !== position.generation || expected.page !== position.page ||
      expected.snapshot !== position.snapshot || expected.cursor !== position.cursor) fail('stale-position');
}

function pageRecords(records: readonly HistoryIndexRecord[], scope: Repository, before: number | null) {
  if (!Array.isArray(records) || records.length > historyIndexLimits.pageItems) return fail('invalid-page');
  const unique = new Map<number, { record: HistoryIndexRecord; revision: string }>();
  let bytes = 0, boundary = before;
  for (const record of records as readonly HistoryIndexRecord[]) {
    if (!record || !sameRepository(record.repository, scope) || !positive(record.number) || !positive(record.sourceVersion) ||
        (before !== null && record.number >= before) || (record.kind !== 'issue' && record.kind !== 'pull') ||
        (record.state !== 'open' && record.state !== 'closed' && !(record.kind === 'pull' && record.state === 'merged')) ||
        typeof record.title !== 'string' || typeof record.body !== 'string') return fail('invalid-page');
    bytes += 2 * (record.title.length + record.body.length); // Exact UTF-16LE BLOB payload. Metadata has separate caps.
    if (bytes > historyIndexLimits.payloadBytes) return fail('payload-limit');
    if (!record.title.trim()) return fail('invalid-page');
    const revision = hash(JSON.stringify([version, scope.id, record.number, record.sourceVersion,
      record.kind, record.state, record.title, record.body]));
    const previous = unique.get(record.number);
    if (previous && previous.revision !== revision) return fail('snapshot-conflict');
    if (!previous) unique.set(record.number, { record, revision });
    boundary = Math.min(boundary ?? record.number, record.number);
  }
  return { unique, boundary };
}

type Stored = { id: number; kind: HistoryRecord['kind']; source_version: number; revision: string; title_clipped: number; body_clipped: number };
type Hit = Stored & { number: number; state: HistoryRecord['state']; score: number };

/** Owns the mirror tables only. The caller supplies an authorized DB connection outside any existing transaction. */
export function createHistoryIndex(db: DatabaseSync, authorizedRepository: Repository, options: HistoryIndexOptions = {}) {
  const scope = scopeOf(authorizedRepository);
  const synonyms = options.approvedSynonyms ?? [];
  if (!Array.isArray(synonyms) || synonyms.length > 1 || [...synonyms].some(group => group !== 'timeout')) return fail('invalid-options');
  const allowTimeoutSynonym = synonyms.includes('timeout');
  const scopeTerm = `r${scope.id}`;
  transaction(db, true, () => db.exec(schema));
  return dbWork(() => {
    const read = db.prepare(`SELECT * FROM ${prefix}_progress WHERE repo_id=? OR slug=?`);
    const save = db.prepare(`INSERT INTO ${prefix}_progress VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(repo_id) DO UPDATE SET generation=excluded.generation, mode=excluded.mode, snapshot=excluded.snapshot,
        active=excluded.active, page=excluded.page, cursor=excluded.cursor, before_number=excluded.before_number,
        watermark=excluded.watermark, indexed=excluded.indexed, clipped=excluded.clipped`);
    const getRecord = db.prepare(`SELECT id,kind,source_version,revision,title_clipped,body_clipped
      FROM ${prefix}_record WHERE repo_id=? AND number=?`);
    const writeRecord = db.prepare(`INSERT INTO ${prefix}_record
      (repo_id,number,kind,state,source_version,revision,title,body,title_clipped,body_clipped) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(repo_id,number) DO UPDATE SET state=excluded.state, source_version=excluded.source_version,
        revision=excluded.revision, title=excluded.title, body=excluded.body,
        title_clipped=excluded.title_clipped, body_clipped=excluded.body_clipped RETURNING id`);
    const removeTerms = db.prepare(`DELETE FROM ${prefix}_fts WHERE rowid=?`);
    const writeTerms = db.prepare(`INSERT INTO ${prefix}_fts(rowid,scope,title,body) VALUES (?,?,?,?)`);
    // FTS5 selects matches. A local, distinct-term score (title 4, body 1) avoids cross-repository corpus statistics.
    const searchRows = db.prepare(`SELECT r.number,r.kind,r.state,r.revision,r.title_clipped,r.body_clipped,
      (SELECT SUM(4 * (instr(' ' || f.title || ' ', ' ' || value || ' ') > 0) +
                     (instr(' ' || f.body || ' ', ' ' || value || ' ') > 0)) FROM json_each(?)) AS score
      FROM ${prefix}_fts AS f JOIN ${prefix}_record AS r ON r.id=f.rowid
      WHERE ${prefix}_fts MATCH ? AND r.repo_id=? AND r.number<>? ORDER BY score DESC,r.number ASC LIMIT ?`);

    const load = () => {
      const state = read.get(scope.id, scope.slug) as State | undefined;
      if (state && (state.repo_id !== scope.id || state.slug !== scope.slug)) return fail('invalid-repository');
      return state;
    };
    const persist = (s: State) => save.run(s.repo_id, s.slug, s.generation, s.mode, s.snapshot, s.active, s.page,
      s.cursor, s.before_number, s.watermark, s.indexed, s.clipped);
    return {
      progress: () => dbWork(() => view(scope, load())),
      start(input: StartHistoryIndex): HistoryIndexProgress {
        return transaction(db, true, () => {
          const current = load();
          checkExpected(input.expected, scope, current);
          if (!opaque(input.snapshot) || current?.snapshot === input.snapshot) return fail('invalid-start');
          if (!current ? input.mode !== 'backfill' : input.mode === 'refresh' ?
            current.active !== 0 || current.watermark !== input.fromWatermark : input.mode !== 'reconcile') return fail('invalid-start');
          const generation = (current?.generation ?? 0) + 1;
          if (!positive(generation)) return fail('invalid-start');
          const next: State = { repo_id: scope.id, slug: scope.slug, generation, mode: input.mode, snapshot: input.snapshot,
            active: 1, page: 0, cursor: null, before_number: null, watermark: current?.watermark ?? null,
            indexed: current?.indexed ?? 0, clipped: current?.clipped ?? 0 };
          persist(next);
          return view(scope, next);
        });
      },
      applyPage(input: HistoryIndexPage): HistoryIndexProgress {
        return transaction(db, true, () => {
          const current = load();
          checkExpected(input.expected, scope, current);
          if (!current?.active) return fail('stale-position');
          if (input.complete === true ? !opaque(input.watermark) : input.complete !== false ||
            !opaque(input.nextCursor) || input.nextCursor === current.cursor || !input.records?.length) return fail('invalid-page');
          const { unique, boundary } = pageRecords(input.records, scope, current.before_number);
          let { indexed, clipped } = current;
          for (const { record, revision } of unique.values()) {
            const prior = getRecord.get(scope.id, record.number) as Stored | undefined;
            if (prior) {
              if (prior.kind !== record.kind) return fail('snapshot-conflict');
              if (prior.source_version > record.sourceVersion || prior.revision === revision) continue;
              if (prior.source_version === record.sourceVersion) return fail('snapshot-conflict');
            }
            const titleClipped = Number(record.title.length > historyIndexLimits.title), bodyClipped = Number(record.body.length > historyIndexLimits.body);
            const row = writeRecord.get(scope.id, record.number, record.kind, record.state, record.sourceVersion, revision,
              Buffer.from(record.title, 'utf16le'), Buffer.from(record.body, 'utf16le'), titleClipped, bodyClipped)!;
            if (prior) {
              removeTerms.run(prior.id);
              clipped -= Number(!!(prior.title_clipped || prior.body_clipped));
            } else indexed++;
            clipped += Number(!!(titleClipped || bodyClipped));
            writeTerms.run(row.id!, scopeTerm, indexedTerms(record.title, historyIndexLimits.title), indexedTerms(record.body, historyIndexLimits.body));
          }
          const page = current.page + 1;
          if (!positive(page) || !Number.isSafeInteger(indexed)) return fail('invalid-page');
          const next: State = { ...current, page, before_number: boundary, indexed, clipped,
            active: input.complete ? 0 : 1, cursor: input.complete ? null : input.nextCursor,
            watermark: input.complete ? input.watermark : current.watermark };
          persist(next);
          return view(scope, next);
        });
      },
      search(query: HistoryQuery): HistoryIndexSearch {
        if (!query || !sameRepository(query.repository, scope) || !query.subject || !positive(query.subject.number) ||
            !digest(query.subject.revision) || typeof query.subject.title !== 'string' || typeof query.subject.body !== 'string' ||
            2 * (query.subject.title.length + query.subject.body.length) > historyIndexLimits.payloadBytes ||
            !query.subject.title.trim()) return fail('invalid-query');
        const { tokens, limited } = queryTerms(query, allowTimeoutSynonym);
        const queryClipped = query.subject.title.length > historyIndexLimits.title || query.subject.body.length > historyIndexLimits.body;
        return transaction(db, false, () => {
          const progress = view(scope, load());
          // All MATCH atoms are internally encoded literals; neither user FTS operators nor raw text reach MATCH.
          const hits = tokens.length ? searchRows.all(JSON.stringify(tokens),
            `scope : "${scopeTerm}" AND {title body} : (${tokens.map(token => `"${token}"`).join(' OR ')})`,
            scope.id, query.subject.number, historyIndexLimits.results + 1) as unknown as Hit[] : [];
          const candidates = hits.slice(0, historyIndexLimits.results).map((hit): HistoryIndexCandidate => {
            const clipped: ('title' | 'body')[] = [];
            if (hit.title_clipped) clipped.push('title');
            if (hit.body_clipped) clipped.push('body');
            return { number: hit.number, kind: hit.kind, state: hit.state, revision: hit.revision, score: hit.score, clipped };
          });
          const subject = progress.coverage.clipped ? getRecord.get(scope.id, query.subject.number) as Stored | undefined : undefined;
          const searchableClipped = progress.coverage.clipped - Number(!!(subject?.title_clipped || subject?.body_clipped));
          return { progress, candidates, searchableClipped, truncated: hits.length > candidates.length, queryClipped, queryTermsLimited: limited };
        });
      },
    };
  });
}

/** Separate trusted capability. Only resolves the exact current revision; a superseded or foreign reference returns null. */
export function createHistoryEvidenceReader(db: DatabaseSync, authorizedRepository: Repository) {
  const scope = scopeOf(authorizedRepository);
  const read = dbWork(() => db.prepare(`SELECT r.title,r.body,r.kind,r.state FROM ${prefix}_record AS r
    JOIN ${prefix}_progress AS p ON p.repo_id=r.repo_id WHERE r.repo_id=? AND p.slug=? AND r.number=? AND r.revision=?`));
  return (ref: HistoryIndexRef): HistoryRecord | null => {
    if (!ref || !positive(ref.number) || !digest(ref.revision)) return fail('invalid-evidence-ref');
    return dbWork(() => {
      const row = read.get(scope.id, scope.slug, ref.number, ref.revision) as
        (Pick<HistoryRecord, 'kind' | 'state'> & { title: Uint8Array; body: Uint8Array }) | undefined;
      if (!row) return null;
      const fields = { repository: { ...scope }, number: ref.number, title: Buffer.from(row.title).toString('utf16le'),
        body: Buffer.from(row.body).toString('utf16le') };
      return row.kind === 'pull' ? { ...fields, kind: 'pull', state: row.state }
        : { ...fields, kind: 'issue', state: row.state === 'merged' ? fail('database-error') : row.state };
    });
  };
}