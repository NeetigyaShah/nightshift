/**
 * Issue #4C, offline seam: assess whether an existing issue case and an
 * eligible Sonar finding can be linked. This is not a journal, dispatcher,
 * verifier or authorization. Callers must independently verify provenance.
 */
type FindingObservation = Readonly<{
  id: string; analysis: string; version: string; state: 'open' | 'ineligible'; order: number;
}>;
type IssueObservation = Readonly<{ id: string; version: string; open: boolean; order: number }>;
export type AdmissionSnapshot = Readonly<{
  repository: string; base: string; canonicalCase: string; generation: number;
  issue: IssueObservation; finding: FindingObservation;
}>;
export type CauseReview = Readonly<{
  verdict: 'same-cause' | 'different-cause' | 'uncertain' | 'unavailable';
  snapshot: AdmissionSnapshot;
  issueSourceRef: string; findingSourceRef: string; causeRef: string;
}>;
type Hold = 'malformed-evidence' | 'snapshot-changed' | 'stale-observation' | 'ineligible'
  | 'evidence-unavailable' | 'weak-evidence' | 'different-cause' | 'case-contested';
export type AdmissionDecision = Readonly<
  { status: 'hold' | 'retry' | 'skip'; reason: Hold } |
  { status: 'link-eligible'; receipt: { expected: AdmissionSnapshot; refs: readonly string[] } }
>;
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/u.test(v) && !/[\r\n]/u.test(v);
const nonzeroHex = (v: unknown, n: number): v is string => typeof v === 'string' && v.length === n &&
  !/[^a-f0-9]/u.test(v) && v !== '0'.repeat(n);
const sequence = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const ref = (v: unknown): v is string => typeof v === 'string' && v.startsWith('sha256:') && nonzeroHex(v.slice(7), 64);
function snapshot(v: unknown): AdmissionSnapshot | undefined {
  if (!object(v)) return undefined;
  const { repository, base, canonicalCase, generation, issue, finding } = v;
  if (typeof repository !== 'string' || repository.length > 160 || repository.split('/').length !== 2 ||
      !repository.split('/').every(p => id(p) && p !== '.' && p !== '..') || !nonzeroHex(base, 40) ||
      !id(canonicalCase) || !sequence(generation) || !object(issue) || !object(finding) ||
      !id(issue.id) || !nonzeroHex(issue.version, 64) || typeof issue.open !== 'boolean' || !sequence(issue.order) ||
      !id(finding.id) || !id(finding.analysis) || !nonzeroHex(finding.version, 64) ||
      (finding.state !== 'open' && finding.state !== 'ineligible') || !sequence(finding.order)) return undefined;
  return { repository, base, canonicalCase, generation, issue: { id: issue.id, version: issue.version,
    open: issue.open, order: issue.order }, finding: { id: finding.id, analysis: finding.analysis,
    version: finding.version, state: finding.state, order: finding.order } };
}

/**
 * As in NightCrew's existing history admission, do slow review outside the
 * write transaction. Compare the captured and current snapshots *inside* the
 * owning journal's fenced transaction before attaching anything. Issue and
 * finding observation order survive content reverting to its old digest.
 * roboOMP's evidence-first approach informs the separate source and cause
 * references; a similar title, rule, or location isn't independent proof.
 */
export function assessSonarIssueLink(pinned: unknown, observed: unknown, comparison: unknown,
  ownership: 'unclaimed' | 'same-case' | 'contested' | 'unknown'): AdmissionDecision {
  const expected = snapshot(pinned), current = snapshot(observed);
  if (!expected || !current) return { status: 'hold', reason: 'malformed-evidence' };
  if (current.repository !== expected.repository || current.base !== expected.base ||
      current.canonicalCase !== expected.canonicalCase || current.issue.id !== expected.issue.id ||
      current.finding.id !== expected.finding.id) return { status: 'hold', reason: 'snapshot-changed' };
  if (current.generation < expected.generation || current.issue.order < expected.issue.order ||
      current.finding.order < expected.finding.order) return { status: 'hold', reason: 'stale-observation' };
  if (!expected.issue.open || !current.issue.open || expected.finding.state !== 'open' ||
      current.finding.state !== 'open') return { status: 'skip', reason: 'ineligible' };
  if (JSON.stringify(expected) !== JSON.stringify(current)) return { status: 'hold', reason: 'snapshot-changed' };
  if (ownership === 'contested') return { status: 'hold', reason: 'case-contested' };
  if (ownership !== 'unclaimed' && ownership !== 'same-case') return { status: 'retry', reason: 'evidence-unavailable' };
  if (!object(comparison)) return { status: 'hold', reason: 'malformed-evidence' };
  const reviewed = snapshot(comparison.snapshot);
  if (!reviewed || JSON.stringify(reviewed) !== JSON.stringify(expected)) return { status: 'hold', reason: 'snapshot-changed' };
  if (comparison.verdict === 'unavailable') return { status: 'retry', reason: 'evidence-unavailable' };
  if (comparison.verdict === 'different-cause') return { status: 'skip', reason: 'different-cause' };
  const { issueSourceRef, findingSourceRef, causeRef } = comparison;
  if (comparison.verdict !== 'same-cause' || !ref(issueSourceRef) || !ref(findingSourceRef) || !ref(causeRef) ||
      new Set([issueSourceRef, findingSourceRef, causeRef]).size !== 3) return { status: 'hold', reason: 'weak-evidence' };
  return { status: 'link-eligible', receipt: { expected, refs: [issueSourceRef, findingSourceRef, causeRef] } };
}
