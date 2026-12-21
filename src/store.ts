import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { prepareStateDirectory, runLogDirectory, stateIO } from './state-path.ts';
import type { Signal } from './types.ts';
import { redactUrlCredentials } from './pilot.ts';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';

export function redact(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (/token|password|secret|authorization|credential/i.test(_key)) return '[redacted]';
    return typeof item === 'string' ? redactUrlCredentials(item).replace(/\b(?:gh[pousr]_[\w]+|github_pat_[\w]+)\b/g, '[redacted]').replace(/\b((?:Basic|Bearer)\s+)\S+/gi, '$1[redacted]') : item;
  }) ?? 'null';
}
export function signalKey(signal: Signal): string {
  return createHash('sha256').update(JSON.stringify([signal.repo.toLowerCase(), signal.kind, signal.id, signal.title, signal.detail, signal.base, signal.data])).digest('hex');
}
export function pilotCaseId(repo: string, issue: number | undefined): string {
  return `pilot-${createHash('sha256').update(`${repo.toLowerCase()}#${issue}`).digest('hex')}`;
}
export class Store {
  readonly db: DatabaseSync;
  private readonly directory: string;
  private runFile?: number;
  constructor(directory: string) {
    this.directory = prepareStateDirectory(directory);
    this.db = stateIO(() => new DatabaseSync(join(this.directory, 'cases.sqlite')));
    try {
      stateIO(() => this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS cases(id TEXT PRIMARY KEY, repo TEXT NOT NULL, signal TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', due INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0, checkpoint TEXT, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outputs(case_id TEXT NOT NULL, stage TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(case_id,stage));
      CREATE TABLE IF NOT EXISTS ownership(key TEXT PRIMARY KEY, case_id TEXT NOT NULL, token TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS status(id INTEGER PRIMARY KEY, time TEXT NOT NULL, case_id TEXT, event TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sonar_intake(scope TEXT PRIMARY KEY, generation INTEGER NOT NULL, checkpoint TEXT, report TEXT NOT NULL);`));
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  sonarIntake<T>(scope: string): { generation: number; checkpoint: string | null; report: T } | undefined {
    const row = this.db.prepare('SELECT generation, checkpoint, report FROM sonar_intake WHERE scope=?').get(scope);
    return row && { generation: Number(row.generation), checkpoint: row.checkpoint as string | null, report: JSON.parse(String(row.report)) as T };
  }
  saveSonarIntake(scope: string, generation: number | undefined, checkpoint: string | null, report: unknown): boolean {
    // Each page lives in the typed checkpoint. Replace it and its report together;
    // no delayed fetch may commit over a concurrent tick on the same predecessor.
    const json = JSON.stringify(report);
    return !!(generation === undefined
      ? this.db.prepare('INSERT OR IGNORE INTO sonar_intake VALUES(?,1,?,?)').run(scope, checkpoint, json)
      : this.db.prepare('UPDATE sonar_intake SET generation=generation+1, checkpoint=?, report=? WHERE scope=? AND generation=?')
        .run(checkpoint, json, scope, generation)).changes;
  }
  inbox(signal: Signal, pilot = false): string {
    // A pilot owns one GitHub issue in this state directory, not each version of its body.
    const id = pilot ? pilotCaseId(signal.repo, signal.issue) : signalKey(signal);
    const now = Date.now();
    this.db.prepare('INSERT OR IGNORE INTO cases(id,repo,signal,due,updated) VALUES(?,?,?,?,?)').run(id, signal.repo, JSON.stringify(signal), now, now);
    return id;
  }
  pending(pilot = false): { id: string; repo: string; generation: number; due: number }[] {
    return this.db.prepare("SELECT id,repo,generation,due FROM cases WHERE status IN ('pending','waiting') AND due<=? AND (id LIKE 'pilot-%')=? ORDER BY due").all(Date.now(), Number(pilot)) as unknown as { id: string; repo: string; generation: number; due: number }[];
  }
  state(id: string): { status: string; due: number; generation: number } | undefined {
    return this.db.prepare('SELECT status,due,generation FROM cases WHERE id=?').get(id) as { status: string; due: number; generation: number } | undefined;
  }
  signal(id: string): Signal {
    const row = this.db.prepare('SELECT signal FROM cases WHERE id=?').get(id);
    if (!row) throw new Error('Unknown case');
    return JSON.parse(String(row.signal)) as Signal;
  }
  output<T>(id: string, stage: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM outputs WHERE case_id=? AND stage=?').get(id, stage);
    return row ? JSON.parse(String(row.value)) as T : undefined;
  }
  save(id: string, stage: string, value: unknown): void {
    this.db.prepare('INSERT INTO outputs VALUES(?,?,?) ON CONFLICT(case_id,stage) DO UPDATE SET value=excluded.value').run(id, stage, JSON.stringify(value));
  }
  checkpoint(id: string, value?: AgentWorkflowCheckpoint): AgentWorkflowCheckpoint | undefined {
    if (value) this.db.prepare('UPDATE cases SET checkpoint=?,updated=? WHERE id=?').run(JSON.stringify(value), Date.now(), id);
    const row = this.db.prepare('SELECT checkpoint FROM cases WHERE id=?').get(id);
    return row?.checkpoint ? JSON.parse(String(row.checkpoint)) as AgentWorkflowCheckpoint : undefined;
  }
  settle(id: string, waiting: boolean, delay = 60_000, generation = this.state(id)?.generation): void {
    const result = this.db.prepare("UPDATE cases SET status=?,due=?,generation=generation+?,checkpoint=CASE WHEN ? THEN NULL ELSE checkpoint END,updated=? WHERE id=? AND generation=? AND status!='done'").run(waiting ? 'waiting' : 'done', Date.now() + Math.max(1000, delay), waiting ? 1 : 0, waiting ? 1 : 0, Date.now(), id, generation ?? -1);
    if (!result.changes) throw new Error('Stale case settlement');
    this.log('case.transition', { status: waiting ? 'waiting' : 'done', generation: (generation ?? 0) + (waiting ? 1 : 0) }, id);
  }
  retry(id: string, generation: number, delay = 60_000): void {
    const result = this.db.prepare("UPDATE cases SET status='waiting',due=?,generation=generation+1,updated=? WHERE id=? AND generation=? AND status!='done'").run(Date.now() + Math.max(1000, delay), Date.now(), id, generation);
    if (!result.changes) throw new Error('Stale case retry');
    this.log('case.transition', { status: 'retry', generation: generation + 1 }, id);
  }
  summary(): unknown {
    return { cases: this.db.prepare('SELECT status,COUNT(*) AS count FROM cases GROUP BY status').all(), transitions: this.db.prepare("SELECT COUNT(*) AS count FROM status WHERE event='case.transition'").get()?.count };
  }
  claim(key: string, id: string, ttl: number): { assert: () => void; renew: () => void; release: () => void } | undefined {
    const token = randomUUID();
    const result = this.db.prepare('INSERT INTO ownership VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET case_id=excluded.case_id,token=excluded.token,expires=excluded.expires WHERE ownership.expires<=?').run(key, id, token, Date.now() + ttl, Date.now());
    if (!result.changes) return undefined;
    const assert = () => {
      const row = this.db.prepare('SELECT token,expires FROM ownership WHERE key=?').get(key);
      if (row?.token !== token || Number(row.expires) <= Date.now()) throw new Error('Case ownership lost');
    };
    return { assert, renew: () => { assert(); this.db.prepare('UPDATE ownership SET expires=? WHERE key=? AND token=?').run(Date.now() + ttl, key, token); }, release: () => { this.db.prepare('DELETE FROM ownership WHERE key=? AND token=?').run(key, token); } };
  }
  startRun(): void {
    stateIO(() => {
      const directory = runLogDirectory(this.directory);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      runLogDirectory(this.directory);
      if (this.runFile !== undefined) closeSync(this.runFile);
      this.runFile = undefined;
      // Exclusive creation refuses an existing entry, including a dangling link.
      // Keep the descriptor so a later replacement cannot redirect an append.
      this.runFile = openSync(join(directory, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.jsonl`), 'ax', 0o600);
    });
  }
  log(event: string, detail: unknown, id?: string): void {
    const time = new Date().toISOString();
    const safe = redact(detail);
    this.db.prepare('INSERT INTO status(time,case_id,event,detail) VALUES(?,?,?,?)').run(time, id ?? null, event, safe);
    const entry = JSON.stringify({ time, event, caseId: id, detail: JSON.parse(safe) });
    const runFile = this.runFile;
    if (runFile !== undefined) stateIO(() => appendFileSync(runFile, `${entry}\n`));
    console.log(entry);
  }
  report(): unknown[] {
    return this.db.prepare('SELECT time,case_id,event,detail FROM status ORDER BY id DESC LIMIT 500').all();
  }
  close(): void {
    const runFile = this.runFile;
    this.runFile = undefined;
    try {
      if (runFile !== undefined) stateIO(() => closeSync(runFile));
    } finally { this.db.close(); }
  }
}
