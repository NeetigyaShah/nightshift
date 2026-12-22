import { isAbsolute } from 'node:path';
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, defineWorkflow, inputStep, outputStep, tool, toolStep } from '@future-agi/omega-core';
import { hashTriage, id, isActor, record, sha, triageCredential, utc, type TriageConfig } from './issue-triage-config.ts';
import { createIssueGitHub, type IssueGitHub } from './issue-triage-github.ts';
import { decodeIssue } from './issue-triage-intake.ts';
import { historyBinding, type CaseHistory, type TriageJournal } from './issue-triage-journal.ts';
import { TriageFault } from './issue-triage-http.ts';
import { reviewHistory } from './issue-history-review.ts';
import { proveHistory } from './issue-history-proof.ts';
import { publishHistory } from './issue-history-effects.ts';
import { step } from './workflow-log.ts';

const stages = ['adjudicate', 'deliver'] as const;
const graph = defineWorkflow({ id: 'nightcrew-issue-history-v1', name: 'NightCrew issue history review',
  steps: [inputStep(), ...stages.map(stage => toolStep(stage, stage, { arguments: {} })), outputStep('final', { inputFrom: 'nodes.deliver.content' })],
}).workflow;

type Options = {
  journal: TriageJournal; config: TriageConfig; slug: string; repoPath: string; remote: IssueGitHub;
  opinion: (role: 'detective' | 'investigator', prompt: string) => Promise<string>;
  env: NodeJS.ProcessEnv; fetcher?: typeof fetch; now: () => number;
  assertOwned: () => void; assertPolicy?: () => Promise<void>; afterDispatch?: (number: number, key: string) => void;
};

/** Run at most one adjudication after each joined history tick. Verdict and delivery are durable step receipts. */
export function createHistoryFlow(ctx: Options) {
  const { journal, config, remote, slug, now, assertPolicy } = ctx;
  const history = config.history, mode = history?.review;
  if (!history || !mode || (mode === 'publish' && (!config.effects.labels || !config.effects.reply || !config.policy.allowReply))) return;
  const credential = triageCredential(config.app, ctx.env, true);
  if (!credential) return;
  const binding = historyBinding(history);
  let historyRemote: IssueGitHub | undefined;
  let position = 0;

  return async function tick() {
    ctx.assertOwned();
    const saved = journal.historyState(history.repositoryId);
    if (saved?.binding !== binding || saved.state.status !== 'complete' || saved.state.completed < 1) return;
    const generation = saved.state.completed;
    const row = journal.historyReviewNext(binding, generation, mode, position, now());
    if (!row) return;
    position = row.position;
    const packet = journal.packet(row), reviewed = journal.reviewed(row)?.binding;
    const result = journal.caseHistory(row, binding, generation);
    if (!result || !packet || !reviewed || packet.repository.id !== history.repositoryId || packet.repository.slug !== slug ||
        reviewed.repository.id !== history.repositoryId || reviewed.repository.slug !== slug || reviewed.issue !== row.number ||
        reviewed.url !== row.url || reviewed.revision !== row.revision || reviewed.commit !== config.commit ||
        reviewed.policyVersion !== config.policy.version || reviewed.providerRoute !== config.worker.route ||
        packet.issue.url !== row.url || packet.issue.number !== row.number || packet.issue.revision !== row.revision ||
        packet.commit !== config.commit || hashTriage(packet) !== reviewed.packetSha256) return;

    const assertOwned = () => {
      ctx.assertOwned();
      const current = journal.historyState(history.repositoryId);
      if (current?.binding !== binding || current.state.status !== 'complete' || current.state.completed !== generation ||
          !journal.latestCase(row) || !journal.caseHistory(row, binding, generation)) throw new TriageFault('history-case-fence-lost');
    };
    let blocked = false, interrupted = false;
    const checkPolicy = async () => {
      try { await assertPolicy?.(); } catch (error) { blocked = true; throw error; }
      assertOwned();
    };
    const checkLive = async () => {
      try {
        assertOwned();
        await checkPolicy();
        const view = decodeIssue(await remote.issue(row.number), slug, config);
        assertOwned();
        if (!view || view.number !== row.number || view.url !== row.url || view.bot || view.state !== 'open' || view.locked ||
            view.revision !== row.revision || view.labels.some(label => config.policy.holdLabels.some(hold => hold.toLowerCase() === label.toLowerCase()))) {
          throw new TriageFault('history-subject-not-current');
        }
      } catch (error) { blocked = true; throw error; }
    };
    const currentReview = () => {
      const review = journal.caseHistory(row, binding, generation)?.review;
      return review?.mode === mode ? review : undefined;
    };
    const save = (review: NonNullable<CaseHistory['review']>) => {
      assertOwned();
      journal.saveCaseHistory(row, binding, generation, { ...result, review });
    };

    try {
      step('history-review', 'started', row.number);
      await checkLive();
      historyRemote ??= createIssueGitHub(slug, { ...config, app: { ...config.app, ...history.app },
        effects: { labels: false, reply: false } }, credential, ctx.fetcher);
      const reader = historyRemote;
      const mergeCommit = async (number: number) => {
        assertOwned();
        await checkPolicy();
        const candidate = result.candidates.find(ref => ref.number === number && ref.kind === 'pull' && ref.state === 'merged');
        if (!candidate) return;
        const pull = record(await reader.historyPull(number));
        assertOwned();
        const repo = record(record(pull?.base)?.repo), fix = pull?.merge_commit_sha;
        const updated = Date.parse(utc(pull?.updated_at) ?? ''), merged = Date.parse(utc(pull?.merged_at) ?? '');
        if (!pull || !id(pull.id) || pull.number !== number || pull.state !== 'closed' || pull.merged !== true || !(merged <= updated) ||
            id(repo?.id) !== history.repositoryId || typeof repo?.full_name !== 'string' || repo.full_name.toLowerCase() !== slug.toLowerCase() ||
            typeof pull.url !== 'string' || pull.url.toLowerCase() !== `https://api.github.com/repos/${slug.toLowerCase()}/pulls/${number}` ||
            typeof pull.title !== 'string' ||
            (pull.body !== null && typeof pull.body !== 'string') || typeof fix !== 'string' || !sha.test(fix) || /^0+$/.test(fix)) return;
        // Same canonical revision fields as the history index, not a SHA supplied by a model or a comment.
        if (hashTriage([1, history.repositoryId, number, updated, 'pull', 'merged', pull.title, pull.body ?? '']) === candidate.revision) return fix;
      };
      const veto = ctx.env.NIGHTCREW_HISTORY_VETO;
      const tracker = ctx.env.NIGHTCREW_HISTORY_TRACKER;
      const policyDigest = hashTriage([veto, tracker]);
      const discussions: Record<string, string> = {};
      const readDiscussion = async (number: number) => {
        await checkPolicy();
        const raw = await reader.historyComments(number);
        assertOwned();
        return raw.flatMap(value => {
          const comment = record(value), commentId = id(comment?.id), updated = utc(comment?.updated_at);
          if (!commentId || !updated || typeof comment?.body !== 'string') throw new TriageFault('invalid-history-comment');
          const identity = `${history.repositoryId}:${number}:${commentId}:`;
          const revision = hashTriage([commentId, updated, comment.body]);
          // An edit can revoke positive authority, but cannot clear a veto.
          const decision = veto?.startsWith(identity) ? 'do-not-link' :
            tracker === identity + revision ? 'tracker' : undefined;
          // A token owner's own comments are human evidence unless NightCrew marked them.
          if (!decision && isActor(config.app, comment.user) &&
              (config.app.auth !== 'token' || /<!-- nightcrew[:-]/.test(comment.body))) return [];
          return [{ id: commentId, revision, body: comment.body, ...(decision && { decision }) }];
        });
      };
      const steps = {
        async adjudicate() {
          if (currentReview()) { step('history-equivalence-review', 'skipped', row.number); return; }
          step('history-equivalence-review', 'started', row.number);
          let proofReason: string | undefined;
          let verifiedMerge: { number: number; fix: string } | undefined;
          const finding = await reviewHistory({ db: journal.db, repo: packet.repository, subject: packet.issue, candidates: result.candidates,
            assertOwned, opinion: async (role, prompt) => { await checkPolicy(); return ctx.opinion(role, prompt); },
            comments: async number => {
              assertOwned();
              await checkPolicy();
              const comments = await readDiscussion(number);
              discussions[number] = hashTriage(comments);
              if (number === result.candidates.at(-1)?.number) {
                await checkLive();
                if (verifiedMerge && await mergeCommit(verifiedMerge.number) !== verifiedMerge.fix) {
                  blocked = true;
                  throw new TriageFault('history-merge-changed');
                }
              }
              assertOwned();
              return comments;
            },
            mergeCommit: async number => {
              const fix = await mergeCommit(number);
              if (fix) verifiedMerge = { number, fix };
              return fix;
            },
            prove: async fix => {
              await checkPolicy();
              // Never apply an unrelated repository-wide test to another bug.
              const bindingKey = `${history.repositoryId}:${row.number}:${row.revision}:${fix}`;
              const scenario = ctx.env.NIGHTCREW_HISTORY_SCENARIO_BINDING === bindingKey
                ? ctx.env.NIGHTCREW_HISTORY_SCENARIO : undefined;
              if (!scenario || !isAbsolute(scenario)) {
                step('history-regression-proof', 'skipped', row.number);
                proofReason = 'scenario-unavailable';
                return { status: 'uncertain' as const, reason: proofReason };
              }
              step('history-regression-proof', 'started', row.number);
              const proof = await proveHistory(ctx.repoPath, fix, config.commit, scenario, 20)
                .catch((error: unknown) => { step('history-regression-proof', 'failed', row.number); throw error; });
              step('history-regression-proof', proof.status === 'uncertain' ? 'blocked' : 'completed', row.number);
              proofReason = proof.reason;
              return proof;
            },
          });
          if (blocked) { step('history-equivalence-review', 'blocked', row.number); return; }
          await checkLive();
          const target = finding.target;
          save({ mode, finding, discussions, policyDigest, evidenceReasons: [...new Set([finding.reason, ...(proofReason ? [proofReason] : [])])],
            ...(target ? { authoritativeUrl: `https://github.com/${slug}/${target.kind === 'pull' ? 'pull' : 'issues'}/${target.number}` } : {}) });
          step('history-equivalence-review', 'completed', row.number);
          step(finding.status === 'duplicate' ? 'history-decision-duplicate' : finding.status === 'regression' ? 'history-decision-regression' :
            finding.status === 'already-fixed' ? 'history-decision-already-fixed' : 'history-decision-uncertain', 'completed', row.number);
        },
        async deliver() {
          const review = currentReview();
          if (!review || blocked) return;
          if (review.effects) { step('history-effects', 'skipped', row.number); return; }
          await checkLive();
          const { finding } = review;
          if (mode !== 'publish' || finding.status === 'uncertain') { save({ ...review, effects: [] }); step('history-effects', 'skipped', row.number); return; }
          if (finding.target?.kind === 'pull' && await mergeCommit(finding.target.number) !== finding.fix) { step('history-effects', 'blocked', row.number); return; }
          step('history-effects', 'started', row.number);
          const effects = await publishHistory(finding, { journal, row, remote, config, slug, now, assertOwned, assertPolicy: checkPolicy,
            revalidate: async () => {
              if (review.policyDigest !== policyDigest || !review.discussions?.[row.number] ||
                  !finding.target || !review.discussions[finding.target.number]) {
                throw new TriageFault('history-authority-changed');
              }
              for (const [number, expected] of Object.entries(review.discussions)) {
                const comments = await readDiscussion(Number(number));
                if (comments.some(comment => comment.decision === 'do-not-link')) throw new TriageFault('maintainer-veto');
                if (hashTriage(comments) !== expected) throw new TriageFault('discussion-changed');
              }
            },
            afterDispatch: ctx.afterDispatch ? (number, key) => {
              try { ctx.afterDispatch!(number, key); }
              catch { interrupted = true; throw new TriageFault('fixture-interrupted'); }
            } : undefined,
          });
          if (!interrupted) {
            if (!effects.length) step('history-effects', 'skipped', row.number);
            for (const effect of effects) {
              step('history-effects', effect.status === 'confirmed' ? 'confirmed' : effect.status === 'not-attempted' ? 'skipped' : 'blocked', row.number);
            }
          }
          if (interrupted || blocked || effects.some(effect => effect.status === 'stale')) return;
          save({ ...review, retryAt: undefined, effects: effects.map(effect => {
            const receipt = effect.status === 'confirmed' || effect.reason === 'effect-already-confirmed'
              ? journal.effect(config.repositoryId, row.number, effect.effect)?.receipt : undefined;
            return receipt ? { ...effect, receipt } : effect;
          }) });
        },
      };
      const registry = new ToolRegistry();
      for (const stage of stages) registry.register(tool({ name: stage, description: `Run fenced history ${stage}`, inputSchema: {},
        execute: async () => {
          assertOwned();
          try { await steps[stage](); }
          catch (error) {
            if (!interrupted) {
              const failure = blocked ? 'blocked' : 'failed';
              if (stage === 'deliver') step('history-effects', error instanceof TriageFault && error.delayMs !== undefined ? 'waiting' : failure, row.number);
              else step('history-equivalence-review', failure, row.number);
            }
            const review = currentReview();
            if (review && error instanceof TriageFault && error.delayMs !== undefined) {
              save({ ...review, retryAt: now() + Math.max(1000, error.delayMs) });
            }
            throw error;
          }
          return { completed: true };
        } }));
      const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: registry }) });
      const outcome = await runner.run(graph, { input: { caseId: row.id, generation } });
      if (outcome && outcome.status !== 'succeeded') throw new TriageFault('history-workflow-blocked');
      if (!interrupted) step('history-review', blocked ? 'blocked' : currentReview()?.effects ? 'completed' : 'waiting', row.number);
    } catch {
      ctx.assertOwned();
      if (!interrupted) step('history-review', blocked ? 'blocked' : 'failed', row.number);
      journal.store.log('triage.history.deferred', { repository: slug, issue: row.number,
        reason: blocked ? 'history-policy-or-subject-changed' : 'history-workflow-blocked', generation });
    }
    if (interrupted) throw new TriageFault('fixture-interrupted');
  };
}
