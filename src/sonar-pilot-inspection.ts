import { readPilotOutcome } from './pilot-outcome.ts';
import { pilotVersion } from './pilot.ts';
import { pilotCaseId } from './store.ts';

/** Read an existing approved pilot's independent observation. This is never a publish capability. */
export function linkedPilotInspection(directory: string, project: string,
  link: { repository: string; issue: number; caseId: string; base: string }) {
  const pilot = { repo: link.repository, issue: link.issue };
  if (pilotCaseId(pilot.repo, pilot.issue) !== link.caseId) return { status: 'pilot-case-mismatch' as const };
  const outcome = readPilotOutcome(directory, pilot, project);
  if (outcome.outcome !== 'local-inspection-recorded' || !('proofVersion' in outcome) ||
      outcome.proofVersion !== pilotVersion) return { status: 'pilot-inspection-unavailable' as const };
  const { before, after } = outcome;
  if (outcome.baseline.base !== link.base || before?.sha !== link.base || after?.outcome !== 'passed')
    return { status: 'pilot-inspection-mismatch' as const };
  return { status: 'local-inspection-recorded' as const, base: link.base, candidate: after.sha,
    ...('publicationHandoff' in outcome && outcome.publicationHandoff ? { publication: outcome.publicationHandoff } : {}) };
}
