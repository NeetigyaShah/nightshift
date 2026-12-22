import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { id, record, utc, type TriageConfig } from './issue-triage-config.ts';
import { createIssueGitHub } from './issue-triage-github.ts';
import { TriageFault } from './issue-triage-http.ts';
import { historyIndexLimits, type HistoryIndexPage, type HistoryIndexPosition, type HistoryIndexProgress,
  type HistoryIndexRecord } from './issue-history-index.ts';

const table = 'issue_history_source_v1';
const apiOrigin = 'https://api.github.com';
const version = 1;
const pageSize = 8;
const overlap = 10 * 60_000;
const settling = 30_000;
type Repository = HistoryIndexPosition['repository'];
type Mode = Exclude<HistoryIndexProgress['mode'], null>;
type Phase = 'issues-scan' | 'pulls-scan' | 'issues-verify' | 'pulls-verify' | 'delivery' | 'shifted';
type List = 'issues' | 'pulls';
type Sort = 'created' | 'updated';
type Fault = 'invalid-source' | 'stale-generation' | 'invalid-page' | 'unstable-pages' | 'remote-refused' | 'remote-backoff' | 'storage-error';
export class HistorySourceError extends Error {
  readonly code: Fault;
  readonly retryAfterMs?: number;
  constructor(code: Fault, retryAfterMs?: number) {
    super(code);
    this.name = 'HistorySourceError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}
const fail = (code: Fault): never => { throw new HistorySourceError(code); };
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const opaque = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !/[\x00-\x1f\x7f]/u.test(v);
function sameRepo(value: unknown, scope: Repository) {
  const repo = record(value);
  return repo?.id === scope.id && typeof repo.slug === 'string' && repo.slug.toLowerCase() === scope.slug;
}
function time(value: unknown): number {
  const ms = Date.parse(utc(value) ?? '');
  if (!positive(ms)) return fail('invalid-page');
  return ms;
}
function urlIs(value: unknown, expected: string) {
  return typeof value === 'string' && value.toLowerCase() === expected;
}

function normalizePage(raw: unknown, scope: Repository, list: List, sort: Sort) {
  if (!Array.isArray(raw) || raw.length > pageSize) return fail('invalid-page');
  const repoUrl = `${apiOrigin}/repos/${scope.slug}`;
  return raw.map((input: unknown) => {
    const row = record(input);
    if (!row || !id(row.id) || !positive(row.number) || (row.state !== 'open' && row.state !== 'closed') ||
        typeof row.title !== 'string' || !row.title.trim() || (row.body !== null && typeof row.body !== 'string')) return fail('invalid-page');
    const number = row.number, updated = time(row.updated_at), created = time(row.created_at);
    if (updated < created || 2 * (row.title.length + (row.body?.length ?? 0)) > historyIndexLimits.payloadBytes) return fail('invalid-page');
    const base = { repository: scope, number, title: row.title, body: row.body ?? '', sourceVersion: updated };
    let history: HistoryIndexRecord | undefined;
    let merged: number | null = null;
    if (list === 'issues') {
      if (!urlIs(row.repository_url, repoUrl) || !urlIs(row.url, `${repoUrl}/issues/${number}`)) return fail('invalid-page');
      if (Object.hasOwn(row, 'pull_request')) {
        if (!urlIs(record(row.pull_request)?.url, `${repoUrl}/pulls/${number}`)) return fail('invalid-page');
      } else history = { ...base, kind: 'issue', state: row.state };
    } else {
      const repo = record(record(row.base)?.repo);
      if (id(repo?.id) !== scope.id || !urlIs(repo?.full_name, scope.slug) || !urlIs(row.url, `${repoUrl}/pulls/${number}`)) return fail('invalid-page');
      merged = row.merged_at === null ? null : time(row.merged_at);
      if (merged !== null && (row.state !== 'closed' || merged < created || merged > updated)) return fail('invalid-page');
      history = { ...base, kind: 'pull', state: merged === null ? row.state : 'merged' };
    }
    return { number, updated, order: sort === 'created' ? created : updated, history,
      proof: digest([id(row.id), number, created, updated, row.state, row.title, row.body, merged, history?.kind ?? 'pull-marker']) };
  });
}

export type HistorySourcePosition = Readonly<{
  version: typeof version; repository: Repository; generation: number; snapshot: string; phase: Phase; page: number;
}>;
export type HistorySourceProgress = Readonly<{ position: HistorySourcePosition; staged: number }>;
export type HistorySourceOptions = Readonly<{
  db: DatabaseSync; slug: string; settings: TriageConfig; credential: string | undefined; fetcher?: typeof fetch; now?: () => number;
}>;
type State = { repo_id: string; slug: string; generation: number; snapshot: string; mode: Mode;
  phase: Phase; page: number; ceiling: number; lower_bound: number | null; prior_watermark: string | null; staged: number; markers: number };
type Receipt = { digest: string; last_order: number | null; terminal: number };

function view(scope: Repository, state: State): HistorySourceProgress {
  return { position: { version, repository: { ...scope }, generation: state.generation, snapshot: state.snapshot,
    phase: state.phase, page: state.page }, staged: state.staged };
}
function checkPosition(scope: Repository, state: State | undefined, expected: HistorySourcePosition) {
  if (!state || !expected || expected.version !== version || !sameRepo(expected.repository, scope) ||
      expected.generation !== state.generation || expected.snapshot !== state.snapshot ||
      expected.phase !== state.phase || expected.page !== state.page) return fail('stale-generation');
  return state;
}
function checkIndex(scope: Repository, progress: HistoryIndexProgress) {
  const p = progress?.position;
  if (!p || p.version !== 1 || !sameRepo(p.repository, scope) || !positive(p.generation) || !opaque(p.snapshot) ||
      !Number.isSafeInteger(p.page) || p.page < 0 || progress.status !== 'partial' ||
      (progress.mode !== 'backfill' && progress.mode !== 'refresh' && progress.mode !== 'reconcile')) return fail('stale-generation');
  return { ...p, snapshot: p.snapshot, mode: progress.mode };
}
const watermark = (scope: Repository, ms: number) => `hs1.${ms}.${digest([scope.id, scope.slug, ms])}`;
function watermarkTime(scope: Repository, value: string | null) {
  const match = /^hs1\.([1-9]\d{0,15})\.[a-f0-9]{64}$/u.exec(value ?? '');
  const ms = Number(match?.[1]);
  if (!positive(ms) || value !== watermark(scope, ms)) return fail('invalid-source');
  return ms;
}
const deliveryCursor = (s: State, page: number, n: number) => `hs1.${n}.${digest([s.repo_id, s.slug, s.generation, s.snapshot, page, n])}`;

function storage<T>(work: () => T): T {
  try { return work(); }
  catch (error) { if (error instanceof HistorySourceError) throw error; return fail('storage-error'); }
}
function transaction<T>(db: DatabaseSync, write: boolean, work: () => T): T {
  return storage(() => {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch { /* keep the original sanitized failure */ } throw error; }
  });
}

const schema = `
  CREATE TABLE IF NOT EXISTS ${table}_state (
    repo_id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL UNIQUE, generation INTEGER NOT NULL, snapshot TEXT NOT NULL,
    mode TEXT NOT NULL, phase TEXT NOT NULL, page INTEGER NOT NULL, ceiling INTEGER NOT NULL, lower_bound INTEGER,
    prior_watermark TEXT, staged INTEGER NOT NULL, markers INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ${table}_receipts (
    repo_id TEXT NOT NULL, generation INTEGER NOT NULL, list TEXT NOT NULL, page INTEGER NOT NULL,
    digest TEXT NOT NULL, last_order INTEGER, terminal INTEGER NOT NULL, PRIMARY KEY(repo_id,generation,list,page)
  );
  CREATE TABLE IF NOT EXISTS ${table}_seen (
    repo_id TEXT NOT NULL, generation INTEGER NOT NULL, list TEXT NOT NULL, number INTEGER NOT NULL, marker INTEGER NOT NULL,
    PRIMARY KEY(repo_id,generation,list,number)
  );
  CREATE TABLE IF NOT EXISTS ${table}_rows (
    repo_id TEXT NOT NULL, generation INTEGER NOT NULL, number INTEGER NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
    source_version INTEGER NOT NULL, title BLOB NOT NULL, body BLOB NOT NULL, PRIMARY KEY(repo_id,generation,number)
  );`;
const nextPhase = { 'issues-scan': 'pulls-scan', 'pulls-scan': 'issues-verify', 'issues-verify': 'pulls-verify',
  'pulls-verify': 'delivery' } as const;

/** Repo-bound source. Only the authorized Store connection and injected App transport are used; no index mutation here. */
export function createHistorySource({ db, slug, settings, credential, fetcher, now = Date.now }: HistorySourceOptions) {
  if (!id(settings?.repositoryId) || typeof slug !== 'string' || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/iu.test(slug) ||
      ['.', '..'].includes(slug.split('/')[1]!)) return fail('invalid-source');
  const scope = { id: settings.repositoryId, slug: slug.toLowerCase() };
  const github = (() => {
    try { return createIssueGitHub(slug, { ...settings, app: { ...settings.app }, effects: { labels: false, reply: false } }, credential, fetcher); }
    catch { return fail('invalid-source'); }
  })();
  transaction(db, true, () => db.exec(schema));
  return storage(() => {
    const getState = db.prepare(`SELECT * FROM ${table}_state WHERE repo_id=? OR slug=?`);
    const save = db.prepare(`INSERT INTO ${table}_state VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(repo_id) DO UPDATE SET
      generation=excluded.generation,snapshot=excluded.snapshot,mode=excluded.mode,phase=excluded.phase,page=excluded.page,
      ceiling=excluded.ceiling,lower_bound=excluded.lower_bound,prior_watermark=excluded.prior_watermark,staged=excluded.staged,markers=excluded.markers`);
    const receipt = db.prepare(`SELECT digest,last_order,terminal FROM ${table}_receipts WHERE repo_id=? AND generation=? AND list=? AND page=?`);
    const writeReceipt = db.prepare(`INSERT INTO ${table}_receipts VALUES (?,?,?,?,?,?,?)`);
    const seen = db.prepare(`SELECT marker FROM ${table}_seen WHERE repo_id=? AND generation=? AND list=? AND number=?`);
    const writeSeen = db.prepare(`INSERT INTO ${table}_seen VALUES (?,?,?,?,?)`);
    const hasRow = db.prepare(`SELECT 1 FROM ${table}_rows WHERE repo_id=? AND generation=? AND number=?`);
    const writeRow = db.prepare(`INSERT INTO ${table}_rows VALUES (?,?,?,?,?,?,?,?)`);
    const deliveryNumbers = db.prepare(`SELECT number,length(title)+length(body) AS bytes FROM ${table}_rows
      WHERE repo_id=? AND generation=? AND number <= ? ORDER BY number DESC LIMIT ?`);
    const deliveryRow = db.prepare(`SELECT kind,state,source_version,title,body FROM ${table}_rows WHERE repo_id=? AND generation=? AND number=?`);
    const cleanup = ['receipts', 'seen', 'rows'].map(name => db.prepare(`DELETE FROM ${table}_${name} WHERE rowid IN
      (SELECT rowid FROM ${table}_${name} WHERE repo_id=? AND generation<? ORDER BY generation LIMIT ?)`));

    function load() {
      const state = getState.get(scope.id, scope.slug) as State | undefined;
      if (state && (state.repo_id !== scope.id || state.slug !== scope.slug)) return fail('invalid-source');
      return state;
    }
    const saveState = (s: State) => save.run(s.repo_id, s.slug, s.generation, s.snapshot, s.mode, s.phase, s.page,
      s.ceiling, s.lower_bound, s.prior_watermark, s.staged, s.markers);
    const getReceipt = (s: State, list: List, page: number) => receipt.get(scope.id, s.generation, list, page) as Receipt | undefined;
    async function readPage(list: List, sort: Sort, page: number) {
      try { return normalizePage(await github.historyPage(list, sort, page, pageSize), scope, list, sort); }
      catch (error) {
        if (error instanceof HistorySourceError) throw error;
        if (error instanceof TriageFault && error.delayMs !== undefined) {
          throw new HistorySourceError('remote-backoff', Math.min(error.delayMs, 24 * 60 * 60_000));
        }
        return fail('remote-refused');
      }
    }

    return {
      progress(): HistorySourceProgress | undefined {
        return storage(() => { const state = load(); return state && view(scope, state); });
      },
      begin(index: HistoryIndexProgress): HistorySourceProgress {
        const p = checkIndex(scope, index);
        return transaction(db, true, () => {
          const current = load();
          if (p.page !== 0 || p.cursor !== null || (current && p.generation < current.generation)) return fail('stale-generation');
          if (current?.generation === p.generation) {
            if (current.snapshot !== p.snapshot || current.mode !== p.mode || current.prior_watermark !== index.watermark) return fail('stale-generation');
            return view(scope, current);
          }
          if (current && (current.snapshot === p.snapshot || (current.phase === 'shifted' && p.mode !== 'reconcile'))) return fail('stale-generation');
          const ceiling = Math.floor(now()) - settling;
          const previous = p.mode === 'refresh' ? watermarkTime(scope, index.watermark) : null;
          if (!positive(ceiling) || (previous !== null && ceiling < previous)) return fail('invalid-source');
          const state: State = { repo_id: scope.id, slug: scope.slug, generation: p.generation, snapshot: p.snapshot,
            mode: p.mode, phase: 'issues-scan', page: 1, ceiling, lower_bound: previous === null ? null : Math.max(1, previous - overlap),
            prior_watermark: index.watermark, staged: 0, markers: 0 };
          saveState(state);
          return view(scope, state);
        });
      },
      /** At most two bounded pages checked per call. Nothing is handed to the index until verification finishes. */
      async advance(expected: HistorySourcePosition): Promise<HistorySourceProgress> {
        const initial = storage(() => checkPosition(scope, load(), expected));
        if (initial.phase === 'delivery') return view(scope, initial);
        if (initial.phase === 'shifted') return fail('unstable-pages');
        const phase = initial.phase;
        const list: List = phase.startsWith('issues') ? 'issues' : 'pulls';
        const sort: Sort = initial.mode === 'refresh' ? 'updated' : 'created';
        const scan = phase.endsWith('-scan');
        const page = await readPage(list, sort, initial.page);
        const digestOf = (rows: typeof page) => digest(rows.map(row => row.proof));
        const pageDigest = digestOf(page);
        // Recheck the adjoining boundary after reading this page; a repeat/shift is never silently counted.
        const previousDigest = initial.page > 1 ? digestOf(await readPage(list, sort, initial.page - 1)) : undefined;
        const result = transaction(db, true, () => {
          const current = checkPosition(scope, load(), view(scope, initial).position);
          const previous = current.page > 1 ? getReceipt(current, list, current.page - 1) : undefined;
          const ordered = (a: number, b: number) => sort === 'created' ? a <= b : a >= b;
          const shift = () => { saveState({ ...current, phase: 'shifted' }); return null; };
          if (current.page > 1 && (!previous || previous.terminal || previous.digest !== previousDigest)) return shift();
          let staged = current.staged, markers = current.markers;
          let terminal: boolean;
          if (scan) {
            const inPage = new Set<number>();
            const selected: HistoryIndexRecord[] = [];
            let last = previous?.last_order ?? null;
            for (const entry of page) {
              if (inPage.has(entry.number) || seen.get(scope.id, current.generation, list, entry.number) ||
                  (last !== null && !ordered(last, entry.order))) return shift();
              inPage.add(entry.number);
              last = entry.order;
              if (current.lower_bound === null) {
                if (!entry.history) markers++;
                else if (list === 'pulls') {
                  if (seen.get(scope.id, current.generation, 'issues', entry.number)?.marker !== 1) return shift();
                  markers--;
                }
              }
              if (entry.history && (current.lower_bound === null || (entry.updated >= current.lower_bound && entry.updated <= current.ceiling))) {
                if (hasRow.get(scope.id, current.generation, entry.number)) return shift();
                selected.push(entry.history);
              }
            }
            // Require the empty tail rather than inferring exhaustion from a short nonempty page.
            terminal = page.length === 0 || (current.lower_bound !== null && last !== null && last < current.lower_bound);
            if (terminal && list === 'pulls' && current.lower_bound === null && markers !== 0) return shift();
            for (const entry of page) writeSeen.run(scope.id, current.generation, list, entry.number, Number(!entry.history));
            for (const row of selected) writeRow.run(scope.id, current.generation, row.number, row.kind, row.state,
              row.sourceVersion, Buffer.from(row.title, 'utf16le'), Buffer.from(row.body, 'utf16le'));
            staged += selected.length;
            writeReceipt.run(scope.id, current.generation, list, current.page, pageDigest, last, Number(terminal));
          } else {
            const saved = getReceipt(current, list, current.page);
            if (!saved || saved.digest !== pageDigest) return shift();
            terminal = saved.terminal === 1;
          }
          if (!positive(current.page + 1) || !Number.isSafeInteger(staged) || !Number.isSafeInteger(markers)) return fail('storage-error');
          const next: State = { ...current, phase: terminal ? nextPhase[phase] : phase,
            page: terminal ? 1 : current.page + 1, staged, markers };
          saveState(next);
          return view(scope, next);
        });
        return result ?? fail('unstable-pages');
      },
      /** A pure read of staged rows. The caller advances delivery only by committing the returned page to the index. */
      indexPage(index: HistoryIndexProgress): HistoryIndexPage {
        const p = checkIndex(scope, index);
        return transaction(db, false, () => {
          const state = load();
          if (!state || state.phase !== 'delivery' || p.generation !== state.generation || p.snapshot !== state.snapshot ||
              p.mode !== state.mode || index.watermark !== state.prior_watermark) return fail('stale-generation');
          let before: number | null = null;
          if (p.page === 0) {
            if (p.cursor !== null) return fail('stale-generation');
          } else {
            const n = Number(/^hs1\.([1-9]\d{0,15})\.[a-f0-9]{64}$/u.exec(p.cursor ?? '')?.[1]);
            if (!positive(n) || p.cursor !== deliveryCursor(state, p.page, n) || !hasRow.get(scope.id, state.generation, n)) return fail('stale-generation');
            before = n;
          }
          const available = deliveryNumbers.all(scope.id, state.generation, before === null ? Number.MAX_SAFE_INTEGER : before - 1,
            historyIndexLimits.pageItems + 1) as
            { number: number; bytes: number }[];
          const records: HistoryIndexRecord[] = [];
          let bytes = 0;
          for (const item of available) {
            if (records.length === historyIndexLimits.pageItems || bytes + item.bytes > historyIndexLimits.payloadBytes) break;
            const row = deliveryRow.get(scope.id, state.generation, item.number) as
              { kind: 'issue' | 'pull'; state: 'open' | 'closed' | 'merged'; source_version: number; title: Uint8Array; body: Uint8Array } | undefined;
            if (!row) return fail('storage-error');
            const base = { repository: { ...scope }, number: item.number, title: Buffer.from(row.title).toString('utf16le'),
              body: Buffer.from(row.body).toString('utf16le'), sourceVersion: row.source_version };
            records.push(row.kind === 'pull' ? { ...base, kind: 'pull', state: row.state }
              : { ...base, kind: 'issue', state: row.state === 'merged' ? fail('storage-error') : row.state });
            bytes += item.bytes;
          }
          if (available.length === records.length) return { expected: index.position, records, complete: true, watermark: watermark(scope, state.ceiling) };
          if (!records.length || !positive(p.page + 1)) return fail('storage-error');
          return { expected: index.position, records, complete: false, nextCursor: deliveryCursor(state, p.page + 1, records.at(-1)!.number) };
        });
      },
      /** Optional bounded retention cleanup after starting a newer generation. Current staging is never removed. */
      prune(): number {
        return transaction(db, true, () => {
          const state = load();
          return state ? cleanup.reduce((count, stmt) => count + Number(stmt.run(scope.id, state.generation, pageSize).changes), 0) : 0;
        });
      },
    };
  });
}