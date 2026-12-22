import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, createWorkQueue, createWorkQueueSqliteEventStore, defineWorkflow,
  inputStep, outputStep, tool, toolStep, type AgentWorkflowStreamEvent, type WorkQueue } from '@future-agi/omega-core';
import type { Config } from './types.ts';
import { hashTriage, triageCredential, triageScope, validateTriageConfig } from './issue-triage-config.ts';
import { createIssueGitHub } from './issue-triage-github.ts';
import { createIssueSupervisor } from './issue-triage-supervisor.ts';
import { TriageFault } from './issue-triage-http.ts';
import { checkLabelPolicy, decodeIssue, freezeIssue, readPinnedExcerpts, type IssueView } from './issue-triage-intake.ts';
import { createIssueSweep, readIssueSweep } from './issue-triage-sweep.ts';
import { TriageJournal, type Case, type EffectView } from './issue-triage-journal.ts';
import { runDetective, runInvestigator } from './issue-triage.ts';
import { applyIssueTriage } from './issue-triage-effects.ts';
import { createHistoryRuntime } from './issue-history-runtime.ts';
import { createHistoryFlow } from './issue-history-flow.ts';
import { createHistoryAdmission } from './issue-history-admission.ts';
import { step } from './workflow-log.ts';

/** In-process fixture seams, not operator configuration. CLI uses live transports only. */
export type TriagePorts = { fetch?: typeof fetch; env?: NodeJS.ProcessEnv; now?: () => number; fixtureState?: boolean;
  assertPolicy?: () => Promise<void>; afterDispatch?: (number: number, effect: string) => void;
  /** Fleet only: poll and dispatch exactly this issue, never sweep the repository. Authority is still rechecked each tick. */
  targetIssue?: number };
const ttl = 120_000;
const maxRetries = 3;
const stages = ['detective', 'investigator', 'effects'] as const;
const graph = defineWorkflow({ id: 'nightcrew-issue-triage-v1', name: 'NightCrew issue triage',
  steps: [inputStep(), ...stages.map(stage => toolStep(stage, stage, { arguments: {} })), outputStep('final', { inputFrom: 'nodes.effects.content' })],
}).workflow;
const safeReason = (error: unknown, fallback: string) => error instanceof TriageFault ? error.reason : fallback;

export function triageReport(config: Config, fixtureState = false) {
  const triage = validateTriageConfig(config);
  const journal = new TriageJournal(config.stateDir, triageScope(config, triage), fixtureState);
  try { return journal.report(triage.history); } finally { journal.close(); }
}

export async function runIssueTriage(config: Config, once: boolean, ports: TriagePorts = {}): Promise<void> {
  const triage = validateTriageConfig(config);
  const target = ports.targetIssue;
  if (target !== undefined && (!Number.isSafeInteger(target) || target < 1)) throw new TriageFault('invalid-target-issue');
  const slug = config.repos[0]!.slug, scope = triageScope(config, triage), now = ports.now ?? Date.now;
  const env = ports.env ?? process.env;
  const journal = new TriageJournal(config.stateDir, scope, ports.fixtureState);
  let queue: WorkQueue | undefined;
  let runnerLease: ReturnType<typeof journal.store.claim>;
  let runnerHeartbeat: ReturnType<typeof setInterval> | undefined;
  try {
    const workerId = randomUUID(), kind = `issue-triage-v1:${scope}`;
    const leaseKey = `issue-triage-v1:repository:${triage.repositoryId}`;
    runnerLease = journal.store.claim(leaseKey, workerId, ttl);
    if (!runnerLease) throw new TriageFault('another-triage-runner-owns-target');
    const lease = runnerLease;
    runnerHeartbeat = setInterval(() => { try { lease.renew(); } catch { /* Every durable transition checks the fence. */ } }, ttl / 3);
    journal.store.startRun();
    const history = triage.history && createHistoryRuntime({ journal, triage, config: triage.history, env, now,
      fence: { key: leaseKey, owner: workerId, assert: lease.assert }, fetcher: ports.fetch, assertPolicy: ports.assertPolicy });
    const admission = await (async () => {
      try {
        step('triage-preflight', 'started', target);
        const remote = createIssueGitHub(slug, triage, triageCredential(triage.app, env), ports.fetch);
        const service = createIssueSupervisor(triage.worker, env.NIGHTCREW_TRIAGE_WORKER_TOKEN, ports.fetch);
        await remote.preflight();
        await checkLabelPolicy(remote, triage);
        await service.preflight();
        const excerpts = await readPinnedExcerpts(remote, triage);
        lease.assert();
        journal.store.log('triage.preflight', { repository: slug, status: 'ready', labels: triage.effects.labels, replies: triage.effects.reply });
        step('triage-preflight', 'completed', target);
        return { remote, worker: service.worker, opinion: service.opinion, excerpts };
      } catch (error) {
        lease.assert();
        const reason = safeReason(error, 'triage-preflight-unavailable');
        step('triage-preflight', 'blocked', target);
        const source = journal.source();
        journal.sourceStatus(source?.watermark ?? triage.startAt, now(), source?.failures ?? 0, reason, now());
        journal.store.log('triage.preflight', { repository: slug, status: 'blocked', reason });
        // A blocked model/preflight does not give history credentials or prevent its own bounded read slice.
        await history?.tick();
        throw new TriageFault(reason);
      }
    })();
    const { remote, worker, opinion, excerpts } = admission;
    function readPacket(row: Case) {
      const packet = journal.packet(row);
      if (packet && packet.issue.revision === row.revision && packet.issue.number === row.number && packet.issue.url === row.url &&
          packet.repository.id === triage.repositoryId && packet.repository.slug === slug && packet.commit === triage.commit &&
          packet.providerRoute === triage.worker.route && hashTriage(packet.policy) ===
            hashTriage({ version: triage.policy.version, labels: triage.policy.labels, allowReply: triage.policy.allowReply })) return packet;
      return undefined;
    }
    const historyAdmission = triage.history?.review ? createHistoryAdmission(journal, triage.repositoryId, lease.assert,
      async (role, prompt) => { await ports.assertPolicy?.(); lease.assert(); return opinion(role, prompt); }, readPacket, now) : undefined;
    const reviewHistoryTick = createHistoryFlow({ journal, config: triage, slug, repoPath: config.repos[0]!.path, remote, opinion,
      env, fetcher: ports.fetch, now, assertOwned: lease.assert, assertPolicy: ports.assertPolicy, afterDispatch: ports.afterDispatch });
    const dispatch = createWorkQueue({ eventStore: createWorkQueueSqliteEventStore({ databasePath: join(config.stateDir, 'queue.sqlite') }), leaseVisibilityMs: ttl });
    queue = dispatch;
    const sweep = createIssueSweep(journal);
    const freeze = (issue: IssueView) => ({ issue, packet: freezeIssue(issue, slug, triage, excerpts) });
    async function poll(): Promise<string | undefined> {
      const t = now(), source = journal.source();
      if (source && source.due > t) { step('triage-discovery', 'waiting', target); return; }
      const previous = source?.watermark ?? triage.startAt;
      try {
        step('triage-discovery', 'started', target);
        if (target !== undefined) {
          const view = decodeIssue(await remote.issue(target), slug, triage);
          if (view && view.number !== target) throw new TriageFault('issue-scope-refused');
          const held = view?.labels.some(label => triage.policy.holdLabels.some(hold => hold.toLowerCase() === label.toLowerCase()));
          const entries = view && !view.bot && !held && view.updatedAt >= triage.startAt ? [freeze(view)] : [];
          journal.admitPoll(entries, previous, now(), () => lease.assert());
          step('triage-discovery', 'completed', target);
          return;
        }
        const batch = await readIssueSweep(remote.issuePage, sweep.load(), triage.startAt, previous, t);
        const entries = batch.rows.flatMap(raw => {
          const view = decodeIssue(raw, slug, triage);
          return view && !view.bot && view.updatedAt >= triage.startAt ? [freeze(view)] : [];
        });
        journal.admitPoll(entries, batch.watermark, now(), () => lease.assert(), () => sweep.save(batch.cursor));
        step('triage-discovery', 'completed');
      } catch (error) {
        lease.assert();
        step('triage-discovery', 'failed', target);
        const failures = Math.min(6, (source?.failures ?? 0) + 1);
        const reason = safeReason(error, 'source-unavailable');
        const wait = Math.max(error instanceof TriageFault ? error.delayMs ?? 0 : 0, Math.min(300_000, 5_000 * 2 ** failures));
        journal.sourceStatus(previous, now() + wait, failures, reason, now());
        journal.store.log('triage.source.deferred', { repository: slug, reason, failures, retryAt: new Date(now() + wait).toISOString() });
        return error instanceof TriageFault && error.delayMs === undefined ? reason : undefined;
      }
    }
    let interrupted = false;
    async function execute(row: Case, assertQueue: () => void): Promise<void> {
      const owner = journal.store.claim(`issue-triage-v1:issue:${triage.repositoryId}:${row.number}`, row.id, ttl);
      if (!owner) throw new TriageFault('issue-lease-busy');
      const assertOwned = () => {
        lease.assert(); assertQueue(); owner.assert();
        const current = journal.case(row.id);
        if (!current || current.generation !== row.generation || current.state === 'done') throw new TriageFault('case-fence-lost');
      };
      const timer = setInterval(() => { try { owner.renew(); } catch { /* Fenced below. */ } }, ttl / 3);
      let deferred: TriageFault | undefined;
      const requestRetry = (fault: TriageFault) => {
        deferred = fault;
        throw new TriageFault('case-deferred');
      };
      try {
        const packet = readPacket(row);
        if (!packet) throw new TriageFault('frozen-packet-mismatch');
        const receipt = historyAdmission?.claim(row);
        if (receipt && receipt.canonical !== row.id) {
          historyAdmission!.settleFollower(row, packet, now(), assertOwned);
          step('triage-case', 'skipped', row.number);
          return;
        }
        const previous = journal.checkpoint(row);
        if (previous || row.detective || row.reviewed) { assertOwned(); journal.resumed(row); step('triage-checkpoint', 'resumed', row.number); }
        const registry = new ToolRegistry();
        const steps = {
          async detective() {
            if (journal.case(row.id)?.detective) { step('triage-detective', 'skipped', row.number); return; }
            step('triage-detective', 'started', row.number);
            try {
              const result = await runDetective(packet, worker);
              assertOwned();
              if (result.status === 'blocked' && result.reason === 'provider-failed' && row.retries < maxRetries) {
                step('triage-detective', 'waiting', row.number);
                requestRetry(new TriageFault(result.reason, 15_000));
              }
              journal.save(row, 'detective', result);
              step('triage-detective', result.status === 'blocked' ? 'blocked' : 'completed', row.number);
            } catch (error) {
              if (!deferred) step('triage-detective', 'failed', row.number);
              throw error;
            }
          },
          async investigator() {
            const stored = journal.case(row.id)!;
            if (stored.reviewed) { step('triage-investigator', 'skipped', row.number); return; }
            step('triage-investigator', 'started', row.number);
            try {
              const result = await runInvestigator(packet, journal.detective(stored), worker);
              assertOwned();
              if (result.abstention === 'provider-failed' && row.retries < maxRetries) {
                step('triage-investigator', 'waiting', row.number);
                requestRetry(new TriageFault(result.abstention, 15_000));
              }
              journal.save(row, 'reviewed', result);
              const concluded = !result.abstention || result.abstention === 'unconfirmed-classification' || result.abstention === 'no-supported-recommendations';
              step('triage-investigator', concluded ? 'completed' : 'blocked', row.number);
            } catch (error) {
              if (!deferred) step('triage-investigator', 'failed', row.number);
              throw error;
            }
          },
          async effects() {
            const stored = journal.case(row.id)!;
            if (stored.delivery) { step('triage-effects-delivery', 'skipped', row.number); return; }
            const decision = journal.reviewed(stored);
            if (!decision) throw new TriageFault('missing-reviewed-decision');
            let results: EffectView[];
            try {
              results = await applyIssueTriage(decision, { journal, row, remote, config: triage, slug, now, assertOwned,
                assertPolicy: ports.assertPolicy, observe: view => { assertOwned(); journal.admit(freeze(view), now()); },
                afterDispatch: ports.afterDispatch ? (number, effect) => {
                  try { ports.afterDispatch!(number, effect); }
                  catch { interrupted = true; throw new TriageFault('fixture-interrupted'); }
                } : undefined,
              });
            } catch (error) {
              if (!(error instanceof TriageFault) || error.delayMs === undefined) throw error;
              if (row.retries < maxRetries) { step('triage-effects-delivery', 'waiting', row.number); requestRetry(error); }
              step('triage-effects-delivery', 'blocked', row.number);
              results = [{ effect: 'publication', status: 'held', reason: 'effect-retry-exhausted' }];
            }
            assertOwned();
            journal.save(row, 'delivery', results);
          },
        };
        for (const stage of stages) registry.register(tool({ name: stage, description: `Run fenced triage ${stage}`, inputSchema: {},
          execute: async () => { assertOwned(); await steps[stage](); return { completed: true }; } }));
        const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: registry }), onEvent: async (event: AgentWorkflowStreamEvent) => {
          if (event.kind !== 'workflow.checkpointed' || !event.checkpoint || event.checkpoint.phase === 'failed') return;
          assertOwned(); journal.save(row, 'checkpoint', event.checkpoint);
        } });
        const input = { caseId: row.id };
        const result = previous?.phase === 'finished' ? undefined : previous
          ? await runner.resume(graph, { input }, { checkpoint: previous }) : await runner.run(graph, { input });
        assertOwned();
        if (interrupted) return;
        if (deferred) {
          journal.settle(row, now(), deferred.reason, Math.max(deferred.delayMs ?? 0, 15_000 * 2 ** row.retries));
          step('triage-case', 'waiting', row.number);
          return;
        }
        const saved = journal.case(row.id)!;
        if ((result && result.status !== 'succeeded') || !saved.delivery || !saved.reviewed) throw new TriageFault('workflow-blocked');
        const effects = JSON.parse(saved.delivery) as EffectView[];
        journal.settle(row, now(), effects.some(effect => effect.status === 'stale') ? 'stale-revision' :
          effects.some(effect => effect.status === 'held') ? 'effect-held' : journal.reviewed(saved)?.abstention ?? 'reviewed');
        journal.store.log('triage.case.finished', { issue: row.url, revision: row.revision, status: journal.case(row.id)?.reason }, row.id);
        step('triage-case', effects.some(effect => effect.status === 'stale' || effect.status === 'held') ? 'blocked' : 'completed', row.number);
      } catch (error) {
        if (interrupted) return;
        assertOwned();
        if (deferred) { journal.settle(row, now(), deferred.reason, Math.max(deferred.delayMs ?? 0, 15_000 * 2 ** row.retries)); step('triage-case', 'waiting', row.number); }
        else { journal.settle(row, now(), safeReason(error, 'workflow-blocked')); step('triage-case', error instanceof TriageFault ? 'blocked' : 'failed', row.number); }
      } finally { clearInterval(timer); owner.release(); }
    }

    async function consume() {
      while (!interrupted) {
        const work = dispatch.lease(workerId, { kind });
        if (!work) return;
        let expiry = work.item.leaseExpiresAt ?? 0;
        let alive = true;
        const assertQueue = () => { if (!alive || Date.now() >= expiry) throw new TriageFault('queue-fence-lost'); };
        const timer = setInterval(() => {
          try { assertQueue(); expiry = dispatch.renewLease(work.leaseId).leaseExpiresAt ?? 0; }
          catch { alive = false; }
        }, ttl / 3);
        try {
          const { id, generation } = work.item.payload;
          const row = typeof id === 'string' ? journal.case(id) : undefined;
          if (row && (target === undefined || row.number === target) && row.state !== 'done' && row.generation === generation && row.due <= now()) {
            if (historyAdmission && !historyAdmission.claim(row)) throw new TriageFault('history-admission-pending');
            await execute(row, assertQueue);
          }
          assertQueue();
          if (interrupted) dispatch.defer(work.leaseId, 'fixture interruption');
          else dispatch.complete(work.leaseId);
        } catch {
          try { assertQueue(); dispatch.fail(work.leaseId, 'triage lease interrupted', { retryInMs: 1_000 }); } catch { /* Expired lease stays fenced. */ }
        } finally { clearInterval(timer); }
      }
    }
    do {
      lease.assert();
      const fault = await poll();
      dispatch.expireLeases();
      const dead = new Set(dispatch.listDead().filter(job => job.kind === kind).map(job => job.idempotencyKey));
      let comparisons = 8;
      const takeComparison = () => {
        if (!comparisons) return false;
        comparisons--;
        return true;
      };
      for (const item of journal.pending(now())) {
        lease.assert();
        if (target !== undefined && journal.case(item.id)?.number !== target) continue;
        const key = `${item.id}:${item.generation}`;
        if (historyAdmission) {
          const row = journal.case(item.id)!;
          const receipt = await historyAdmission.admit(row, takeComparison);
          if (!receipt) continue;
          if (receipt.canonical !== row.id) {
            const packet = readPacket(row);
            if (!packet) throw new TriageFault('frozen-packet-mismatch');
            historyAdmission.settleFollower(row, packet, now(), lease.assert);
            step('triage-case', 'skipped', row.number);
            continue;
          }
          lease.assert();
        }
        if (dead.has(key)) journal.settle(journal.case(item.id)!, now(), 'queue-recovery-limit');
        else dispatch.enqueue({ idempotencyKey: key, kind, maxAttempts: 4, payload: item });
      }
      // Intake goes first. A history tick can proceed independently of model work; always join it before closing Store.
      const historyWork = history?.tick();
      try { await Promise.all(Array.from({ length: config.concurrency ?? 2 }, () => consume())); }
      finally { await historyWork; }
      if (interrupted) throw new TriageFault('fixture-interrupted');
      if (!fault) await reviewHistoryTick?.();
      if (once && fault) throw new TriageFault(fault);
      if (!once) await delay(config.intervalMs ?? 60_000);
    } while (!once);
  } finally {
    clearInterval(runnerHeartbeat);
    try { runnerLease?.release(); } finally { try { queue?.close?.(); } finally { journal.close(); } }
  }
}
