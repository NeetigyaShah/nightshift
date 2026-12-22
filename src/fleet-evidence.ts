import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { outcomes, stepNames, withSteps } from './workflow-log.ts';
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trustedGit } from './issue-triage-intake.ts';
import type { Store } from './store.ts';
import { pilotCaseId } from './store.ts';

export const shiftMs = 6 * 60 * 60_000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{40}$/;
const stages = ['triage-start', 'triage-complete', 'history-admitted', 'history-held', 'sonar-start', 'sonar-linked',
  'repair-start', 'inspection-complete', 'publication-start', 'pr-recovered', 'pr-review', 'duplicate', 'already-fixed',
  'maintainer-hold', 'issue-closed', 'issue-locked', 'no-repair', 'held', 'retry', 'rejected', 'waiting', 'stale-base',
  'published', 'pending', 'conflict', 'mergeable', 'merged', 'closed', 'reserved'] as const;
export type Work = typeof stages[number];
type Case = { issue: number; base: string };
type Pull = { number: number; head: string };
export type RecordWork = (entry: Case, stage: Work, pull?: Pull) => void;

/** One process, one clock origin. A stopped process never appends to a predecessor's evidence. */
export function beginEvidence(store: Store, repo: string, release: string) {
  if (!sha.test(release)) throw new Error('A pinned NightCrew release is required');
  const run = randomUUID(), start = performance.now();
  let sequence = 0;
  const log = (event: string, fields: object) => store.log(`shift.${event}`, {
    run, sequence: sequence++, elapsedMs: Math.floor(performance.now() - start), ...fields }, run);
  log('start', { repo, release });
  const record: RecordWork = ({ issue, base }, stage, pull) => log('work', { issue, base, stage, pull });
  function trace<T>({ issue, base }: Case, work: () => Promise<T>, sweep = false) {
    return withSteps((name, outcome, subject) => {
      if (!sweep && subject !== undefined && subject !== issue) {
        sequence++; // Never misattribute it; the gap invalidates this run's export.
        return;
      }
      log('step', { issue: subject ?? issue, base, name, outcome });
    }, work);
  }
  return { run, record, trace, end: () => log('end', {}) };
}

export type Audit = ReturnType<typeof beginEvidence>;
export async function auditedShift<T>(store: Store, repo: string, work: (audit: Audit) => Promise<T>) {
  const release = execFileSync(trustedGit, ['rev-parse', '--verify', 'HEAD'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 5000 }).trim();
  store.startRun();
  const audit = beginEvidence(store, repo, release);
  const result = await work(audit);
  audit.end();
  return { run: audit.run, result };
}

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw new Error('Incomplete or inconsistent shift evidence; retain private originals');
}

// Reconstruct every public field. Never copy a logger detail object, a title, a path, a key or arbitrary text.
export function submissionLog(store: Store, run: string) {
  requireEvidence(uuid.test(run));
  const rows = store.db.prepare('SELECT time,event,detail FROM status WHERE case_id=? ORDER BY id').iterate(run);
  let start = 0, last = 0, elapsed = 0, repo = '', ended = false, worked = false;
  const lines: string[] = [];
  for (const { time, event, detail } of rows) {
    requireEvidence(!ended && typeof time === 'string' && new Date(time).toISOString() === time && typeof detail === 'string');
    const d = JSON.parse(detail);
    const now = Date.parse(time);
    if (!lines.length) start = now;
    requireEvidence(d.run === run && d.sequence === lines.length && Number.isSafeInteger(d.elapsedMs) && d.elapsedMs >= elapsed &&
      now >= last && Math.abs(now - start - d.elapsedMs) < 5000);
    last = now;
    elapsed = d.elapsedMs;
    const stamp = { time, run, sequence: d.sequence, elapsedMs: elapsed, event };
    if (!lines.length) {
      requireEvidence(event === 'shift.start' && typeof d.repo === 'string' && /^[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}$/i.test(d.repo) &&
        typeof d.release === 'string' && sha.test(d.release));
      repo = d.repo;
      lines.push(JSON.stringify({ ...stamp, repo, release: d.release }));
    } else if (event === 'shift.end') {
      ended = true;
      lines.push(JSON.stringify(stamp));
    } else {
      requireEvidence(Number.isSafeInteger(d.issue) && d.issue > 0 && typeof d.base === 'string' && sha.test(d.base));
      if (event === 'shift.step') {
        requireEvidence(stepNames.includes(d.name) && outcomes.includes(d.outcome));
        lines.push(JSON.stringify({ ...stamp, issue: d.issue, base: d.base, caseId: pilotCaseId(repo, d.issue), step: d.name, outcome: d.outcome }));
        continue;
      }
      requireEvidence(event === 'shift.work' && stages.includes(d.stage));
      const pull = d.pull;
      if (pull !== undefined) requireEvidence(Number.isSafeInteger(pull?.number) && pull.number > 0 && typeof pull.head === 'string' && sha.test(pull.head));
      if (['history-admitted', 'sonar-linked', 'inspection-complete', 'published'].includes(d.stage)) worked = true;
      lines.push(JSON.stringify({ ...stamp, stage: d.stage, issue: d.issue, base: d.base, caseId: pilotCaseId(repo, d.issue),
        ...(pull && { pr: pull.number, candidate: pull.head }) }));
    }
  }
  requireEvidence(ended && worked && elapsed >= shiftMs && last - start >= shiftMs &&
    start >= Date.parse('2026-12-17T00:01:00+05:30') && last < Date.parse('2026-12-24T00:00:00+05:30'));
  return lines.join('\n') + '\n';
}

export function exportEvidence(store: Store, run: string) {
  const contents = submissionLog(store, run);
  let dir = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
  for (const part of ['runs', 'submission']) {
    dir = join(dir, part);
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    requireEvidence(lstatSync(dir).isDirectory() && realpathSync(dir) === dir);
  }
  const file = `nightcrew-${run}.jsonl`;
  writeFileSync(join(dir, file), contents, { flag: 'wx', mode: 0o600 });
  return `runs/submission/${file}`;
}
