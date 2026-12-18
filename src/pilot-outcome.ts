import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { repairRounds } from './pilot.ts';
import { inspectManualHandoff } from './pilot-handoff.ts';
import { stateIO, trustedStateDirectory } from './state-path.ts';
import { pilotCaseId } from './store.ts';
import type { Pilot } from './types.ts';

type RecordValue = Record<string, unknown>;
type Records = Map<string, RecordValue>;
const dispositions = ['repair', 'duplicate', 'already-fixed', 'report-only'] as const;
const stages = ['assessment', 'publication', ...repairRounds.flatMap(n => [`repair-${n}`, `verification-${n}`])];
class InvalidReceipt extends Error {}
function invalid(): never { throw new InvalidReceipt(); }
function record(v: unknown): RecordValue {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return invalid();
  return v as RecordValue;
}
function text(v: unknown): v is string { return typeof v === 'string' && v.trim().length > 0; }
function digest(v: unknown, size: number): v is string {
  return typeof v === 'string' && v.length === size && !/[^a-f0-9]/.test(v) && v !== '0'.repeat(size);
}
function assessment(row: RecordValue | undefined) {
  if (!row) return { disposition: 'not-recorded' as const };
  const disposition = dispositions.find(key => key === row.disposition) ?? invalid();
  if (disposition !== 'repair') return { disposition };
  const scope = record(row.acceptance);
  if (!text(row.rootCause) || !digest(scope.base, 40) || !text(scope.scenario) || !text(scope.expected) || !text(scope.observed)) return invalid();
  return { disposition, base: scope.base, expectedAndObserved: 'recorded-text-withheld' as const };
}
function inspect(row: RecordValue | undefined) {
  if (!row) return 'not-recorded' as const;
  if (typeof row.passed !== 'boolean' || !text(row.reason) || !Array.isArray(row.evidence) ||
      !row.evidence.every(text) || (row.retryable !== undefined && row.retryable !== true)) return invalid();
  if (row.passed) {
    if (!row.evidence.length || row.retryable) return invalid();
    return 'pass-recorded' as const;
  }
  return row.retryable ? 'rejected-retry-allowed' as const : 'rejected-no-retry' as const;
}
type Attempt = { round: number; candidate: string; vortex: 'matching-receipt-recorded'; inspector: ReturnType<typeof inspect> };
function attempts(rows: Records, base: string | undefined, project: string | undefined): Attempt[] {
  const result: Attempt[] = [];
  for (const round of repairRounds) {
    const patch = rows.get(`repair-${round}`), verdict = rows.get(`verification-${round}`);
    if (!patch && !verdict) continue;
    if (!patch || !base || !text(project) || patch.base !== base || !digest(patch.sha, 40) || patch.sha === base ||
        result.length !== round - 1 || (round > 1 && result.at(-1)?.inspector !== 'rejected-retry-allowed')) return invalid();
    const vortex = record(patch.vortex);
    if (vortex.project !== project || vortex.candidate !== patch.sha || vortex.status !== 'passed' || !digest(vortex.diffSha256, 64)) return invalid();
    result.push({ round, candidate: patch.sha, vortex: 'matching-receipt-recorded', inspector: inspect(verdict) });
  }
  return result;
}
function handover(row: RecordValue | undefined, reviews: Attempt[], base: string | undefined, disposition: string, lastRepair: RecordValue | undefined) {
  if (!row) return 'not-recorded' as const;
  if (!text(row.reason) || (row.status !== 'blocked' && row.status !== 'recorded')) return invalid();
  const hasCandidate = ['attempt', 'base', 'candidate', 'vortex', 'sonarQualityGate'].some(key => Object.hasOwn(row, key));
  if (hasCandidate) {
    const last = reviews.at(-1);
    if (!last || row.attempt !== last.round || row.base !== base || row.candidate !== last.candidate ||
        row.sonarQualityGate !== 'not-run' || last.inspector === 'not-recorded') return invalid();
    const copy = record(row.vortex), original = record(lastRepair?.vortex);
    if (copy.project !== original.project || copy.candidate !== original.candidate ||
        copy.status !== original.status || copy.diffSha256 !== original.diffSha256) return invalid();
    // A handover cannot override the recorded inspector decision or become proof of a project quality gate.
    if ((row.status === 'recorded') !== (last.inspector === 'pass-recorded')) return invalid();
    return row.status === 'recorded' ? 'local-inspection-recorded' as const : 'blocked' as const;
  }
  if (row.status === 'blocked') return 'blocked' as const; // a workflow failure may precede a candidate
  if (reviews.length || disposition === 'not-recorded' || disposition === 'repair') return invalid();
  return 'no-repair' as const;
}
function projectRows(state: unknown, rows: Records, project: string | undefined) {
  if (state !== 'pending' && state !== 'waiting' && state !== 'done') return invalid();
  const baseline = assessment(rows.get('assessment'));
  const reviews = attempts(rows, baseline.base, project);
  const published = rows.get('publication');
  const decision = handover(published, reviews, baseline.base, baseline.disposition, rows.get(`repair-${reviews.length}`));
  if (state === 'done' && decision === 'not-recorded') return invalid();
  const outcome = state === 'done' ? decision : (decision === 'not-recorded' ? 'in-progress' : 'awaiting-settlement');
  return { state, outcome, baseline, attempts: reviews, handover: decision,
    sonarQualityGate: published?.sonarQualityGate === 'not-run' ? 'not-run' : 'not-recorded' };
}

/** Project one saved pilot; no initialization, queue, service calls, repair or publication. */
export function readPilotOutcome(directory: string, pilot: Pilot, project: string | undefined) {
  const identity = { repo: pilot.repo, issue: pilot.issue, source: 'local-pilot-receipts', publicationMode: 'disabled' } as const;
  const dbPath = join(trustedStateDirectory(directory), 'cases.sqlite');
  if (!stateIO(() => lstatSync(dbPath, { throwIfNoEntry: false }))) return { ...identity, outcome: 'not-started' };
  return stateIO(() => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('BEGIN'); // One consistent snapshot even while the pilot is saving its next stage.
      const manualHandoff = inspectManualHandoff(db, pilot);
      const heading = { ...identity, ...(manualHandoff ? { manualHandoff } : {}) };
      const id = pilotCaseId(pilot.repo, pilot.issue);
      const row = db.prepare(`SELECT status, repo = ? COLLATE NOCASE AND CASE WHEN json_valid(signal) THEN
        json_extract(signal, '$.kind') = 'issue' AND json_extract(signal, '$.issue') = ? AND
        json_extract(signal, '$.repo') = ? COLLATE NOCASE ELSE 0 END AS matches,
        EXISTS(SELECT 1 FROM status WHERE case_id = cases.id AND event = 'pilot.recovery') AS resumed
        FROM cases WHERE id = ?`).get(pilot.repo, pilot.issue, pilot.repo, id);
      if (!row) return { ...heading, outcome: 'not-started' };
      if (row.matches !== 1) return invalid();
      const rows: Records = new Map();
      const query = db.prepare(`SELECT stage, CASE WHEN length(CAST(value AS BLOB)) <= 131072 THEN value END AS value
        FROM outputs WHERE case_id = ? AND stage IN (${stages.map(() => '?').join(',')})`);
      for (const receipt of query.all(id, ...stages)) {
        if (typeof receipt.value !== 'string') return invalid();
        let parsed: unknown;
        try { parsed = JSON.parse(receipt.value); } catch { return invalid(); }
        rows.set(String(receipt.stage), record(parsed));
      }
      return { ...heading, ...projectRows(row.status, rows, project),
        recovery: row.resumed === 1 ? 'resume-recorded' : 'no-resume-recorded' };
    } catch (error) {
      if (error instanceof InvalidReceipt) return { ...identity, outcome: 'inconsistent-receipts' };
      throw error;
    } finally { db.close(); }
  });
}
