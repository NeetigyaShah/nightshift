import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { Store } from './store.ts';
import { hashTriage, type TriageHistoryConfig } from './issue-triage-config.ts';
import type { IssueView } from './issue-triage-intake.ts';
import type { DetectiveOutcome, IssueTriagePacket, TriageDecision } from './issue-triage.ts';
import { TriageFault } from './issue-triage-http.ts';
import type { Finding } from './issue-history-review.ts';

export type EffectRecord = { case_id: string; effect: string; payload: string; status: 'intent' | 'confirmed' | 'held' | 'rejected';
  reason: string; receipt: string | null; attempted: number; updated: number };
export type EffectView = { effect: string; status: 'not-attempted' | 'confirmed' | 'held' | 'stale'; reason: string };
export type Case = {
  id: string; scope: string; number: number; url: string; revision: string; packet: string | null;
  state: 'pending' | 'waiting' | 'done'; due: number; generation: number; retries: number; recoveries: number;
  created: number; updated: number; reason: string; detective: string | null; reviewed: string | null;
  checkpoint: string | null; delivery: string | null;
};
type Source = { watermark: string; due: number; failures: number; reason: string; updated: number };
export type Admission = { issue: IssueView; packet: IssueTriagePacket | null };
export type HistoryState = {
  status: 'not-ready' | 'partial' | 'complete'; reason: string; due: number; failures: number; reconciles: number;
  completed: number; pages: number; staged: number; indexed: number; clipped: number;
};
export type CaseHistory = {
  outcome: 'candidates' | 'no-matches' | 'inconclusive' | 'unavailable';
  candidates: readonly { number: number; kind: 'issue' | 'pull'; state: 'open' | 'closed' | 'merged'; revision: string;
    clipped: readonly ('title' | 'body')[] }[];
  truncated: boolean; queryClipped: boolean; queryTermsLimited: boolean;
  review?: { mode: 'report' | 'publish'; finding: Finding; authoritativeUrl?: string; evidenceReasons: string[];
    discussions?: Record<string, string>; policyDigest?: string; retryAt?: number;
    effects?: (EffectView & { receipt?: string })[] };
};
export const historyBinding = ({ review: _review, ...source }: TriageHistoryConfig) => hashTriage(['issue-history-runtime-v1', source]);
const json = <T>(stored: string | null): T | undefined => stored === null ? undefined : JSON.parse(stored) as T;
const time = (n: number) => new Date(n).toISOString();

function privateState(directory: string, fixtureState: boolean): void {
  if (fixtureState) return;
  const uid = process.getuid?.();
  if (uid === undefined) throw new TriageFault('protected-posix-state-required');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const root = lstatSync(directory);
  if (!root.isDirectory() || root.uid !== uid || (root.mode & 0o077)) throw new TriageFault('protected-posix-state-required');
  for (const name of ['cases.sqlite', 'queue.sqlite'].flatMap(base => [base, `${base}-wal`, `${base}-shm`, `${base}-journal`])) {
    const entry = lstatSync(join(directory, name), { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.uid !== uid || entry.nlink !== 1 || (entry.mode & 0o022))) throw new TriageFault('protected-posix-state-required');
  }
  const runs = lstatSync(join(directory, 'runs'), { throwIfNoEntry: false });
  if (runs && (!runs.isDirectory() || runs.uid !== uid || (runs.mode & 0o077))) throw new TriageFault('protected-posix-state-required');
}

export class TriageJournal {
  readonly store: Store;
  readonly scope: string;
  constructor(directory: string, scope: string, fixtureState = false) {
    privateState(directory, fixtureState);
    this.scope = scope;
    this.store = new Store(directory);
    this.store.db.exec(`CREATE TABLE IF NOT EXISTS issue_triage_v1_case (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, number INTEGER NOT NULL, url TEXT NOT NULL, revision TEXT NOT NULL, packet TEXT,
      state TEXT NOT NULL, due INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0,
      recoveries INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL, reason TEXT NOT NULL,
      detective TEXT, reviewed TEXT, checkpoint TEXT, delivery TEXT);
      CREATE INDEX IF NOT EXISTS issue_triage_v1_ready ON issue_triage_v1_case(scope,state,due);
      CREATE TABLE IF NOT EXISTS issue_triage_v1_source (scope TEXT PRIMARY KEY, watermark TEXT NOT NULL, due INTEGER NOT NULL,
      failures INTEGER NOT NULL, reason TEXT NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS issue_triage_v1_effect (repository TEXT NOT NULL, number INTEGER NOT NULL, effect TEXT NOT NULL,
      case_id TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, receipt TEXT,
      attempted INTEGER NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(repository,number,effect));
      CREATE INDEX IF NOT EXISTS issue_triage_v1_case_effect ON issue_triage_v1_effect(case_id);
      CREATE TABLE IF NOT EXISTS issue_history_runtime_v1_state (repo_id TEXT PRIMARY KEY, binding TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS issue_history_runtime_v1_case (case_id TEXT PRIMARY KEY, binding TEXT NOT NULL, generation INTEGER NOT NULL,
        revision TEXT NOT NULL, result TEXT NOT NULL);`);
  }
  get db() { return this.store.db; }
  close() { this.store.close(); }
  source(): Source | undefined {
    return this.db.prepare('SELECT watermark,due,failures,reason,updated FROM issue_triage_v1_source WHERE scope=?').get(this.scope) as Source | undefined;
  }
  sourceStatus(watermark: string, due: number, failures: number, reason: string, now: number): void {
    this.db.prepare(`INSERT INTO issue_triage_v1_source VALUES(?,?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET
      watermark=excluded.watermark,due=excluded.due,failures=excluded.failures,reason=excluded.reason,updated=excluded.updated`)
      .run(this.scope, watermark, due, failures, reason, now);
  }
  admit(entry: Admission, now: number): void {
    const { issue, packet } = entry;
    if (issue.bot) return;
    const key = hashTriage([this.scope, issue.number, issue.revision]);
    const reason = issue.state === 'closed' ? 'issue-closed' : issue.locked ? 'issue-locked' : packet ? 'admitted' : 'unsafe-or-oversize-input';
    this.db.prepare(`INSERT OR IGNORE INTO issue_triage_v1_case(id,scope,number,url,revision,packet,state,due,created,updated,reason)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(key, this.scope, issue.number, issue.url, issue.revision, packet ? JSON.stringify(packet) : null,
      packet ? 'pending' : 'done', now, now, now, reason);
  }
  admitPoll(entries: Admission[], watermark: string, now: number, assertOwned: () => void, saveProgress?: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      assertOwned();
      for (const entry of entries) this.admit(entry, now);
      this.sourceStatus(watermark, now, 0, 'polled', now);
      saveProgress?.();
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  pending(now: number): Pick<Case, 'id' | 'generation'>[] {
    return this.db.prepare(`SELECT id,generation FROM issue_triage_v1_case WHERE scope=? AND state!='done' AND due<=? ORDER BY due,created,id LIMIT 500`)
      .all(this.scope, now) as Pick<Case, 'id' | 'generation'>[];
  }
  case(key: string): Case | undefined {
    return this.db.prepare('SELECT * FROM issue_triage_v1_case WHERE scope=? AND id=?').get(this.scope, key) as Case | undefined;
  }
  packet(row: Case) { return json<IssueTriagePacket>(row.packet); }
  detective(row: Case) { return json<DetectiveOutcome>(row.detective); }
  reviewed(row: Case) { return json<TriageDecision>(row.reviewed); }
  checkpoint(row: Case) { return json<AgentWorkflowCheckpoint>(row.checkpoint); }
  save(row: Case, field: 'detective' | 'reviewed' | 'checkpoint' | 'delivery', value: unknown): void {
    if (!this.db.prepare(`UPDATE issue_triage_v1_case SET ${field}=? WHERE id=? AND generation=? AND state!='done'`)
      .run(JSON.stringify(value), row.id, row.generation).changes) throw new TriageFault('case-fence-lost');
  }
  resumed(row: Case) { this.db.prepare('UPDATE issue_triage_v1_case SET recoveries=recoveries+1 WHERE id=? AND generation=?').run(row.id, row.generation); }
  settle(row: Case, now: number, reason: string, delay?: number): void {
    if (!this.db.prepare(`UPDATE issue_triage_v1_case SET state=?,due=?,updated=?,reason=?,generation=generation+?,retries=retries+?
      WHERE id=? AND generation=? AND state!='done'`).run(delay === undefined ? 'done' : 'waiting', now + (delay ?? 0), now, reason,
        Number(delay !== undefined), Number(delay !== undefined), row.id, row.generation).changes) throw new TriageFault('case-fence-lost');
  }
  effect(repository: string, number: number, effect: string): EffectRecord | undefined {
    return this.db.prepare('SELECT * FROM issue_triage_v1_effect WHERE repository=? AND number=? AND effect=?').get(repository, number, effect) as EffectRecord | undefined;
  }
  intent(row: Case, repository: string, effect: string, payload: string, now: number): void {
    const result = this.db.prepare(`INSERT INTO issue_triage_v1_effect VALUES(?,?,?,?,?,'intent','dispatch-outcome-unknown',NULL,?,?)
      ON CONFLICT(repository,number,effect) DO UPDATE SET case_id=excluded.case_id,payload=excluded.payload,
      status=excluded.status,reason=excluded.reason,receipt=NULL,attempted=excluded.attempted,updated=excluded.updated
      WHERE status='rejected' AND updated<=excluded.attempted`)
      .run(repository, row.number, effect, row.id, payload, now, now);
    if (!result.changes) throw new TriageFault('effect-fence-lost');
  }
  rejectRateLimit(repository: string, number: number, effect: string, retryAt: number): void {
    // Keep the earliest permitted retry durable even if we crash before settling the case.
    if (!this.db.prepare(`UPDATE issue_triage_v1_effect SET status='rejected',reason='github-write-rate-rejected',updated=?
      WHERE repository=? AND number=? AND effect=? AND status='intent'`).run(retryAt, repository, number, effect).changes) {
      throw new TriageFault('effect-fence-lost');
    }
  }
  receipt(repository: string, number: number, effect: string, status: 'confirmed' | 'held', reason: string, receipt: string | null, now: number): void {
    if (!this.db.prepare(`UPDATE issue_triage_v1_effect SET status=?,reason=?,receipt=?,updated=? WHERE repository=? AND number=? AND effect=? AND status!='confirmed'`)
      .run(status, reason, receipt, now, repository, number, effect).changes) throw new TriageFault('effect-fence-lost');
  }
  historyState(repositoryId: string): { binding: string; state: HistoryState } | undefined {
    const saved = this.db.prepare('SELECT binding,payload FROM issue_history_runtime_v1_state WHERE repo_id=?').get(repositoryId) as
      { binding: string; payload: string } | undefined;
    return saved && { binding: saved.binding, state: JSON.parse(saved.payload) as HistoryState };
  }
  saveHistory(repositoryId: string, binding: string, state: HistoryState): void {
    const saved = this.db.prepare(`INSERT INTO issue_history_runtime_v1_state VALUES(?,?,?)
      ON CONFLICT(repo_id) DO UPDATE SET payload=excluded.payload WHERE binding=excluded.binding`).run(repositoryId, binding, JSON.stringify(state));
    if (!saved.changes) throw new TriageFault('history-scope-mismatch');
  }
  historyPending(binding: string, generation: number, limit: number): Case[] {
    return this.db.prepare(`SELECT c.* FROM issue_triage_v1_case c LEFT JOIN issue_history_runtime_v1_case h
      ON h.case_id=c.id AND h.binding=? AND h.revision=c.revision
      WHERE c.scope=? AND c.state='done' AND c.reviewed IS NOT NULL AND c.packet IS NOT NULL
        AND (h.generation IS NULL OR h.generation!=?)
      ORDER BY h.generation NULLS FIRST,c.created,c.rowid LIMIT ?`).all(binding, this.scope, generation, limit) as Case[];
  }
  saveCaseHistory(row: Case, binding: string, generation: number, result: CaseHistory): void {
    const previous = this.caseHistory(row, binding);
    if (previous?.review && !result.review && hashTriage(previous.candidates) === hashTriage(result.candidates)) {
      result = { ...result, review: previous.review };
    }
    this.db.prepare(`INSERT INTO issue_history_runtime_v1_case VALUES(?,?,?,?,?) ON CONFLICT(case_id) DO UPDATE SET
      binding=excluded.binding,generation=excluded.generation,revision=excluded.revision,result=excluded.result`)
      .run(row.id, binding, generation, row.revision, JSON.stringify(result));
  }
  caseHistory(row: Case, binding: string, generation?: number): CaseHistory | undefined {
    const saved = this.db.prepare(`SELECT generation,result FROM issue_history_runtime_v1_case
      WHERE case_id=? AND binding=? AND revision=?`).get(row.id, binding, row.revision) as
      { generation: number; result: string } | undefined;
    return saved && (generation === undefined || generation === saved.generation) ? JSON.parse(saved.result) as CaseHistory : undefined;
  }
  historyReviewNext(binding: string, generation: number, mode: 'report' | 'publish', after: number, now: number) {
    return this.db.prepare(`SELECT c.*,c.rowid AS position FROM issue_triage_v1_case c JOIN issue_history_runtime_v1_case h ON h.case_id=c.id
      WHERE c.scope=? AND c.state='done' AND c.reason IN ('reviewed','provider-failed','invalid-output','insufficient-evidence','unconfirmed-classification')
        AND c.reviewed IS NOT NULL AND c.packet IS NOT NULL AND h.binding=? AND h.generation=? AND h.revision=c.revision
        AND json_extract(h.result,'$.outcome')='candidates' AND json_array_length(h.result,'$.candidates')>0
        AND coalesce(json_extract(h.result,'$.review.retryAt'),0)<=?
        AND (json_type(h.result,'$.review.effects') IS NULL OR (?='publish' AND json_extract(h.result,'$.review.mode') IS NOT 'publish'))
        AND NOT EXISTS (SELECT 1 FROM issue_triage_v1_case n WHERE n.scope=c.scope AND n.number=c.number AND n.rowid>c.rowid)
      ORDER BY (c.rowid<=?), c.rowid LIMIT 1`).get(this.scope, binding, generation, now, mode, after) as (Case & { position: number }) | undefined;
  }
  latestCase(row: Case): boolean {
    return !!this.db.prepare(`SELECT 1 FROM issue_triage_v1_case WHERE scope=? AND id=? AND generation=? AND state='done'
      AND rowid=(SELECT MAX(rowid) FROM issue_triage_v1_case WHERE scope=? AND number=?)`)
      .get(this.scope, row.id, row.generation, this.scope, row.number);
  }
  report(history?: TriageHistoryConfig) {
    const source = this.source();
    const bound = history && historyBinding(history), saved = history && this.historyState(history.repositoryId);
    const historyState = saved && saved.binding === bound ? saved.state : undefined;
    const historyView = !history ? { status: 'disabled' as const } : {
      status: historyState?.status ?? 'not-ready', reason: historyState?.reason ?? (saved ? 'history-scope-mismatch' : 'not-started'),
      pages: historyState?.pages ?? 0, staged: historyState?.staged ?? 0, indexed: historyState?.indexed ?? 0, clipped: historyState?.clipped ?? 0,
    };
    const historyResult = historyState?.status === 'complete' ? this.db.prepare(`SELECT result FROM issue_history_runtime_v1_case
      WHERE case_id=? AND binding=? AND generation=? AND revision=?`) : undefined;
    const rows = this.db.prepare('SELECT * FROM issue_triage_v1_case WHERE scope=? ORDER BY updated DESC,id LIMIT 500').all(this.scope) as Case[];
    return { mode: 'issue-triage-v1', history: historyView, source: source ? { ...source, due: time(source.due), updated: time(source.updated) } : null,
      entries: rows.map(row => {
        const decision = this.reviewed(row);
        const historyRow = decision && historyResult?.get(row.id, bound!, historyState!.completed, row.revision) as
          { result: string } | null | undefined;
        const effects = this.db.prepare('SELECT * FROM issue_triage_v1_effect WHERE case_id=? ORDER BY attempted,effect').all(row.id) as EffectRecord[];
        return { issue: row.url, revision: row.revision, commit: decision?.binding?.commit, policy: decision?.binding?.policyVersion,
          started: time(row.created), updated: time(row.updated), state: row.state, reason: row.reason, retries: row.retries, recoveries: row.recoveries,
          decision: decision ? { status: decision.status, classification: decision.classification, confidence: decision.confidence,
            labels: decision.labels, answerEvidence: decision.answer?.citations, abstention: decision.abstention } : null,
          ...(history && decision ? { history: historyRow ? JSON.parse(historyRow.result) as CaseHistory
            : { outcome: historyState?.status === 'complete' ? 'pending' as const : 'unavailable' as const } } : {}),
          delivery: json<EffectView[]>(row.delivery) ?? [],
          effects: effects.map(effect => ({ effect: effect.effect, attempted: time(effect.attempted), confirmed: effect.status === 'confirmed',
            status: effect.status, reason: effect.reason, receipt: effect.receipt,
            ...(effect.status === 'rejected' ? { retryAt: time(effect.updated) } : { updated: time(effect.updated) }) })),
          ...(effects.some(effect => effect.status !== 'confirmed') || row.reason === 'effect-held' ? { moderator: 'Check the authorized issue timeline before any manual retry.' } : {}),
        };
      }),
    };
  }
}
