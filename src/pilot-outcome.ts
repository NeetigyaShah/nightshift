import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { admittedBaseline, observation, pilotEvidenceText, pilotScenario, pilotVerificationEvidence, pilotVersion, repairRounds,
  type PilotAssessment, type PilotScenario, type ScenarioObservation } from './pilot.ts';
import { inspectManualHandoff } from './pilot-handoff.ts';
import { stateIO, trustedStateDirectory } from './state-path.ts';
import { pilotCaseId } from './store.ts';
import type { Assessment, Pilot, Repair, Verification } from './types.ts';

type RecordValue = Record<string, unknown>;
type Records = Map<string, RecordValue>;
const dispositions = ['repair', 'duplicate', 'already-fixed', 'report-only'] as const;
const stages = ['pilot-contract', 'assessment', 'publication', ...repairRounds.flatMap(n => [`repair-${n}`, `verification-${n}`])];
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
    if (vortex.project !== project || vortex.candidate !== patch.sha || vortex.status !== 'passed' || !digest(vortex.diffSha256, 64) ||
        (vortex.evidenceRef !== undefined && !evidenceRef(vortex.evidenceRef))) return invalid();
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
        copy.status !== original.status || copy.diffSha256 !== original.diffSha256 || copy.evidenceRef !== original.evidenceRef) return invalid();
    // A handover cannot override the recorded inspector decision or become proof of a project quality gate.
    if ((row.status === 'recorded') !== (last.inspector === 'pass-recorded')) return invalid();
    return row.status === 'recorded' ? 'local-inspection-recorded' as const : 'blocked' as const;
  }
  if (row.status === 'blocked') return 'blocked' as const; // a workflow failure may precede a candidate
  if (reviews.length || disposition === 'not-recorded' || disposition === 'repair') return invalid();
  return 'no-repair' as const;
}
type CaseState = 'pending' | 'waiting' | 'done';
function projectLegacy(state: CaseState, rows: Records, project: string | undefined) {
  const baseline = assessment(rows.get('assessment'));
  const reviews = attempts(rows, baseline.base, project);
  const published = rows.get('publication');
  const decision = handover(published, reviews, baseline.base, baseline.disposition, rows.get(`repair-${reviews.length}`));
  if (state === 'done' && decision === 'not-recorded') return invalid();
  const outcome = state === 'done' ? decision : (decision === 'not-recorded' ? 'in-progress' : 'awaiting-settlement');
  return { state, outcome, baseline, attempts: reviews, handover: decision,
    sonarQualityGate: published?.sonarQualityGate === 'not-run' ? 'not-run' : 'not-recorded' };
}

function evidenceRef(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}(?![\s\S])/.test(value);
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) return invalid();
  return value;
}
function validate<T>(fn: () => T): T {
  try { return fn(); } catch { return invalid(); }
}
function withoutPaths(value: string): string {
  // Reasons and check evidence are prose. Keep that prose, not local paths,
  // browser URLs (which can carry tokens), or links to raw artifacts.
  return value.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi, '[link withheld]')
    .replace(/(^|[\s([={"'`])(?:[a-z]:[\\/]|~?[\\/]|(?:\.{1,2}[\\/])+|[\w.-]+[\\/])[^\s<>"'`]+/gi, '$1[path withheld]');
}
function reportText(value: string): string { return withoutPaths(pilotEvidenceText(value)); }

function checkedObservation(value: unknown, spec: PilotScenario, revision: string): ScenarioObservation | undefined {
  if (value === undefined) return;
  const result = validate(() => observation(value, spec, revision));
  if (!isDeepStrictEqual(value, result)) return invalid();
  return result;
}
function v2Assessment(row: RecordValue, spec: PilotScenario) {
  const disposition = dispositions.find(key => key === row.disposition) ?? invalid();
  if (typeof row.reason !== 'string' || (row.infrastructure !== undefined &&
      (row.infrastructure !== true || disposition !== 'report-only'))) return invalid();
  strings(row.allowedPaths); strings(row.evidence);
  const canonicalIssue = row.canonicalIssue, fixRef = row.fixRef;
  if (canonicalIssue !== undefined && (typeof canonicalIssue !== 'number' || !Number.isSafeInteger(canonicalIssue) || canonicalIssue <= 0)) return invalid();
  if (fixRef !== undefined && !(digest(fixRef, 40) || (typeof fixRef === 'string' && /^#[1-9][0-9]*(?![\s\S])/.test(fixRef)))) return invalid();
  const baseline = checkedObservation(row.baseline, spec, spec.base);
  if (disposition === 'repair') {
    if (!text(row.rootCause)) return invalid();
    validate(() => admittedBaseline(row as PilotAssessment, spec));
  }
  return { disposition, baseline, reason: row.reason, infrastructure: row.infrastructure === true, canonicalIssue, fixRef };
}
function v2Vortex(patch: RecordValue, candidate: string, project: string | undefined) {
  const vortex = record(patch.vortex);
  const { diffSha256, evidenceRef: ref } = vortex;
  if (!text(project) || vortex.project !== project || vortex.candidate !== candidate || vortex.status !== 'passed' ||
      !digest(diffSha256, 64) || !evidenceRef(ref)) return invalid();
  const receipt = { project, candidate, status: 'passed' as const, diffSha256, evidenceRef: ref };
  if (!isDeepStrictEqual(vortex, receipt)) return invalid();
  return receipt;
}
function v2Verification(row: RecordValue, spec: PilotScenario, candidate: string) {
  if (typeof row.passed !== 'boolean' || typeof row.reason !== 'string' ||
      (row.retryable !== undefined && row.retryable !== true)) return invalid();
  const evidence = pilotVerificationEvidence(strings(row.evidence));
  const regression = checkedObservation(row.regression, spec, candidate);
  if ((row.passed && (!evidence.length || row.retryable || regression?.outcome !== 'passed')) ||
      (row.retryable && (!evidence.length || !regression))) return invalid();
  const outcome = row.passed ? 'verified' as const : row.retryable ? 'fix-rejected' as const : 'infrastructure' as const;
  return { outcome, reason: pilotEvidenceText(row.reason), evidence, ...(regression ? { regression } : {}) };
}
function v2Attempts(rows: Records, spec: PilotScenario, admitted: boolean, project: string | undefined) {
  const completed = [];
  for (const attempt of repairRounds) {
    const patch = rows.get(`repair-${attempt}`), verification = rows.get(`verification-${attempt}`);
    if (!patch && !verification) continue;
    if (!patch || !admitted || patch.base !== spec.base || !digest(patch.sha, 40) || patch.sha === spec.base ||
        !text(patch.worktree) || completed.length !== attempt - 1 ||
        (attempt > 1 && completed.at(-1)?.outcome !== 'fix-rejected')) return invalid();
    const candidate = patch.sha, vortex = v2Vortex(patch, candidate, project);
    if (!verification) {
      if (repairRounds.some(round => round > attempt && (rows.has(`repair-${round}`) || rows.has(`verification-${round}`)))) return invalid();
      return { completed, pending: { attempt, candidate, vortex } };
    }
    completed.push({ attempt, candidate, vortex, ...v2Verification(verification, spec, candidate) });
  }
  return { completed };
}

const workflowFailure = 'Pilot workflow or evidence validation failed; review its checkpoint and worker capability';
const verifiedReason = 'Candidate independently verified; publishing disabled';
function v2Handover(row: RecordValue, spec: PilotScenario, assessed: ReturnType<typeof v2Assessment> | undefined,
  history: ReturnType<typeof v2Attempts>) {
  const last = history.completed.at(-1);
  const failure = row.outcome === 'infrastructure' && row.reason === workflowFailure;
  if (!failure && (!assessed || history.pending || (assessed.disposition === 'repair' && !last) ||
      (last?.outcome === 'fix-rejected' && last.attempt !== repairRounds.at(-1)))) return invalid();
  const outcome = failure ? 'infrastructure' : last?.outcome ?? (assessed?.infrastructure ? 'infrastructure' : 'not-admitted');
  const status = outcome === 'verified' || outcome === 'not-admitted' ? 'recorded' : 'blocked';
  const reason = failure ? workflowFailure : outcome === 'verified' ? verifiedReason : last?.reason ?? assessed?.reason;
  const expected = { proofVersion: pilotVersion, status, outcome, base: spec.base, reason, sonarQualityGate: 'not-run',
    ...(assessed ? { disposition: assessed.disposition } : {}),
    ...(assessed?.baseline ? { baseline: assessed.baseline } : {}),
    ...(assessed?.canonicalIssue !== undefined ? { canonicalIssue: assessed.canonicalIssue } : {}),
    ...(assessed?.fixRef !== undefined ? { fixRef: assessed.fixRef } : {}), attempts: history.completed };
  if (reason === undefined || !isDeepStrictEqual(row, expected)) return invalid();
  return { detail: outcome, reason: reportText(reason), decision: outcome === 'verified' ? 'local-inspection-recorded' as const :
    outcome === 'not-admitted' ? 'no-repair' as const : 'blocked' as const };
}
// Module-to-module authority only. Never spread this receipt into a CLI result.
export type PilotApproval = {
  fingerprint: string; caseId: string; round: number; scenario: PilotScenario;
  assessment: Assessment; repair: Repair & { vortex: NonNullable<Repair['vortex']> };
  verification: Verification; before: ScenarioObservation; after: ScenarioObservation;
};
export const pilotPublicationStage = 'pilot-publication-handoff';
export type PilotPublicationReceipt = {
  approval: string; publisher: string; base: string; candidate: string;
  status: 'pending' | 'waiting' | 'blocked' | 'published';
  pullRequest?: number;
};

function approvedCandidate(rows: Records, spec: PilotScenario, last: ReturnType<typeof v2Attempts>['completed'][number],
  baseline: ScenarioObservation, assessment: RecordValue, identity: { caseId: string; signal: unknown; generation: unknown }): PilotApproval | undefined {
  const round = last.attempt, after = last.regression;
  const patch = rows.get(`repair-${round}`)!;
  const verification = { passed: true, reason: last.reason, evidence: last.evidence };
  const repair = { base: spec.base, sha: last.candidate, worktree: patch.worktree, vortex: last.vortex };
  if (!after || baseline.evidenceRef === after.evidenceRef || !text(repair.worktree) ||
      !isDeepStrictEqual(rows.get(`verification-${round}`), { ...verification, regression: after }) ||
      !isDeepStrictEqual(patch, repair) || [...rows].some(([stage, value]) => stage.startsWith('repair-') &&
        stage !== `repair-${round}` && value.sha === repair.sha) ||
      !text(verification.reason) || !verification.evidence.every(text) ||
      !text(assessment.reason) || !text(assessment.rootCause) || assessment.canonicalIssue !== undefined || assessment.fixRef !== undefined) return;
  const { caseId, signal, generation } = identity;
  if (typeof signal !== 'string' || !Number.isSafeInteger(generation)) return;
  const source = record(JSON.parse(signal)); // Repo/kind/issue are matched by the snapshot query.
  if (source.base !== undefined && source.base !== spec.base) return;
  const allowedPaths = strings(assessment.allowedPaths), evidence = strings(assessment.evidence);
  if (!allowedPaths.length || !allowedPaths.every(text) || new Set(allowedPaths).size !== allowedPaths.length || !evidence.some(text)) return;
  const fingerprint = createHash('sha256').update(JSON.stringify([identity, [...rows]])).digest('hex');
  return { fingerprint, caseId, round, scenario: spec, before: baseline, after,
    repair: { ...repair, worktree: repair.worktree }, verification,
    assessment: { disposition: 'repair', reason: assessment.reason, rootCause: assessment.rootCause, allowedPaths, evidence,
      acceptance: { base: baseline.sha, scenario: baseline.id, expected: baseline.expected, observed: baseline.observed } } };
}

function projectV2(state: CaseState, rows: Records, contract: RecordValue, project: string | undefined,
  identity: { caseId: string; signal: unknown; generation: unknown }) {
  const spec = validate(() => pilotScenario(contract.scenario));
  if (!digest(spec.base, 40) || !isDeepStrictEqual(contract, { version: pilotVersion, scenario: spec })) return invalid();
  const assessment = rows.get('assessment');
  const assessed = assessment && v2Assessment(assessment, spec);
  const history = v2Attempts(rows, spec, assessed?.disposition === 'repair', project);
  const row = rows.get('publication');
  const result = row && v2Handover(row, spec, assessed, history);
  if (state === 'done' && !result) return invalid();
  const last = history.completed.at(-1);
  const approval = state === 'done' && result?.detail === 'verified' && last?.outcome === 'verified' && !history.pending &&
    assessment && assessed?.disposition === 'repair' && assessed.baseline
    ? approvedCandidate(rows, spec, last, assessed.baseline, assessment, identity) : undefined;
  const report = { state, proofVersion: pilotVersion,
    outcome: state === 'done' ? result?.decision : result ? 'awaiting-settlement' : 'in-progress',
    handover: result?.decision ?? 'not-recorded', proofOutcome: result?.detail,
    sonarQualityGate: result ? 'not-run' : 'not-recorded', reason: result?.reason,
    baseline: { disposition: assessed?.disposition ?? 'not-recorded', base: spec.base,
      reason: assessed && reportText(assessed.reason), canonicalIssue: assessed?.canonicalIssue, fixRef: assessed?.fixRef,
      observation: assessed?.baseline },
    before: assessed?.baseline, after: history.pending ? undefined : last?.regression,
    veto: last && last.outcome !== 'verified' ? reportText(last.reason) : undefined,
    attempts: [...history.completed.map(attempt => ({ ...attempt, reason: reportText(attempt.reason), evidence: attempt.evidence.map(withoutPaths) })),
      ...(history.pending ? [{ ...history.pending, outcome: 'not-recorded' as const }] : [])] };
  return { report, approval };
}
function projectRows(state: unknown, rows: Records, project: string | undefined, identity: Parameters<typeof projectV2>[4]) {
  if (state !== 'pending' && state !== 'waiting' && state !== 'done') return invalid();
  const contract = rows.get('pilot-contract'), publication = rows.get('publication');
  if (contract || (publication && Object.hasOwn(publication, 'proofVersion'))) {
    if (!contract || contract.version !== pilotVersion || (publication && publication.proofVersion !== pilotVersion)) return invalid();
    return projectV2(state, rows, contract, project, identity);
  }
  // Do not interpret recognizable v2 records as legacy if their version marker is lost.
  if ((publication && ['attempts', 'outcome', 'baseline'].some(key => Object.hasOwn(publication, key))) ||
      [...rows.values()].some(row => ['baseline', 'regression', 'infrastructure'].some(key => Object.hasOwn(row, key)))) return invalid();
  return { report: projectLegacy(state, rows, project), approval: undefined };
}

function publicationReceipt(value: unknown, approval: PilotApproval | undefined): PilotPublicationReceipt | null {
  try {
    if (!approval || typeof value !== 'string') return null;
    const row = record(JSON.parse(value));
    const { publisher, status, pullRequest } = row;
    if (!digest(publisher, 64) || (status !== 'pending' && status !== 'waiting' && status !== 'blocked' && status !== 'published')) return null;
    if (status === 'published' ? typeof pullRequest !== 'number' || !Number.isSafeInteger(pullRequest) || pullRequest < 1 :
      pullRequest !== undefined) return null;
    const receipt: PilotPublicationReceipt = { approval: approval.fingerprint, publisher, base: approval.repair.base, candidate: approval.repair.sha, status,
      ...(typeof pullRequest === 'number' ? { pullRequest } : {}) };
    return isDeepStrictEqual(row, receipt) ? receipt : null;
  } catch { return null; }
}

function readSnapshot(directory: string, pilot: Pilot, project: string | undefined) {
  const identity = { repo: pilot.repo, issue: pilot.issue, source: 'local-pilot-receipts', publicationMode: 'disabled' } as const;
  const dbPath = join(trustedStateDirectory(directory), 'cases.sqlite');
  if (!stateIO(() => lstatSync(dbPath, { throwIfNoEntry: false }))) return { approval: undefined, publication: undefined, report: { ...identity, outcome: 'not-started' } };
  return stateIO(() => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('BEGIN'); // One consistent snapshot even while the pilot is saving its next stage.
      const manualHandoff = inspectManualHandoff(db, pilot);
      const heading = { ...identity, ...(manualHandoff ? { manualHandoff } : {}) };
      const id = pilotCaseId(pilot.repo, pilot.issue);
      const row = db.prepare(`SELECT status, generation, CASE WHEN length(CAST(signal AS BLOB)) <= 131072 THEN signal END AS savedSignal,
        repo = ? COLLATE NOCASE AND CASE WHEN json_valid(signal) THEN
        json_extract(signal, '$.kind') = 'issue' AND json_extract(signal, '$.issue') = ? AND
        json_extract(signal, '$.repo') = ? COLLATE NOCASE ELSE 0 END AS matches,
        EXISTS(SELECT 1 FROM status WHERE case_id = cases.id AND event = 'pilot.recovery') AS resumed
        FROM cases WHERE id = ?`).get(pilot.repo, pilot.issue, pilot.repo, id);
      if (!row) return { approval: undefined, publication: undefined, report: { ...heading, outcome: 'not-started' } };
      if (row.matches !== 1) return invalid();
      const rows: Records = new Map();
      const query = db.prepare(`SELECT stage, CASE WHEN length(CAST(value AS BLOB)) <= 131072 THEN value END AS value
        FROM outputs WHERE case_id = ? AND
          (stage IN (${stages.map(() => '?').join(',')}) OR stage GLOB 'repair-[0-9]*' OR stage GLOB 'verification-[0-9]*') ORDER BY stage`);
      for (const receipt of query.all(id, ...stages)) {
        if (!stages.includes(String(receipt.stage)) || typeof receipt.value !== 'string') return invalid();
        let parsed: unknown;
        try { parsed = JSON.parse(receipt.value); } catch { return invalid(); }
        rows.set(String(receipt.stage), record(parsed));
      }
      const projected = projectRows(row.status, rows, project, { caseId: id, signal: row.savedSignal, generation: row.generation });
      // A manual return is never an inspector receipt. Coexisting workflows for
      // this selected case are ambiguous for publication, even if both are readable.
      const approval = manualHandoff ? undefined : projected.approval;
      const handoff = db.prepare(`SELECT CASE WHEN length(CAST(value AS BLOB)) <= 1024 THEN value END AS value
        FROM outputs WHERE case_id = ? AND stage = ?`).get(id, pilotPublicationStage);
      const publication = handoff ? publicationReceipt(handoff.value, approval) : undefined;
      const publicationHandoff = publication ? { status: publication.status, base: publication.base, candidate: publication.candidate,
        ...(publication.pullRequest ? { pullRequest: publication.pullRequest } : {}) } :
        publication === null ? { status: 'inconsistent-receipts' } : undefined;
      return { approval, publication, report: { ...heading, ...projected.report,
        ...(publicationHandoff ? { publicationHandoff } : {}), recovery: row.resumed === 1 ? 'resume-recorded' : 'no-resume-recorded' } };
    } catch (error) {
      if (error instanceof InvalidReceipt) return { approval: undefined, publication: undefined, report: { ...identity, outcome: 'inconsistent-receipts' } };
      throw error;
    } finally { db.close(); }
  });
}

/** Project one saved pilot; no initialization, queue, service calls, repair or publication. */
export function readPilotOutcome(directory: string, pilot: Pilot, project: string | undefined) {
  return readSnapshot(directory, pilot, project).report;
}

/** Internal, independently validated data from the same snapshot as the read-only projection. */
export function readPilotPublication(directory: string, pilot: Pilot, project: string) {
  const { approval, publication } = readSnapshot(directory, pilot, project);
  return { approval, publication };
}
