import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, createWorkQueue, createWorkQueueSqliteEventStore, defineWorkflow, inputStep, outputStep, tool, toolStep, type AgentWorkflowStreamEvent, type JsonValue, type WorkQueue } from '@future-agi/omega-core';
import { isAbsolute, join, relative } from 'node:path';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { discover, history } from './discovery.ts';
import { assess, preflightPilot, repair, verify } from './repair.ts';
import { admittedBaseline, observation, pilotDisposition, pilotEvidenceRef, pilotEvidenceText, pilotScenario, pilotVerificationEvidence, pilotVersion, pilotWorkflow, repairRounds, type PilotAssessment, type PilotVerification } from './pilot.ts';
import { publish, publishingActor } from './publisher.ts';
import { Store, pilotCaseId } from './store.ts';
import { step, type StepName } from './workflow-log.ts';
import { isDeepStrictEqual } from 'node:util';
import { buildCaseContext, type CaseContext } from './case-history.ts';
import { runIssueTriage, type TriagePorts } from './issue-triage-runtime.ts';
import { runSonarIntake, type SonarIntakePorts } from './sonar-intake-runtime.ts';
import type { Assessment, Config, History, PublishResult, Repair, RepoConfig, Signal, Verification } from './types.ts';

export const defaultServices = { discover, history, assess, repair, verify, publish, preflightPilot };
export type Services = Omit<typeof defaultServices, 'preflightPilot'> & {
  // Validate broker/fixture preflight output at the workflow boundary.
  preflightPilot: (config: Config, repo: RepoConfig) => Promise<unknown>;
};
const visibility = 120_000;
// Durable output names map to fixed trace names; repair attempts share one name and are told apart by order.
function stageStep(name: string): StepName {
  if (name === 'history') return 'case-history';
  if (name === 'assessment') return 'case-assessment';
  if (name === 'repair') return 'case-repair';
  if (name === 'verification') return 'case-verification';
  if (name === 'publication') return 'case-handover';
  if (name.startsWith('repair-')) return 'case-repair-attempt';
  return 'case-verification-attempt';
}
async function vortexStatus(file: string, target: string, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Trusted Vortex status unavailable or invalid'));
    const child = spawn(file, ['--cd', target, 'vortex', 'status', '--json'], { cwd: homedir(), shell: false, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    let size = 0;
    let invalid = false;
    const timer = setTimeout(() => { invalid = true; child.kill(); fail(); }, 30_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > 64 * 1024) { invalid = true; child.kill(); fail(); }
      else output += chunk;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) { invalid = true; child.kill(); fail(); }
    });
    child.once('error', () => { clearTimeout(timer); fail(); });
    child.once('close', code => {
      clearTimeout(timer);
      if (invalid || code !== 0) { fail(); return; }
      try {
        const receipt = JSON.parse(output);
        const data = receipt?.data;
        if (receipt?.schema !== 1 || receipt.command !== 'vortex.status' || !data || data.phase !== 'ready' || !Array.isArray(data.available_tools) || !data.available_tools.includes('vortex_analyze_changes')) throw new Error();
        resolve(data);
      } catch { fail(); }
    });
  });
}
export async function readiness(config: Config): Promise<void> {
  if (!config.publish) return;
  if (!config.tirion || !isAbsolute(config.tirion) || !config.scan || !isAbsolute(config.scan.file) || !config.sonarUrl || !config.repos.length || config.repos.some(repo => !repo.sonarProject || !isAbsolute(repo.path))) throw new Error('Publishing requires absolute trusted worker/scanner and a bound Sonar project for every repository');
  for (const key of ['GH_TOKEN', 'SONAR_TOKEN']) {
    if (!process.env[key]?.trim() || /[\r\n]/.test(process.env[key]!)) throw new Error('Publishing credentials and login must be pre-provisioned');
  }
  if (!publishingActor(process.env)) throw new Error('Publishing credentials and login must be pre-provisioned');
  const sonar = new URL(config.sonarUrl);
  if (sonar.protocol !== 'https:' || sonar.username || sonar.password || sonar.search || sonar.hash) throw new Error('Trusted HTTPS Sonar URL required');
  const worker = await realpath(config.tirion);
  const scanner = await realpath(config.scan.file);
  if (/(?:^|[\\/])(?:node|nodejs|npm|npx|python[\d.]*|ruby|bash|sh|cmd|powershell|pwsh)(?:\.exe)?$/i.test(scanner)) throw new Error('General interpreter scanner rejected');
  const roots = await Promise.all(config.repos.map(repo => realpath(repo.path)));
  for (const root of roots) for (const executable of [worker, scanner]) {
    const path = relative(root, executable);
    if (!path || (!path.startsWith('..') && !isAbsolute(path))) throw new Error('Repository-owned readiness executable rejected');
  }
  const baseEnv: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'TIRION_HOME', 'SystemRoot']) if (process.env[key]) baseEnv[key] = process.env[key];
  for (const [index, repo] of config.repos.entries()) {
    const target = roots[index]!;
    // Saved protected user status is authoritative only when it identifies this project.
    const saved = await vortexStatus(worker, target, baseEnv);
    const identity = saved.project_key ?? saved.projectKey ?? saved.project;
    const key = typeof identity === 'object' && identity !== null ? (identity as Record<string, unknown>).key : identity;
    if (key !== undefined && key !== repo.sonarProject) throw new Error('Vortex project mismatch');
    if (key === repo.sonarProject) continue;
    // No saved binding: explicitly select the documented noninteractive connection.
    const env = { ...baseEnv, TIRION_VORTEX_PROJECT: repo.sonarProject, TIRION_VORTEX_TOKEN: process.env.SONAR_TOKEN };
    const connection: NodeJS.ProcessEnv = env;
    if (['https://sonarcloud.io', 'https://sonarqube.us'].includes(sonar.origin) && sonar.pathname.replace(/\/$/, '') === '') {
      if (!process.env.TIRION_VORTEX_ORGANIZATION?.trim()) throw new Error('Vortex Cloud organization required');
      connection.TIRION_VORTEX_CLOUD = sonar.hostname === 'sonarcloud.io' ? 'eu' : 'us';
      connection.TIRION_VORTEX_ORGANIZATION = process.env.TIRION_VORTEX_ORGANIZATION;
    } else connection.TIRION_VORTEX_SERVER_URL = sonar.toString().replace(/\/$/, '');
    const bound = await vortexStatus(worker, target, connection);
    const boundIdentity = bound.project_key ?? bound.projectKey ?? bound.project;
    const boundKey = typeof boundIdentity === 'object' && boundIdentity !== null ? (boundIdentity as Record<string, unknown>).key : boundIdentity;
    if (boundKey !== undefined && boundKey !== repo.sonarProject) throw new Error('Vortex project mismatch');
  }
}
function assessment(value: Assessment): Assessment {
  if (!value || !['repair', 'duplicate', 'already-fixed', 'report-only'].includes(value.disposition) || typeof value.reason !== 'string' || !Array.isArray(value.allowedPaths) || value.allowedPaths.some(path => typeof path !== 'string') || !Array.isArray(value.evidence)) throw new Error('Invalid assessment');
  if (value.canonicalIssue !== undefined && (!Number.isSafeInteger(value.canonicalIssue) || value.canonicalIssue <= 0)) throw new Error('Invalid canonical issue');
  return value;
}
export async function run(config: Config, options: { once?: boolean; services?: Services; store?: Store; queue?: WorkQueue; triagePorts?: TriagePorts; sonarIntakePorts?: SonarIntakePorts; serialBinding?: { scope: string } } = {}): Promise<void> {
  if (config.sonarIntake !== undefined) return runSonarIntake(config, options.once === true, options.sonarIntakePorts);
  if (config.triage !== undefined) {
    if (config.pilot) throw new Error('Pilot and triage must use separate runs');
    return runIssueTriage(config, options.once === true, options.triagePorts);
  }
  const services = options.services ?? defaultServices;
  const pilot = config.pilot;
  const pilotRepo = pilot && config.repos.find(repo => repo.slug.toLowerCase() === pilot.repo.toLowerCase());
  let approved: ReturnType<typeof pilotScenario> | undefined;
  if (pilot) {
    if (config.publish === true || !pilotRepo || !Number.isSafeInteger(pilot.issue) || pilot.issue < 1 ||
        (pilotRepo.enabled && !pilotRepo.enabled.includes('issue'))) throw new Error('Invalid read-only pilot repository or issue');
    approved = pilotScenario(await services.preflightPilot(config, pilotRepo));
  } else await readiness(config);
  const accept = (signal: Signal) => !pilot || (signal.kind === 'issue' && signal.issue === pilot.issue &&
    signal.repo.toLowerCase() === pilotRepo!.slug.toLowerCase());
  const kind = pilot && options.serialBinding ? `serial:${pilotCaseId(pilot.repo, pilot.issue)}` : pilot ? 'pilot-case' : 'case';
  const store = options.store ?? new Store(config.stateDir);
  const queue = options.queue ?? createWorkQueue({ eventStore: createWorkQueueSqliteEventStore({ databasePath: join(config.stateDir, 'queue.sqlite') }), leaseVisibilityMs: visibility });
  const worker = randomUUID();
  async function handoff(): Promise<void> {
    for (const item of store.pending(!!pilot)) {
      if (!accept(store.signal(item.id))) continue;
      if (pilot && !isDeepStrictEqual(store.output(item.id, 'serial-sonar'), options.serialBinding)) continue;
      await queue.enqueue({ idempotencyKey: `${item.id}:${item.generation}`, kind, maxAttempts: pilot ? 3 : 1, payload: { caseId: item.id, generation: item.generation } });
    }
  }
  async function execute(id: string, generation: number, assertLease: () => void): Promise<void> {
    const state = store.state(id);
    if (!state || state.generation !== generation || state.status === 'done' || state.due > Date.now()) return;
    const signal = store.signal(id);
    if (pilot && !isDeepStrictEqual(store.output(id, 'serial-sonar'), options.serialBinding)) throw new Error('Serial case requires its original workflow');
    if (id.startsWith('pilot-') !== !!pilot || !accept(signal)) throw new Error('Case is outside the selected workflow scope');
    const repo = config.repos.find(candidate => candidate.slug.toLowerCase() === signal.repo.toLowerCase());
    if (!repo) throw new Error('Case repository is not authorized');
    let ownership = store.claim(`${repo.slug.toLowerCase()}:${signal.issue ? `issue:${signal.issue}` : `${signal.kind}:${signal.id}`}`, id, visibility);
    if (!ownership) throw new Error('Canonical case is already active');
    let canonical: ReturnType<Store['claim']>;
    const assertOwned = () => {
      assertLease(); ownership!.assert(); canonical?.assert();
      const current = store.state(id);
      if (!current || current.generation !== generation || current.status === 'done') throw new Error('Case generation lost');
    };
    const timer = setInterval(() => { try { ownership!.renew(); canonical?.renew(); } catch { /* assertOwned fails closed before writes. */ } }, visibility / 3);
    const stage = async <T>(name: string, fn: () => Promise<T>, validate: (value: T) => T = value => value): Promise<T> => {
      const label = stageStep(name);
      const previous = store.output<T>(id, name);
      if (previous !== undefined) { step(label, 'resumed', signal.issue); return validate(previous); }
      assertOwned();
      step(label, 'started', signal.issue);
      let result: T;
      try {
        result = validate(await fn());
        assertOwned();
        store.save(id, name, result);
      } catch (error) { step(label, 'failed', signal.issue); throw error; }
      step(label, 'completed', signal.issue);
      return result;
    };
    const acquireCanonical = (value: Assessment) => {
      if (value.canonicalIssue && value.canonicalIssue !== signal.issue && !canonical) {
        canonical = store.claim(`${repo.slug.toLowerCase()}:issue:${value.canonicalIssue}`, id, visibility);
        if (!canonical) throw new Error('Canonical issue already has an active repair');
      }
    };
    // Exact repo/issue triage, history and earlier-attempt context, fixed when the history stage first runs. A case that
    // reached assessment without it (legacy checkpoint) keeps its original proof identity and never gains it later.
    // The inspector alone also sees this case's earlier finished inspections, which never feed a proof key.
    const caseSignal = (round?: number): Signal => {
      const saved = store.output<CaseContext | null>(id, 'case-history');
      if (saved === undefined || !signal.issue) return signal;
      const context = round === undefined ? saved : buildCaseContext(store.db, repo.slug, signal.issue, { current: id, before: round });
      const sonarFinding = options.serialBinding && store.output(id, 'serial-finding');
      return context || sonarFinding ? { ...signal, data: { ...signal.data,
        ...(context && { caseHistory: context }), ...(sonarFinding ? { sonarFinding } : {}) } } : signal;
    };
    const stages: Record<string, () => Promise<unknown>> = {
      history: () => stage('history', async () => {
        const found = ['config', 'incident', 'alert', 'flaky', 'dependency'].includes(signal.kind) ? { related: [], merges: [], priorFixes: [] } : await services.history(config, repo, signal);
        if (signal.kind === 'issue' && signal.issue) {
          assertOwned();
          store.save(id, 'case-history', buildCaseContext(store.db, repo.slug, signal.issue, { current: id }) ?? null);
        }
        return found;
      }, value => {
        if (!value || !Array.isArray(value.related) || !Array.isArray(value.merges) || !Array.isArray(value.priorFixes)) throw new Error('Invalid history');
        return value;
      }),
      assess: async () => {
        const result = await stage('assessment', () => services.assess(config, repo, caseSignal(), store.output<History>(id, 'history')!), assessment);
        acquireCanonical(result);
        return result;
      },
      repair: async () => {
        const a = assessment(store.output<Assessment>(id, 'assessment')!);
        acquireCanonical(a);
        if (a.disposition !== 'repair') { step('case-repair', 'skipped', signal.issue); return { skipped: true }; }
        return stage('repair', async () => {
          // repair owns the durable broker journal and proves reconciliation before resuming.
          assertOwned();
          if (!store.output(id, 'repair-intent')) store.save(id, 'repair-intent', { time: new Date().toISOString() });
          return services.repair(config, repo, caseSignal(), store.output<History>(id, 'history')!, a, id);
        }, value => {
          if (!value || !value.base || !value.sha || !value.worktree) throw new Error('Invalid repair output');
          return value;
        });
      },
      verify: async () => {
        const a = assessment(store.output<Assessment>(id, 'assessment')!);
        if (a.disposition !== 'repair') { step('case-verification', 'skipped', signal.issue); return { skipped: true }; }
        return stage('verification', () => services.verify(config, repo, caseSignal(), a, store.output<Repair>(id, 'repair')!), value => {
          if (!value || typeof value.passed !== 'boolean' || typeof value.reason !== 'string' || !Array.isArray(value.evidence)) throw new Error('Invalid verification');
          return value;
        });
      },
      publish: async () => {
        const a = assessment(store.output<Assessment>(id, 'assessment')!);
        acquireCanonical(a);
        const v = store.output<Verification>(id, 'verification');
        let result: PublishResult;
        if (a.disposition === 'repair' && !v?.passed) result = { status: 'blocked', reason: v?.reason ?? 'Verification missing' };
        else {
          assertOwned();
          store.save(id, 'publish-intent', { time: new Date().toISOString() });
          step('case-publication', 'started', signal.issue);
          try { result = await services.publish(config, repo, signal, a, id, assertOwned, store.output<Repair>(id, 'repair'), v); }
          catch (error) { step('case-publication', 'failed', signal.issue); throw error; }
        }
        if (!result || !['published', 'recorded', 'blocked', 'waiting'].includes(result.status) || typeof result.reason !== 'string') throw new Error('Invalid publish output');
        step('case-publication', result.status === 'blocked' ? 'blocked' : result.status === 'waiting' ? 'waiting' : 'completed', signal.issue);
        assertOwned();
        store.save(id, 'publication', result);
        store.settle(id, result.status === 'waiting', 60_000, generation);
        store.log('case.finished', result, id);
        return result;
      }
    };
    const validatePilotAssessment = (value: PilotAssessment): PilotAssessment => {
      assessment(value);
      pilotDisposition(value);
      if (value.infrastructure !== undefined && (value.infrastructure !== true || value.disposition !== 'report-only')) {
        throw new Error('Invalid pilot assessment outcome');
      }
      const baseline = value.disposition === 'repair' ? admittedBaseline(value, approved!) :
        value.baseline === undefined ? undefined : observation(value.baseline, approved!, approved!.base);
      return { ...value, baseline, reason: pilotEvidenceText(value.reason), rootCause: value.rootCause && pilotEvidenceText(value.rootCause),
        evidence: value.evidence.map(pilotEvidenceText) };
    };
    const validatePilotCandidate = (value: Repair): Repair => {
      if (!value || value.base !== approved!.base || typeof value.sha !== 'string' || !/^[a-f0-9]{40}$/.test(value.sha) ||
          value.sha === value.base || !value.worktree || !repo.sonarProject || !value.vortex || value.vortex.candidate !== value.sha ||
          value.vortex.project !== repo.sonarProject || value.vortex.status !== 'passed' || !/^[a-f0-9]{64}$/.test(value.vortex.diffSha256) ||
          !pilotEvidenceRef(value.vortex.evidenceRef)) {
        throw new Error('Pilot requires candidate-bound Vortex evidence');
      }
      return value;
    };
    const validatePilotVerification = (value: PilotVerification, candidate: Repair): PilotVerification => {
      if (!value || typeof value.passed !== 'boolean' || typeof value.reason !== 'string' || !Array.isArray(value.evidence) ||
          value.evidence.some(entry => typeof entry !== 'string') || (value.retryable !== undefined && value.retryable !== true)) throw new Error('Invalid pilot verification');
      const regression = value.regression === undefined ? undefined : observation(value.regression, approved!, candidate.sha);
      if ((value.passed && (!value.evidence.length || value.retryable || regression?.outcome !== 'passed')) ||
          (value.retryable && (!value.evidence.length || !regression))) throw new Error('Pilot verification lacks exact candidate evidence');
      return { passed: value.passed, retryable: value.retryable, reason: pilotEvidenceText(value.reason),
        evidence: pilotVerificationEvidence(value.evidence), regression };
    };
    let pilotContractBound = false;
    const pilotHandover = (failure?: string) => {
      let a: PilotAssessment | undefined;
      if (pilotContractBound) {
        try {
          const saved = store.output<PilotAssessment>(id, 'assessment');
          if (saved) a = validatePilotAssessment(saved);
        } catch (error) { if (!failure) throw error; }
      }
      if (!a && !failure) throw new Error('Pilot assessment missing from handover');
      const attempts = [];
      if (a?.disposition === 'repair') for (const attempt of repairRounds) {
        try {
          const value = store.output<PilotVerification>(id, `verification-${attempt}`);
          if (!value) break;
          const candidate = validatePilotCandidate(store.output<Repair>(id, `repair-${attempt}`)!);
          const verdict = validatePilotVerification(value, candidate);
          attempts.push({ attempt, candidate: candidate.sha, vortex: candidate.vortex, regression: verdict.regression,
            outcome: verdict.passed ? 'verified' : verdict.retryable ? 'fix-rejected' : 'infrastructure',
            reason: verdict.reason, evidence: verdict.evidence });
        } catch (error) {
          if (!failure) throw error;
          break; // Do not report invalid receipts as evidence.
        }
      }
      const last = attempts.at(-1);
      if (!failure && a?.disposition === 'repair' && !last) throw new Error('Admitted pilot lacks an independent inspection');
      const outcome = failure ? 'infrastructure' : last?.outcome ?? (a?.infrastructure ? 'infrastructure' : 'not-admitted');
      const status = outcome === 'verified' || outcome === 'not-admitted' ? 'recorded' : 'blocked';
      return { status, outcome, proofVersion: pilotVersion, ...a && pilotDisposition(a), base: approved!.base, baseline: a?.baseline, attempts,
        sonarQualityGate: 'not-run', reason: failure ?? (outcome === 'verified' ? 'Candidate independently verified; publishing disabled' : last?.reason ?? a?.reason) };
    };
    const pilotStages: typeof stages = {
      detective: async () => {
        const result = await stages.history!() as History;
        return { related: result.related.length, merges: result.merges.length };
      },
      investigator: async () => {
        const result = await stage('assessment', () => services.assess(config, repo, caseSignal(), store.output<History>(id, 'history')!, approved), validatePilotAssessment);
        acquireCanonical(result);
        assertOwned();
        if (result.baseline) store.log('pilot.baseline', result.baseline, id);
        return { disposition: result.disposition };
      },
      handover: () => stage('publication', async () => pilotHandover()),
    };
    for (const round of repairRounds) {
      pilotStages[`engineer-${round}`] = async () => {
        const a = validatePilotAssessment(store.output<PilotAssessment>(id, 'assessment')!);
        admittedBaseline(a, approved!);
        acquireCanonical(a);
        let previous: { candidate: Repair; verification: PilotVerification } | undefined;
        if (round > 1) {
          const candidate = validatePilotCandidate(store.output<Repair>(id, `repair-${round - 1}`)!);
          const verification = validatePilotVerification(store.output<PilotVerification>(id, `verification-${round - 1}`)!, candidate);
          if (!verification.retryable || verification.passed) throw new Error('Correction not authorized by the inspector');
          previous = { candidate, verification };
        }
        const candidate = await stage(`repair-${round}`, () => services.repair(config, repo, caseSignal(),
          store.output<History>(id, 'history')!, a, id, { number: round, previous }, approved), validatePilotCandidate);
        return { candidate: candidate.sha };
      };
      pilotStages[`inspector-${round}`] = async () => {
        const a = validatePilotAssessment(store.output<PilotAssessment>(id, 'assessment')!);
        admittedBaseline(a, approved!);
        const candidate = validatePilotCandidate(store.output<Repair>(id, `repair-${round}`)!);
        const verdict = await stage(`verification-${round}`, () => services.verify(config, repo, caseSignal(round), a, candidate, approved),
          value => validatePilotVerification(value, candidate));
        assertOwned();
        store.log('pilot.inspection', { attempt: round, candidate: candidate.sha, passed: verdict.passed,
          retryable: verdict.retryable === true, regression: verdict.regression }, id);
        return { passed: verdict.passed, retryable: !verdict.passed && verdict.retryable === true };
      };
    }
    try {
      // Preserve previously recorded legacy cases and checkpoints on their original graph.
      if (!pilot && store.output<PublishResult>(id, 'publication')?.status === 'waiting') { step('case-publication', 'resumed', signal.issue); await stages.publish!(); return; }
      const tools = new ToolRegistry();
      const activeStages = pilot ? pilotStages : stages;
      for (const [name, execute] of Object.entries(activeStages)) tools.register(tool({ name, description: `Execute durable ${name} phase`, inputSchema: {}, execute: async () => JSON.parse(JSON.stringify(await execute())) as JsonValue }));
      const workflow = pilot ? pilotWorkflow() : defineWorkflow({ id: 'nightcrew-case', name: 'NightCrew case', steps: [inputStep(), ...Object.keys(stages).map(name => toolStep(name, name, { arguments: {} })), outputStep('final', { inputFrom: 'nodes.publish.content' })] }).workflow;
      const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), onEvent: async (event: AgentWorkflowStreamEvent) => {
        if (pilot && (event.kind === 'workflow.step.started' || event.kind === 'workflow.step.finished' || event.kind === 'workflow.step.failed')) {
          assertOwned();
          store.log(event.kind, { node: event.nodeId }, id);
        }
        if (event.kind !== 'workflow.checkpointed' || !event.checkpoint) return;
        // Publication settles synchronously; later runner events must not resurrect its checkpoint.
        if (store.state(id)?.generation !== generation || store.state(id)?.status === 'done') return;
        assertOwned();
        store.checkpoint(id, event.checkpoint);
      } });
      const checkpoint = store.checkpoint(id);
      if (pilot) {
        const contract = { version: pilotVersion, scenario: approved };
        const saved = store.output(id, 'pilot-contract');
        assertOwned();
        if (saved === undefined && !checkpoint && !store.output(id, 'assessment') && !store.output(id, 'publication')) {
          store.save(id, 'pilot-contract', contract);
        } else if (JSON.stringify(saved) !== JSON.stringify(contract)) {
          throw new Error('Pilot checkpoint uses a different proof version or operator scenario');
        }
        pilotContractBound = true;
        if (checkpoint) store.log('pilot.recovery', { phase: checkpoint.phase, superstep: checkpoint.superstep }, id);
      }
      if (checkpoint) step('case-checkpoint', checkpoint.phase === 'finished' ? 'skipped' : 'resumed', signal.issue);
      const input = { caseId: id };
      const result = pilot && checkpoint?.phase === 'finished' ? undefined : checkpoint && checkpoint.phase !== 'finished'
        ? await runner.resume(workflow, { input }, { checkpoint })
        : await runner.run(workflow, { input });
      if (pilot) {
        const disposition = store.output(id, 'publication');
        const handover = pilotHandover();
        if (result && result.status !== 'succeeded') throw new Error('Pilot did not complete with a validated local handover');
        assertOwned();
        if (JSON.stringify(disposition) !== JSON.stringify(handover)) {
          throw new Error('Pilot handover disagrees with its validated proof');
        }
        store.settle(id, false, 60_000, generation);
        store.log('case.finished', handover, id);
        return;
      }
      const settled = store.state(id);
      if (result?.status !== 'succeeded' || !settled || (settled.status !== 'done' && !(settled.status === 'waiting' && settled.generation > generation))) throw new Error(`Workflow did not settle successfully: ${result?.status}`);
    } catch (error) {
      // Only the still-fenced owner may admit a new generation. Never erase durable outputs/checkpoints.
      try {
        assertOwned();
        if (pilot) {
          const disposition = pilotHandover('Pilot workflow or evidence validation failed; review its checkpoint and worker capability');
          store.save(id, 'publication', disposition);
          step('case-handover', 'blocked', signal.issue);
          store.settle(id, false, 60_000, generation);
          store.log('case.finished', disposition, id);
        } else if (store.output(id, 'repair-intent') && !store.output(id, 'repair')) {
          store.save(id, 'publication', { status: 'blocked', reason: 'Repair interrupted; operator reconciliation required' });
          store.settle(id, false, 60_000, generation);
        } else store.retry(id, generation);
      } catch { /* Lost ownership or already settled: no state mutation. */ }
      throw error;
    } finally { clearInterval(timer); canonical?.release(); ownership.release(); }
  }
  async function consume(): Promise<boolean> {
    const lease = await queue.lease(worker, { kind });
    if (!lease) return false;
    let alive = true;
    let expires = lease.item.leaseExpiresAt ?? 0;
    const assertLease = () => { if (!alive || Date.now() >= expires) throw new Error('Queue lease lost'); };
    const timer = setInterval(() => {
      void Promise.resolve().then(() => { assertLease(); return queue.renewLease(lease.leaseId); }).then(result => {
        expires = result.leaseExpiresAt ?? 0;
      }).catch(() => { alive = false; });
    }, visibility / 3);
    const { caseId: id, generation } = lease.item.payload;
    try {
      if (typeof id !== 'string' || typeof generation !== 'number' || !Number.isSafeInteger(generation)) throw new Error('Invalid queue payload');
      await execute(id, generation, assertLease);
      assertLease();
      await queue.complete(lease.leaseId);
    } catch (error) {
      store.log('case.error', { message: pilot ? 'Pilot was blocked; see the local handover and checkpoint' : error instanceof Error ? error.message : String(error) }, typeof id === 'string' ? id : undefined);
      // Queue default retries are disabled: only the fenced case owner schedules retries.
      try { assertLease(); await queue.fail(lease.leaseId, 'Case stopped; see durable status', { retryInMs: 60_000 }); } catch { /* Stale queue capability cannot be used. */ }
    } finally { clearInterval(timer); }
    return true;
  }
  try {
    if (pilot) {
      store.startRun();
      store.log('pilot.preflight.passed', { repo: pilot.repo, issue: pilot.issue, scenario: approved, proofVersion: pilotVersion, publishing: false });
    }
    do {
      for (const repo of pilotRepo ? [pilotRepo] : config.repos) {
        try {
          step('case-discovery', 'started', pilot?.issue);
          const result = await services.discover(config, repo);
          step('case-discovery', 'completed', pilot?.issue);
          for (const error of result.errors) store.log('source.error', { repo: repo.slug, ...error });
          for (const signal of result.signals) {
            if (signal.repo.toLowerCase() !== repo.slug.toLowerCase() || !accept(signal)) { store.log('source.rejected', { repo: repo.slug, reason: 'Outside authorized case scope' }); continue; }
            store.inbox(signal, !!pilot);
          }
        } catch (error) { step('case-discovery', 'failed', pilot?.issue); store.log('source.error', { repo: repo.slug, message: error instanceof Error ? error.message : String(error) }); }
      }
      await handoff();
      await Promise.all(Array.from({ length: config.concurrency ?? 2 }, async () => { while (await consume()) { /* Independent case workers. */ } }));
      store.log('crew.summary', store.summary());
      if (!options.once) await new Promise(resolve => setTimeout(resolve, config.intervalMs ?? 60_000));
    } while (!options.once);
  } finally { try { if (!options.queue) queue.close?.(); } finally { if (!options.store) store.close(); } }
}
