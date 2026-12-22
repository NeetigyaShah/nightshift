import { isDeepStrictEqual } from 'node:util';
import { defaultServices, run, type Services } from './crew.ts';
import { issueSignal } from './discovery.ts';
import { hashTriage, record, triageScope, validateTriageConfig } from './issue-triage-config.ts';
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

type Plans = { triage: Config; pilot: Config; sonar: Config; publisher?: Config };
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
  const tick = fixture?.tick ?? ((config: Config) => run(config, { once: true, triagePorts: { assertPolicy: assertConfig } }));
  await assertConfig();
  await tick(plans.triage);
  const journal = new TriageJournal(plans.pilot.stateDir, triageScope(plans.triage, settings), !!fixture);
  const { store } = journal;
  try {
    const read = fixture?.issue ?? (async () => createIssueGitHub(repo.slug, settings, process.env.NIGHTCREW_TRIAGE_APP_KEY).issue(target.issue));
    const current = async () => {
      await assertConfig();
      const raw = record(await read());
      const issue = decodeIssue(raw, repo.slug, settings);
      if (!raw || issue?.number !== target.issue) return;
      const receipt = admission(journal, settings, issue);
      if (receipt) return { receipt, signal: issueSignal(repo, raw) };
    };
    const selected = await current();
    if (!selected) return { status: 'held', reason: 'triage-or-history-not-admitted' };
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
    await tick(plans.sonar);
    const scan = sonarIntakeReport(plans.sonar);
    if (scan.caseLink?.canonicalCase !== id || scan.caseLink.issueNumber !== target.issue || !scan.coverage.confirmed || !scan.selected) {
      return { status: 'held', reason: scan.caseLinkRefusal ?? scan.reason, caseId: id, signalId: selected.signal.id, scan };
    }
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
      await run(plans.pilot, { once: true, store, serialBinding: binding, services: { ...services,
        discover: async () => ({ signals: [selected.signal], errors: [] }),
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
    if (plans.publisher && pilot.outcome === 'local-inspection-recorded') {
      const { approval } = readPilotPublication(plans.pilot.stateDir, target, project);
      if (!approval || approval.caseId !== id || approval.repair.base !== settings.commit) {
        return { status: 'held', reason: 'publication-approval-unavailable', pilot, scan };
      }
      const publication = await publishPilot(plans.pilot, plans.publisher,
        { base: settings.commit, candidate: approval.repair.sha }, { assertConfig: verify, preapprovedPatch: true });
      return { status: publication.status, publication, pilot: readPilotOutcome(plans.pilot.stateDir, target, repo.sonarProject), scan };
    }
    return { status: pilot.outcome, pilot, scan: sonarIntakeReport(plans.sonar) };
  } finally { journal.close(); }
}
