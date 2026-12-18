import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { Store } from './store.ts';
import { hashTriage } from './issue-triage-config.ts';
import type { IssueView } from './issue-triage-intake.ts';
import type { DetectiveOutcome, IssueTriagePacket, TriageDecision } from './issue-triage.ts';
import { TriageFault } from './issue-triage-http.ts';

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
      CREATE INDEX IF NOT EXISTS issue_triage_v1_case_effect ON issue_triage_v1_effect(case_id);`);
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
  report() {
    const source = this.source();
    const rows = this.db.prepare('SELECT * FROM issue_triage_v1_case WHERE scope=? ORDER BY updated DESC,id LIMIT 500').all(this.scope) as Case[];
    return { mode: 'issue-triage-v1', source: source ? { ...source, due: time(source.due), updated: time(source.updated) } : null,
      entries: rows.map(row => {
        const decision = this.reviewed(row);
        const effects = this.db.prepare('SELECT * FROM issue_triage_v1_effect WHERE case_id=? ORDER BY attempted,effect').all(row.id) as EffectRecord[];
        return { issue: row.url, revision: row.revision, commit: decision?.binding?.commit, policy: decision?.binding?.policyVersion,
          started: time(row.created), updated: time(row.updated), state: row.state, reason: row.reason, retries: row.retries, recoveries: row.recoveries,
          decision: decision ? { status: decision.status, classification: decision.classification, confidence: decision.confidence,
            labels: decision.labels, answerEvidence: decision.answer?.citations, abstention: decision.abstention } : null,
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
