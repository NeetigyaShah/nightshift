import { isDeepStrictEqual } from 'node:util';
import type { Work } from './fleet-evidence.ts';
import { step } from './workflow-log.ts';
import type { RelatedPull } from './fleet-scheduler.ts';
import { defaultServices, run, type Services } from './crew.ts';
import { issueSignal } from './discovery.ts';
import { hashTriage, record, triageCredential, triageScope, validateTriageConfig } from './issue-triage-config.ts';
import { createIssueGitHub } from './issue-triage-github.ts';
import { decodeIssue, type IssueView } from './issue-triage-intake.ts';
import { historyBinding, TriageJournal } from './issue-triage-journal.ts';
import { pilotPublicationStage, readPilotOutcome, readPilotPublication } from './pilot-outcome.ts';
import { publishPilot } from './pilot-publication.ts';
import { pilotScenario } from './pilot.ts';
import { sonarIntakeReport, validateSonarIntakeConfig } from './sonar-intake-runtime.ts';
import { pilotCaseId } from './store.ts';
import type { Config } from './types.ts';

// Read the exact current issue, not a best-effort match in the paginated morning report.
export function admission(journal: TriageJournal, triage: NonNullable<Config['triage']>, issue: IssueView) {
  if (!triage.history || issue.state !== 'open' || issue.bot || issue.locked ||
      issue.labels.some(label => triage.policy.holdLabels.some(hold => hold.toLowerCase() === label.toLowerCase()))) return;
  const id = hashTriage([journal.scope, issue.number, issue.revision]);
  const row = journal.case(id);
  if (!row || row.reason !== 'reviewed' || !journal.latestCase(row)) return;
  const packet = journal.packet(row), decision = journal.reviewed(row);
  if (!packet || packet.repository.id !== triage.repositoryId || packet.issue.revision !== issue.revision ||
      packet.issue.number !== issue.number || packet.commit !== triage.commit || decision?.status !== 'recommended' ||
      decision.classification.value !== 'bug' || decision.confidence.level !== 'supported' || decision.abstention ||
      decision.binding?.packetSha256 !== hashTriage(packet)) return;
  const claim = journal.db.prepare(`SELECT canonical FROM issue_history_admission_v1
    WHERE repo_id=? AND scope=? AND case_id=? AND revision=?`).get(triage.repositoryId, journal.scope, id, row.revision);
  if (claim?.canonical !== id) return;
  const latest = journal.historyState(triage.repositoryId);
  if (latest?.state.status !== 'complete' || latest.binding !== historyBinding(triage.history)) return;
  const history = journal.caseHistory(row, latest.binding, latest.state.completed);
  if (!history || history.truncated || history.queryClipped || history.queryTermsLimited) return;
  const fresh = history.outcome === 'no-matches' && history.candidates.length === 0 && !history.review;
  if (!fresh && !(history.outcome === 'candidates' && history.review?.finding.status === 'regression')) return;
  return { id, revision: row.revision, commit: packet.commit, decision: hashTriage(decision), history: hashTriage(history) };
}

// Conclusive, reviewed non-action for the exact live issue. Retryable preflight, provider and history waits are not terminal.
const stopAbstentions: Record<string, true> = { 'insufficient-evidence': true, 'unconfirmed-classification': true, 'no-supported-recommendations': true };
// A maintainer can lift these at any time, so the case waits with its slot and scope instead of ending.
export function maintainerPause(triage: NonNullable<Config['triage']>, issue: IssueView) {
  if (issue.labels.some(label => triage.policy.holdLabels.some(hold => hold.toLowerCase() === label.toLowerCase()))) return 'maintainer-hold';
  if (issue.locked) return 'issue-locked';
}
export function conclusiveNonAction(journal: TriageJournal, triage: NonNullable<Config['triage']>, issue: IssueView): string | undefined {
  if (issue.bot) return;
  if (issue.state === 'closed') return 'issue-closed';
  if (maintainerPause(triage, issue)) return;
  const row = journal.case(hashTriage([journal.scope, issue.number, issue.revision]));
  if (!row || row.state !== 'done' || !journal.latestCase(row)) return;
  if (!row.packet) return row.reason === 'unsafe-or-oversize-input' ? row.reason : undefined;
  const packet = journal.packet(row), decision = journal.reviewed(row);
  if (!packet || !decision || packet.repository.id !== triage.repositoryId || packet.issue.revision !== issue.revision ||
      packet.issue.number !== issue.number || packet.commit !== triage.commit) return;
  if (decision.abstention) return stopAbstentions[decision.abstention] && row.reason === decision.abstention ? decision.abstention : undefined;
  if (row.reason !== 'reviewed' || decision.status !== 'recommended' || decision.confidence.level !== 'supported' ||
      decision.binding?.packetSha256 !== hashTriage(packet)) return;
  const kind = decision.classification.value;
  if (kind !== 'bug') return kind === 'undetermined' ? undefined : `non-bug-${kind}`;
  const latest = triage.history && journal.historyState(triage.repositoryId);
  if (!triage.history || !latest || latest.state.status !== 'complete' || latest.binding !== historyBinding(triage.history)) return;
  const history = journal.caseHistory(row, latest.binding, latest.state.completed);
  if (!history || history.truncated || history.queryClipped || history.queryTermsLimited) return;
  const status = history.outcome === 'candidates' ? history.review?.finding.status : undefined;
  return status === 'duplicate' || status === 'already-fixed' ? `history-${status}` : undefined;
}

type Plans = { triage: Config; pilot: Config; sonar: Config; publisher?: Config; fleet?: true;
  related?: RelatedPull[]; record?: (stage: Work) => void };
export function serialScope(plans: Plans) {
  const { triage, pilot, sonar } = plans;
  const settings = validateTriageConfig(triage), scanner = validateSonarIntakeConfig(sonar);
  const repo = pilot.repos[0], target = pilot.pilot;
  if (!target || !repo || !repo.sonarProject || pilot.publish !== false || pilot.triage || pilot.sonarIntake ||
      settings.effects.labels || settings.effects.reply || settings.history?.review !== 'report' ||
      settings.commit !== scanner.identity.sha || repo.sonarProject !== scanner.identity.project ||
      ![triage, pilot, sonar].every(c => c.repos.length === 1 && c.repos[0]?.slug === target.repo &&
        c.repos[0].path === repo.path && c.stateDir === pilot.stateDir)) throw new Error('Serial case scope mismatch');
  return { settings, scanner, repo, target, project: repo.sonarProject, id: pilotCaseId(target.repo, target.issue) };
}

/** One scheduler tick. Each existing Omega workflow owns its own durable progress.
 * Only an explicitly configured shift can hand a verified result to the separate publisher. */
export async function runSerialCase(plans: Plans, assertConfig: () => Promise<void>, fixture?: {
  tick: (config: Config) => Promise<void>; issue: () => Promise<unknown>; services: Services;
}) {
  const { settings, scanner, repo, target, project, id } = serialScope(plans);
  const triagePorts = { assertPolicy: assertConfig, ...(plans.fleet ? { targetIssue: target.issue } : {}) };
  const tick = fixture?.tick ?? ((config: Config) => run(config, { once: true, triagePorts }));
  await assertConfig();
  plans.record?.('triage-start');
  await tick(plans.triage);
  plans.record?.('triage-complete');
  const journal = new TriageJournal(plans.pilot.stateDir, triageScope(plans.triage, settings), !!fixture);
  const { store } = journal;
  try {
    const read = fixture?.issue ?? (async () => createIssueGitHub(repo.slug, settings, triageCredential(settings.app, process.env)).issue(target.issue));
    const seen: { issue?: IssueView } = {};
    const current = async () => {
      await assertConfig();
      const raw = record(await read());
      const issue = decodeIssue(raw, repo.slug, settings);
      seen.issue = issue?.number === target.issue ? issue : undefined;
      if (!raw || !issue || !seen.issue) return;
      const receipt = admission(journal, settings, issue);
      if (receipt) return { receipt, signal: issueSignal(repo, raw) };
    };
    const selected = await current();
    if (!selected) {
      // Fleet frees its slot only when nothing was published or is underway for this case.
      const idle = !store.state(id) && !store.output(id, 'serial-sonar') && !store.output(id, 'serial-finding') &&
        !store.output(id, pilotPublicationStage);
      const reason = plans.fleet && idle && seen.issue ? conclusiveNonAction(journal, settings, seen.issue) : undefined;
      if (reason === 'history-duplicate') plans.record?.('duplicate');
      else if (reason === 'history-already-fixed') plans.record?.('already-fixed');
      else if (reason === 'issue-closed') plans.record?.(reason);
      else if (!reason) plans.record?.((seen.issue && maintainerPause(settings, seen.issue)) ?? 'history-held');
      step('serial-admission', reason ? 'skipped' : 'waiting', target.issue);
      return reason ? { status: 'no-repair', reason, caseId: id } : { status: 'held', reason: 'triage-or-history-not-admitted' };
    }
    plans.record?.('history-admitted');
    step('serial-admission', 'completed', target.issue);
    const binding = { scope: scanner.key, ...selected.receipt };
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = store.output(id, 'serial-sonar');
      if ((prior && !isDeepStrictEqual(prior, binding)) || (!prior && store.state(id)) ||
          (store.output(id, pilotPublicationStage) && (!plans.publisher || store.state(id)?.status !== 'done'))) {
        store.db.exec('ROLLBACK');
        return { status: 'held', reason: 'case-already-bound-or-handed-off' };
      }
      store.inbox(selected.signal, true);
      if (!isDeepStrictEqual(store.signal(id), selected.signal)) throw new Error('Serial case source changed');
      if (!prior) store.save(id, 'serial-sonar', binding);
      store.db.exec('COMMIT');
    } catch (error) { store.db.exec('ROLLBACK'); throw error; }
    await assertConfig();
    plans.record?.('sonar-start');
    await tick(plans.sonar);
    const scan = sonarIntakeReport(plans.sonar);
    if (scan.caseLink?.canonicalCase !== id || scan.caseLink.issueNumber !== target.issue || !scan.coverage.confirmed || !scan.selected) {
      return { status: 'held', reason: scan.caseLinkRefusal ?? scan.reason, caseId: id, signalId: selected.signal.id, scan };
    }
    plans.record?.('sonar-linked');
    const finding = { key: scan.selected.key, version: scan.selected.version, ref: scan.selected.ref,
      line: scan.selected.line, path: scan.identity.path, rule: scan.identity.rule };
    const previous = store.output(id, 'serial-finding');
    if (previous && !isDeepStrictEqual(previous, finding)) throw new Error('Serial finding changed');
    if (!previous) store.save(id, 'serial-finding', finding);
    const verify = async () => {
      if (!isDeepStrictEqual(await current(), selected)) throw new Error('Serial issue or history changed');
      const latest = sonarIntakeReport(plans.sonar);
      if (latest.caseLink?.canonicalCase !== id || latest.identity.analysisId !== scan.identity.analysisId ||
          !latest.coverage.confirmed || !isDeepStrictEqual(latest.selected, scan.selected)) throw new Error('Serial finding changed');
    };
    const services = fixture?.services ?? defaultServices;
    if (store.state(id)?.status !== 'done') {
      plans.record?.('repair-start');
      await run(plans.pilot, { once: true, store, serialBinding: binding, services: { ...services,
        discover: async () => ({ signals: [selected.signal], errors: [] }),
        async history(...args) {
          const found = await services.history(...args);
          // Share confirmed dispositions, never another issue's private transcript or authority.
          for (const prior of plans.related ?? []) {
            const url = `https://github.com/${repo.slug}/pull/${prior.number}`;
            if (!found.related.some(row => row.url === url)) found.related.push({ number: prior.number, type: 'pull',
              state: prior.status, title: `NightCrew work on issue #${prior.issue}`, body: '', url });
          }
          return found;
        },
        preflightPilot: async (config, repo) => {
          await verify();
          const scenario = pilotScenario(await services.preflightPilot(config, repo));
          if (scenario.base !== settings.commit) throw new Error('Serial baseline changed');
          return scenario;
        },
        repair: async (...args) => { await verify(); return services.repair(...args); },
      } });
    }
    const pilot = readPilotOutcome(plans.pilot.stateDir, target, repo.sonarProject);
    if (pilot.outcome === 'local-inspection-recorded') plans.record?.('inspection-complete');
    if (plans.publisher && pilot.outcome === 'local-inspection-recorded') {
      const { approval } = readPilotPublication(plans.pilot.stateDir, target, project);
      if (!approval || approval.caseId !== id || approval.repair.base !== settings.commit) {
        return { status: 'held', reason: 'publication-approval-unavailable', pilot, scan };
      }
      plans.record?.('publication-start');
      const publication = await publishPilot(plans.pilot, plans.publisher,
        { base: settings.commit, candidate: approval.repair.sha }, { assertConfig: verify, preapprovedPatch: true });
      return { status: publication.status, publication, pilot: readPilotOutcome(plans.pilot.stateDir, target, repo.sonarProject), scan };
    }
    return { status: pilot.outcome, pilot, scan: sonarIntakeReport(plans.sonar) };
  } finally { journal.close(); }
}
