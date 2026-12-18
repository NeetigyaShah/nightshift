import type { Finding } from './issue-history-review.ts';
import { groups, hashTriage, id, record, utc, type TriageConfig } from './issue-triage-config.ts';
import type { IssueGitHub } from './issue-triage-github.ts';
import { TriageFault } from './issue-triage-http.ts';
import { checkLabelPolicy, decodeIssue, type IssueView } from './issue-triage-intake.ts';
import type { Case, EffectRecord, EffectView, TriageJournal } from './issue-triage-journal.ts';
import { withoutCredentials } from './triage-model.ts';

type Context = {
  journal: TriageJournal; row: Case; remote: IssueGitHub; config: TriageConfig; slug: string; now: () => number;
  assertOwned: () => void; assertPolicy?: () => Promise<void>; revalidate?: () => Promise<void>;
  afterDispatch?: (number: number, key: string) => void;
};
const label = 'duplicate';
const labelKey = `label:${label}`;
const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

/** Invocation is the coordinator's opt-in: only after durable same-repo canonical assignment. */
export async function publishHistory(finding: Finding, ctx: Context): Promise<EffectView[]> {
  const { journal, row, remote, config, slug, now, assertOwned } = ctx;
  const { repositoryId, policy, app } = config;
  const target = finding.target;
  if (finding.status === 'duplicate' && target?.kind === 'issue' && target.state === 'closed') {
    return [{ effect: 'history-reply', status: 'not-attempted', reason: 'canonical-issue-closed' }];
  }
  if (finding.status !== 'duplicate' || target?.kind !== 'issue' || target.state !== 'open' ||
      !Number.isSafeInteger(target.number) || !id(target.number) || target.number === row.number ||
      !/^[a-f0-9]{64}$/.test(target.revision)) return [];
  const note = (effect: string, status: EffectView['status'], reason: string): EffectView => ({ effect, status, reason });
  assertOwned();
  if (!config.effects.reply || !config.effects.labels || !policy.allowReply) return [note('history-reply', 'not-attempted', 'writes-disabled')];
  const group = groups.find(name => policy.labels[name].includes(label));
  if (!group) return [note('history-reply', 'held', 'unknown-policy-label')];
  const reason = finding.basis
    ? `Two independent reviews found the same ${finding.basis === 'same-cause' ? 'failure mechanism' : 'requested behavior'} in both reports.`
    : finding.reason.trim();
  const reply = `Duplicate of #${target.number} — ${reason}`;
  const suffix = hashTriage([repositoryId, row.number]);
  const legacyMarker = `<!-- nightcrew-triage-v1:${suffix} -->`;
  const legacy = journal.effect(repositoryId, row.number, 'reply');
  const migrating = legacy?.payload === hashTriage(`${reply}\n\n${legacyMarker}`);
  const replyKey = migrating ? 'reply' : 'history-reply';
  if (!migrating && legacy && (legacy.status === 'intent' || legacy.status === 'held')) {
    return [note(replyKey, 'held', 'ambiguous-legacy-reply')];
  }
  // Publish only bounded plain evidence, not links, mentions, commands in markup, or credentials.
  if (!reason || reply.length > 360 || /[\p{C}\u2028\u2029<>@#\[\]\\]/u.test(reason) ||
      /:\/\/|\bwww\./i.test(reason) || !withoutCredentials(reply)) return [note(replyKey, 'held', 'reply-policy-refused')];
  if (row.scope !== journal.scope || row.url !== `https://github.com/${slug}/issues/${row.number}`) {
    return [note(replyKey, 'held', 'issue-scope-refused')];
  }

  const marker = migrating ? legacyMarker : `<!-- nightcrew-history-v1:${suffix} -->`;
  const expectedBody = `${reply}\n\n${marker}`;
  const results: EffectView[] = [];
  const effect = (key: string) => journal.effect(repositoryId, row.number, key);
  const hasLabel = (view: IssueView) => view.labels.some(name => same(name, label));
  const isBot = (raw: unknown) => {
    const user = record(raw);
    return id(user?.id) === app.botId && user?.login === app.botLogin && user.type === 'Bot';
  };
  async function liveIssue(number: number) {
    const raw = record(await remote.issue(number));
    const api = `https://api.github.com/repos/${slug.toLowerCase()}`;
    if (typeof raw?.url !== 'string' || raw.url.toLowerCase() !== `${api}/issues/${number}` ||
        typeof raw.repository_url !== 'string' || raw.repository_url.toLowerCase() !== api) throw new TriageFault('issue-scope-refused');
    const view = decodeIssue(raw, slug, config);
    if (!view || view.number !== number || view.bot) throw new TriageFault('issue-scope-refused');
    return view;
  }
  function checkOpen(view: IssueView) {
    if (view.state !== 'open' || view.locked || view.labels.some(name => policy.holdLabels.some(hold => same(hold, name)))) {
      throw new TriageFault('maintainer-hold');
    }
  }
  async function replyReceipts() {
    const matches: { id: string; body: string }[] = [];
    for (const raw of await remote.comments(row.number)) {
      const comment = record(raw), author = record(comment?.user), receipt = id(comment?.id);
      if (!comment || !author || !id(author.id) || typeof comment.body !== 'string' || !receipt) throw new TriageFault('unverifiable-comment-page');
      if (!isBot(author)) continue;
      if (comment.body.endsWith(`\n\n${marker}`) ||
          (comment.body.endsWith(`\n\n${legacyMarker}`) && /^Duplicate of #\d+\b/i.test(comment.body))) {
        matches.push({ id: receipt, body: comment.body });
      }
    }
    return matches;
  }
  async function checkEvents(hasReply: boolean) {
    const seen = new Set<string>();
    for (const value of await remote.issueEvents(row.number)) {
      const event = record(value), eventId = id(event?.id);
      if (!event || !eventId || seen.has(eventId) || typeof event.event !== 'string') throw new TriageFault('unverifiable-issue-events');
      seen.add(eventId);
      if (event.event === 'reopened') throw new TriageFault('issue-reopened');
      if (event.event === 'unmarked_as_duplicate' || (event.event === 'marked_as_duplicate' && !(hasReply && isBot(event.actor)))) {
        throw new TriageFault('duplicate-timeline-conflict');
      }
      if (event.event === 'unlabeled') {
        const name = record(event.label)?.name;
        if (typeof name !== 'string') throw new TriageFault('unverifiable-issue-events');
        if (same(name, label)) throw new TriageFault('duplicate-label-removed');
      }
    }
  }
  async function reconcile(key: string, pending: EffectRecord, dispatched: boolean) {
    let receipt: string | null = null;
    let reason = 'effect-outcome-unconfirmed';
    try {
      if (key === labelKey) {
        if (hasLabel(await liveIssue(row.number))) receipt = 'label-present';
      } else {
        const matches = await replyReceipts();
        if (matches.length === 1 && hashTriage(matches[0]!.body) === pending.payload) receipt = matches[0]!.id;
        else if (matches.length) reason = 'reply-marker-or-content-conflict';
      }
    } catch { reason = 'reconciliation-unavailable'; }
    assertOwned();
    if (receipt) reason = dispatched ? 'effect-confirmed' : 'effect-reconciled';
    journal.receipt(repositoryId, row.number, key, receipt ? 'confirmed' : 'held', reason, receipt, now());
    return note(key, receipt ? 'confirmed' : 'held', reason);
  }

  const replyPayload = hashTriage(expectedBody);
  for (const key of [replyKey, labelKey]) {
    const replying = key === replyKey;
    const payload = replying ? replyPayload : hashTriage(label);
    assertOwned();
    const previous = effect(key);
    if (previous && previous.payload !== payload) {
      results.push(note(key, 'held', 'effect-payload-conflict'));
      break;
    }
    if (previous?.status === 'confirmed') {
      results.push(note(key, 'not-attempted', 'effect-already-confirmed'));
      continue;
    }
    if (previous?.status === 'rejected') {
      const remaining = previous.updated - now();
      if (remaining > 0) throw new TriageFault('github-write-rate-rejected', remaining);
    } else if (previous) {
      const result = await reconcile(key, previous, false);
      results.push(result);
      if (result.status !== 'confirmed') break;
      continue;
    }

    let pending: EffectRecord | undefined;
    const beforeDispatch = async () => {
      await checkLabelPolicy(remote, config);
      const matches = await replyReceipts();
      const priorReply = effect(replyKey);
      if (replying ? matches.length !== 0 : priorReply?.status !== 'confirmed' || matches.length !== 1 ||
          matches[0]?.id !== priorReply.receipt || matches[0]?.body !== expectedBody) throw new TriageFault('reply-marker-or-content-conflict');
      const canonical = await liveIssue(target.number);
      checkOpen(canonical);
      // Keep the exact source/index v1 encoding (original text, null body normalized to empty, milliseconds).
      const updated = Date.parse(utc(canonical.updatedAt) ?? '');
      if (updated <= 0 || hashTriage([1, repositoryId, canonical.number, updated, 'issue', canonical.state,
        canonical.title, canonical.body]) !== target.revision) throw new TriageFault('stale-canonical-revision');
      const incoming = await liveIssue(row.number);
      checkOpen(incoming);
      if (incoming.revision !== row.revision) throw new TriageFault('stale-revision');
      if (hasLabel(incoming) || (replying && effect(labelKey))) throw new TriageFault('duplicate-label-conflict');
      if ((group === 'type' || group === 'priority') && incoming.labels.some(name => policy.labels[group].some(related => same(name, related)))) {
        throw new TriageFault('maintainer-label-conflict');
      }
      await checkEvents(!replying);
      await ctx.revalidate?.();
      await ctx.assertPolicy?.();
      assertOwned();
      journal.intent(row, repositoryId, key, payload, now());
      pending = effect(key);
      if (!pending) throw new TriageFault('effect-intent-missing');
      return assertOwned;
    };
    try {
      if (replying) await remote.postReply(row.number, reply, marker, beforeDispatch);
      else await remote.addLabel(row.number, label, beforeDispatch);
    } catch (error) {
      if (!pending) {
        if (error instanceof TriageFault && error.delayMs !== undefined) throw error;
        if (!(error instanceof TriageFault) || error.reason === 'response-size-or-format') {
          throw new TriageFault('effect-preflight-unavailable', 60_000);
        }
        const reason = error.reason;
        results.push(note(key, reason.startsWith('stale-') ? 'stale' : 'held', reason));
        break;
      }
      if (error instanceof TriageFault && error.reason === 'github-write-rate-rejected' && error.delayMs !== undefined) {
        assertOwned();
        journal.rejectRateLimit(repositoryId, row.number, key, now() + error.delayMs);
        throw error;
      }
      // Other errors may follow an accepted mutation. Read receipts; never repeat an ambiguous POST.
    }
    if (!pending) throw new TriageFault('effect-intent-missing');
    ctx.afterDispatch?.(row.number, key);
    const result = await reconcile(key, pending, true);
    results.push(result);
    if (result.status !== 'confirmed') break;
  }
  return results;
}
