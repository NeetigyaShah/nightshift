import { hashTriage, id, record, type TriageConfig } from './issue-triage-config.ts';
import type { IssueGitHub } from './issue-triage-github.ts';
import { TriageFault } from './issue-triage-http.ts';
import { checkLabelPolicy, decodeIssue, type IssueView } from './issue-triage-intake.ts';
import { TriageJournal, type Case, type EffectView, type EffectRecord } from './issue-triage-journal.ts';
import type { TriageDecision } from './issue-triage.ts';
import { withoutCredentials } from './triage-model.ts';
import { step } from './workflow-log.ts';

type Effect = { key: string; label?: string; group?: 'type' | 'area' | 'priority' | 'platform'; reply?: string };
type EffectsContext = {
  journal: TriageJournal; row: Case; remote: IssueGitHub; config: TriageConfig; slug: string; now: () => number;
  assertOwned: () => void; assertPolicy?: () => Promise<void>; observe: (issue: IssueView) => void;
  afterDispatch?: (issue: number, effect: string) => void;
};

export async function applyIssueTriage(decision: TriageDecision, ctx: EffectsContext): Promise<EffectView[]> {
  const { journal, row, remote, config, slug, now, assertOwned } = ctx;
  const { repositoryId, policy, app } = config;
  // A classification is not an independent history verdict.
  const effects: Effect[] = decision.labels.filter(label => label.value.toLowerCase() !== 'duplicate')
    .map(label => ({ key: `label:${label.value}`, label: label.value, group: label.group }));
  if (decision.answer && !/\bduplicate\s+of\b/i.test(decision.answer.value)) effects.push({ key: 'reply', reply: decision.answer.value });
  if (!effects.length) { step('triage-effects-decision', 'skipped', row.number); return []; }
  const binding = decision.binding;
  if (!binding || binding.repository.id !== repositoryId || binding.repository.slug !== slug || binding.issue !== row.number ||
      binding.revision !== row.revision || binding.policyVersion !== policy.version || binding.commit !== config.commit || binding.providerRoute !== config.worker.route) {
    step('triage-effects-decision', 'blocked', row.number);
    throw new TriageFault('decision-binding-mismatch');
  }
  step('triage-effects-decision', 'completed', row.number);
  const marker = `<!-- nightcrew-triage-v1:${hashTriage([repositoryId, row.number])} -->`;
  const results: EffectView[] = [];
  const traced = (name: 'triage-effects-delivery' | 'triage-effects-reconcile', view: EffectView) => {
    step(name, view.status === 'confirmed' ? 'confirmed' : view.status === 'not-attempted' ? 'skipped' : 'blocked', row.number);
    return view;
  };
  const compare = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const active = (view: IssueView | undefined) => view && view.number === row.number && !view.bot;
  async function issue(): Promise<IssueView | undefined> {
    const view = decodeIssue(await remote.issue(row.number), slug, config);
    if (!active(view)) throw new TriageFault('issue-scope-refused');
    return view;
  }
  async function replyReceipts(): Promise<{ body: string; id: string }[]> {
    const receipts: { body: string; id: string }[] = [];
    for (const raw of await remote.comments(row.number)) {
      const comment = record(raw), author = record(comment?.user), receipt = id(comment?.id);
      if (!comment || !author || !id(author.id) || typeof comment.body !== 'string' || !receipt) throw new TriageFault('unverifiable-comment-page');
      if (comment.body.endsWith(`\n\n${marker}`) && id(author.id) === app.botId && author.login === app.botLogin && author.type === 'Bot') {
        receipts.push({ body: comment.body, id: receipt });
      }
    }
    return receipts;
  }
  async function reconcile(effect: Effect, previous: EffectRecord, dispatched: boolean): Promise<EffectView> {
    let receipt: string | null = null;
    let reason = 'effect-outcome-unconfirmed';
    const name = dispatched ? 'triage-effects-delivery' : 'triage-effects-reconcile';
    if (!dispatched) step(name, 'started', row.number);
    try {
      if (effect.label) {
        const current = (await issue())!;
        if (current.labels.some(name => compare(name, effect.label!))) receipt = 'label-present';
      } else {
        const matches = await replyReceipts();
        if (matches.length === 1 && hashTriage(matches[0]!.body) === previous.payload) receipt = matches[0]!.id;
        else if (matches.length) reason = 'reply-marker-or-content-conflict';
      }
    } catch { reason = 'reconciliation-unavailable'; }
    assertOwned();
    if (receipt) reason = dispatched ? 'effect-confirmed' : 'effect-reconciled';
    journal.receipt(repositoryId, row.number, effect.key, receipt ? 'confirmed' : 'held', reason, receipt, now());
    return traced(name, { effect: effect.key, status: receipt ? 'confirmed' : 'held', reason });
  }
  for (const effect of effects) {
    const note = (status: EffectView['status'], reason: string) => ({ effect: effect.key, status, reason });
    assertOwned();
    if (effect.label ? !config.effects.labels : !config.effects.reply) { results.push(traced('triage-effects-delivery', note('not-attempted', 'writes-disabled'))); continue; }
    const previous = journal.effect(repositoryId, row.number, effect.key);
    // Stable per issue across revisions: never restore a label a human removed, or post a second reply.
    if (previous?.status === 'confirmed') { results.push(traced('triage-effects-delivery', note('not-attempted', 'effect-already-confirmed'))); continue; }
    if (previous?.status === 'rejected') {
      const remaining = previous.updated - now();
      if (remaining > 0) { step('triage-effects-delivery', 'waiting', row.number); throw new TriageFault('github-write-rate-rejected', remaining); }
    } else if (previous) { results.push(await reconcile(effect, previous, false)); continue; }
    let pending: EffectRecord | undefined;
    const beforeDispatch = async () => {
      await checkLabelPolicy(remote, config);
      const priorReplies = effect.reply ? await replyReceipts() : [];
      const current = (await issue())!;
      assertOwned();
      if (current.revision !== row.revision) {
        ctx.observe(current);
        throw new TriageFault('stale-revision');
      }
      if (current.state !== 'open' || current.locked || current.labels.some(name => policy.holdLabels.some(hold => compare(name, hold)))) {
        throw new TriageFault('maintainer-hold');
      }
      if (effect.label) {
        if (!effect.group || !policy.labels[effect.group].includes(effect.label)) throw new TriageFault('unknown-policy-label');
        if (current.labels.some(name => compare(name, effect.label!))) throw new TriageFault('label-already-present');
        if ((effect.group === 'type' || effect.group === 'priority') && current.labels.some(name => policy.labels[effect.group!].some(related => compare(name, related)))) {
          throw new TriageFault('maintainer-label-conflict');
        }
      } else {
        if (!policy.allowReply || !effect.reply || !withoutCredentials(effect.reply)) throw new TriageFault('reply-policy-refused');
        if (priorReplies.length > 1) throw new TriageFault('reply-marker-or-content-conflict');
        if (priorReplies.length) throw new TriageFault('prior-authenticated-reply');
      }
      await ctx.assertPolicy?.();
      assertOwned();
      const payload = hashTriage(effect.label ?? `${effect.reply}\n\n${marker}`);
      journal.intent(row, repositoryId, effect.key, payload, now());
      pending = journal.effect(repositoryId, row.number, effect.key);
      step('triage-effects-delivery', 'started', row.number);
      return assertOwned;
    };
    try {
      if (effect.label) await remote.addLabel(row.number, effect.label, beforeDispatch);
      else await remote.postReply(row.number, effect.reply!, marker, beforeDispatch);
    } catch (error) {
      if (!pending) {
        if (error instanceof TriageFault && error.delayMs !== undefined) { step('triage-effects-delivery', 'waiting', row.number); throw error; }
        const reason = error instanceof TriageFault ? error.reason : 'effect-preflight-unavailable';
        const routine = ['label-already-present', 'prior-authenticated-reply', 'maintainer-label-conflict', 'maintainer-hold'].includes(reason);
        results.push(traced('triage-effects-delivery', note(reason === 'stale-revision' ? 'stale' : routine ? 'not-attempted' : 'held', reason)));
        continue;
      }
      if (error instanceof TriageFault && error.reason === 'github-write-rate-rejected' && error.delayMs !== undefined) {
        assertOwned();
        journal.rejectRateLimit(repositoryId, row.number, effect.key, now() + error.delayMs);
        step('triage-effects-delivery', 'waiting', row.number);
        throw error;
      }
      // A transport error or server failure may follow an accepted mutation. Reconcile; never resend.
    }
    if (!pending) throw new TriageFault('effect-intent-missing');
    ctx.afterDispatch?.(row.number, effect.key);
    results.push(await reconcile(effect, pending, true));
  }
  return results;
}
