import { createHash } from 'node:crypto';
import { assessSonarIssueLink, type AdmissionDecision, type AdmissionSnapshot, type CauseReview } from './sonar-admission-evidence.ts';
import { pilotPublicationStage } from './pilot-outcome.ts';
import { pilotCaseId, type Store } from './store.ts';
import type { Signal } from './types.ts';
import { step } from './workflow-log.ts';

type Sources = Readonly<{ issueSourceRef: string; findingSourceRef: string }>;
type FindingPin = Readonly<{ repository: string; base: string; instance: string; project: string;
  finding: AdmissionSnapshot['finding']; sourceRef: string }>;
type CaseObservation = Readonly<Pick<AdmissionSnapshot, 'repository' | 'base' | 'canonicalCase' | 'issue'> & {
  generation: number; // Raw Store generation, starting at zero.
  issueNumber: number;
  caseSignalId: string;
  issueSourceRef: string;
}>;

/** Trusted readers and independent review of one case. Read-only: no mutations or dispatch. */
export type SonarCaseEvidence = Readonly<{
  readCase: (pin: FindingPin) => Promise<CaseObservation | undefined>;
  reviewSameCause: (snapshot: AdmissionSnapshot, sources: Sources) => Promise<CauseReview | undefined>;
}>;

export type CaseLink = Readonly<{ canonicalCase: string; issueNumber: number }>;
export type CaseLinkRefusal = Exclude<AdmissionDecision, { status: 'link-eligible' }>['reason'] |
  'canonical-case-unverified' | 'source-ref-mismatch' | 'case-published';
type Refusal = { reason: CaseLinkRefusal };
type Reviewed = { pin: FindingPin; target: CaseObservation; caseFingerprint: string;
  receipt: Extract<AdmissionDecision, { status: 'link-eligible' }>['receipt'] };

function pilotFingerprint(store: Store, target: CaseObservation): string | undefined {
  const { repository, canonicalCase, generation, issueNumber, caseSignalId, base } = target;
  if (typeof repository !== 'string' || !Number.isSafeInteger(issueNumber) || issueNumber < 1 ||
      canonicalCase !== pilotCaseId(repository, issueNumber) || typeof caseSignalId !== 'string' || !caseSignalId) return;
  const row = store.db.prepare('SELECT repo, generation, signal FROM cases WHERE id=?').get(canonicalCase);
  if (typeof row?.repo !== 'string' || row.repo.toLowerCase() !== repository.toLowerCase() ||
      row.generation !== generation || typeof row.signal !== 'string') return;
  let signal: Partial<Signal> | null;
  try { signal = JSON.parse(row.signal) as Partial<Signal> | null; } catch { return; }
  if (signal?.kind !== 'issue' || typeof signal.repo !== 'string' || signal.repo.toLowerCase() !== repository.toLowerCase() ||
      signal.issue !== issueNumber || signal.id !== caseSignalId || (signal.base !== undefined && signal.base !== base)) return;
  return createHash('sha256').update(row.signal).digest('hex');
}

function snapshot(target: CaseObservation, pin: FindingPin): AdmissionSnapshot {
  return { repository: target.repository, base: target.base, canonicalCase: target.canonicalCase,
    generation: target.generation + 1, issue: target.issue, finding: pin.finding };
}

async function readEvidence<T>(read: () => Promise<T>): Promise<T | undefined> {
  try { return structuredClone(await read()); } catch { return undefined; }
}

export async function reviewSonarCase(store: Store, pin: FindingPin, evidence: SonarCaseEvidence,
  recheckFinding: () => Promise<void>): Promise<Refusal | Reviewed> {
  step('sonar-case-read', 'started');
  const target = await readEvidence(() => evidence.readCase(structuredClone(pin)));
  if (!target || target.repository !== pin.repository || target.base !== pin.base) {
    step('sonar-case-read', 'blocked');
    return { reason: target ? 'snapshot-changed' : 'evidence-unavailable' };
  }
  step('sonar-case-read', 'completed');
  step('sonar-case-canonical-check', 'started');
  const caseFingerprint = pilotFingerprint(store, target);
  if (!caseFingerprint) { step('sonar-case-canonical-check', 'blocked'); return { reason: 'canonical-case-unverified' }; }
  // The pilot row matched, so the issue number is verified from here on.
  const issue = target.issueNumber;
  step('sonar-case-canonical-check', 'completed', issue);

  const expected = snapshot(target, pin);
  const sources = { issueSourceRef: target.issueSourceRef, findingSourceRef: pin.sourceRef };
  step('sonar-case-cause-review', 'started', issue);
  const review = await readEvidence(() => evidence.reviewSameCause(structuredClone(expected), { ...sources }));
  if (!review) { step('sonar-case-cause-review', 'blocked', issue); return { reason: 'evidence-unavailable' }; }
  step('sonar-case-cause-review', 'completed', issue);
  // Recheck Sonar after the review, then re-read the current case from the independent reader.
  step('sonar-case-refresh', 'started', issue);
  try { await recheckFinding(); } catch (error) { step('sonar-case-refresh', 'failed', issue); throw error; }
  const current = await readEvidence(() => evidence.readCase(structuredClone(pin)));
  if (!current) { step('sonar-case-refresh', 'blocked', issue); return { reason: 'evidence-unavailable' }; }
  step('sonar-case-refresh', 'completed', issue);
  step('sonar-case-admission', 'started', issue);
  const refuse = (reason: CaseLinkRefusal): Refusal => { step('sonar-case-admission', 'blocked', issue); return { reason }; };
  const decision = assessSonarIssueLink(expected, snapshot(current, pin), review, 'same-case');
  if (decision.status !== 'link-eligible') return refuse(decision.reason);
  if (current.issueNumber !== target.issueNumber || current.caseSignalId !== target.caseSignalId) return refuse('snapshot-changed');
  if (current.issueSourceRef !== sources.issueSourceRef || review.issueSourceRef !== sources.issueSourceRef ||
      review.findingSourceRef !== sources.findingSourceRef) return refuse('source-ref-mismatch');
  step('sonar-case-admission', 'completed', issue);
  return { pin, target, caseFingerprint, receipt: decision.receipt };
}

type Receipt = Reviewed['receipt'];
/** Undefined: changed or rolled back. True: same proof with a higher order, to be stored. False: identical. */
function unchangedReceipt(stored: unknown, next: Receipt): boolean | undefined {
  let prior: Receipt;
  try { prior = JSON.parse(String(stored)) as Receipt; } catch { return undefined; }
  const orders = (r: Receipt) => [r?.expected?.finding?.order, r?.expected?.issue?.order];
  const [pf, pi] = orders(prior), [nf, ni] = orders(next);
  if (![pf, pi, nf, ni].every(Number.isSafeInteger) || nf < pf || ni < pi) return undefined;
  const bare = (r: Receipt) => JSON.stringify({ ...r, expected: { ...r.expected,
    finding: { ...r.expected.finding, order: 0 }, issue: { ...r.expected.issue, order: 0 } } });
  if (bare(prior) !== bare(next)) return undefined;
  return nf > pf || ni > pi;
}

export function saveSonarCaseLink(store: Store, scope: string, generation: number, checkpoint: string,
  reviewed: Reviewed, report: (link: CaseLink | null, refusal: CaseLinkRefusal | null) => unknown): void {
  const { pin, target, caseFingerprint, receipt } = reviewed;
  const db = store.db;
  const issue = target.issueNumber;
  step('sonar-case-link', 'started', issue);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('SELECT generation FROM sonar_intake WHERE scope=?').get(scope)?.generation !== generation) {
      db.exec('ROLLBACK');
      step('sonar-case-link', 'skipped', issue);
      return;
    }
    let link: CaseLink | null = null;
    let refusal: CaseLinkRefusal | null = null;
    // No evidence call or await inside the transaction. Fence the actual case row and
    // the intake predecessor before inserting an association or replacing its report.
    if (pilotFingerprint(store, target) !== caseFingerprint) refusal = 'snapshot-changed';
    else {
      db.exec(`CREATE TABLE IF NOT EXISTS sonar_case_link (
        instance TEXT NOT NULL, project TEXT NOT NULL, finding_key TEXT NOT NULL, finding_ref TEXT NOT NULL,
        case_id TEXT NOT NULL UNIQUE REFERENCES cases(id), issue_id TEXT NOT NULL UNIQUE, receipt TEXT NOT NULL,
        PRIMARY KEY(instance, project, finding_key));`);
      const identity = [pin.instance, pin.project, pin.finding.id] as const;
      const inserted = db.prepare(`INSERT INTO sonar_case_link(instance, project, finding_key, finding_ref, case_id, issue_id, receipt)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
        .run(...identity, pin.sourceRef, target.canonicalCase, target.issue.id, JSON.stringify(receipt)).changes;
      if (!inserted) {
        const prior = db.prepare('SELECT case_id, issue_id, finding_ref, receipt FROM sonar_case_link WHERE instance=? AND project=? AND finding_key=?')
          .get(...identity);
        if (prior?.case_id !== target.canonicalCase || prior.issue_id !== target.issue.id) refusal = 'case-contested';
        // Only an unchanged durable pin survives restart. A changed analysis, finding or issue
        // version must never revive the earlier association. Observation orders only move up.
        else if (prior.finding_ref !== pin.sourceRef) refusal = 'snapshot-changed';
        else {
          const kept = unchangedReceipt(prior.receipt, receipt);
          if (kept === undefined) refusal = 'snapshot-changed';
          // Once publication began the stored pin is frozen; a newer order is not written over it.
          else if (kept && !db.prepare('SELECT 1 FROM outputs WHERE case_id=? AND stage=?').get(target.canonicalCase, pilotPublicationStage))
            db.prepare('UPDATE sonar_case_link SET receipt=? WHERE instance=? AND project=? AND finding_key=?')
            .run(JSON.stringify(receipt), ...identity);
        }
      } else if (db.prepare('SELECT 1 FROM outputs WHERE case_id=? AND stage=?').get(target.canonicalCase, pilotPublicationStage)) {
        // Publication already began for this case: a new association would arrive too late to
        // be reviewed. Undo only our insert; the surrounding transaction holds the write lock.
        db.prepare('DELETE FROM sonar_case_link WHERE instance=? AND project=? AND finding_key=?').run(...identity);
        refusal = 'case-published';
      }
      if (!refusal) link = { canonicalCase: target.canonicalCase, issueNumber: target.issueNumber };
    }
    const saved = store.saveSonarIntake(scope, generation, checkpoint, report(link, refusal));
    db.exec(saved ? 'COMMIT' : 'ROLLBACK');
    step('sonar-case-link', !saved ? 'skipped' : link ? 'completed' : 'blocked', issue);
  } catch (error) { db.exec('ROLLBACK'); step('sonar-case-link', 'failed', issue); throw error; }
}
