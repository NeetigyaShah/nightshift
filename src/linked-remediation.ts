import { isDeepStrictEqual } from 'node:util';
import { hashTriage } from './issue-triage-config.ts';
import { assessSonarIssueLink, type AdmissionSnapshot } from './sonar-admission-evidence.ts';
import type { SonarCaseEvidence } from './sonar-case-admission.ts';
import { pilotCaseId, type Store } from './store.ts';
import type { Config, Pilot } from './types.ts';

// Absence of a link and an invalid link are deliberately different: never downgrade
// a linked repair to an ordinary issue when its scanner or case evidence disappears.
export function linkedRemediation(store: Store, config: Config, pilot: Pilot, base: string) {
  const id = pilotCaseId(pilot.repo, pilot.issue);
  const required = store.output<{ scope: string }>(id, 'serial-sonar');
  const db = store.db;
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sonar_case_link'").get();
  const row = table && db.prepare('SELECT * FROM sonar_case_link WHERE case_id=?').get(id);
  if (!row && !required) return;
  const fail = (): never => { throw new Error('Sonar link missing, stale or inconsistent'); };
  if (!row || typeof row.receipt !== 'string' || typeof row.finding_ref !== 'string') return fail();
  const url = new URL(config.sonarUrl!);
  const instance = hashTriage([url.origin, url.pathname.replace(/\/$/, '')]);
  const project = config.repos[0]!.sonarProject!;
  const { expected, refs } = JSON.parse(row.receipt) as { expected: AdmissionSnapshot; refs: string[] };
  const review = { verdict: 'same-cause' as const, snapshot: expected, issueSourceRef: refs[0]!, findingSourceRef: refs[1]!, causeRef: refs[2]! };
  if (assessSonarIssueLink(expected, expected, review, 'same-case').status !== 'link-eligible' ||
      row.instance !== instance || row.project !== project || row.issue_id !== expected.issue.id ||
      row.finding_key !== expected.finding.id || row.finding_ref !== refs[1] || expected.canonicalCase !== id ||
      expected.repository !== pilot.repo || expected.base !== base || expected.generation !== Number(store.state(id)?.generation) + 1) return fail();
  const reports = db.prepare(`SELECT scope, report FROM sonar_intake WHERE json_extract(report,'$.caseLink.canonicalCase')=? LIMIT 2`).all(id);
  if (reports.length !== 1 || (required && required.scope !== reports[0]!.scope)) return fail();
  const report = JSON.parse(String(reports[0]!.report));
  const { identity, selected } = report;
  if (report.coverage?.confirmed !== true || report.caseLinkRefusal || report.caseLink.issueNumber !== pilot.issue ||
      identity.instance !== instance || identity.project !== project || identity.repository !== pilot.repo || identity.sha !== base ||
      identity.analysisId !== expected.finding.analysis || selected?.key !== expected.finding.id ||
      selected.version !== expected.finding.version || selected.ref !== row.finding_ref) return fail();
  return { pin: { repository: pilot.repo, base, instance, project, finding: expected.finding, sourceRef: row.finding_ref },
    review, branch: identity.branch as string, rule: identity.rule as string, path: identity.path as string };
}

export async function confirmLinkedCase(link: NonNullable<ReturnType<typeof linkedRemediation>>, reader: SonarCaseEvidence,
    issue: number, signalId: string) {
  const { review, pin } = link;
  const current = await reader.readCase(pin);
  const verdict = await reader.reviewSameCause(review.snapshot, { issueSourceRef: review.issueSourceRef, findingSourceRef: pin.sourceRef });
  if (current?.canonicalCase !== review.snapshot.canonicalCase || current.issueNumber !== issue || current.caseSignalId !== signalId ||
      current.generation + 1 !== review.snapshot.generation || current.issueSourceRef !== review.issueSourceRef ||
      !isDeepStrictEqual(current.issue, review.snapshot.issue) || !isDeepStrictEqual(verdict, review)) {
    throw new Error('Linked issue or cause review changed');
  }
}
