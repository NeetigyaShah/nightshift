import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createHistoryAdmission } from '../src/issue-history-admission.ts';
import { hashTriage } from '../src/issue-triage-config.ts';
import { TriageJournal } from '../src/issue-triage-journal.ts';
import type { IssueTriagePacket } from '../src/issue-triage.ts';

const repository = { id: '42', slug: 'fixture/history' };
const scope = 'fixture-triage';
const clock = 42;
const title = 'Queue loses batch on restart';
const a = 'Restart drops the acknowledged queue batch because acknowledgement precedes the durable write.';
const b = 'The queue acknowledges the batch before the durable write, so a restart loses it.';
const c = 'Restart drops the acknowledged queue batch because the durable write goes to the wrong partition.';
const approve = (left: string, right: string) => JSON.stringify({ sameCause: true, leftQuote: left, rightQuote: right });
const reject = JSON.stringify({ sameCause: false });

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'nightcrew-admission-'));
  const journals: TriageJournal[] = [];
  const open = () => {
    const journal = new TriageJournal(root, scope, true);
    journals.push(journal);
    return journal;
  };
  t.after(() => {
    for (const journal of journals) if (journal.db.isOpen) journal.close();
    rmSync(root, { recursive: true, force: true });
  });
  const journal = open();
  function add(number: number, body: string, heading = title) {
    const issue = { number, revision: hashTriage([number, body, heading]), url: `https://github.com/${repository.slug}/issues/${number}`,
      title: heading, body };
    const packet: IssueTriagePacket = { version: 1, repository, issue, commit: 'a'.repeat(40), excerpts: [],
      policy: { version: 'fixture', labels: { type: [], area: [], priority: [], platform: [] }, allowReply: false }, providerRoute: 'fixture' };
    journal.admit({ issue: { ...issue, updatedAt: new Date(clock).toISOString(), state: 'open', labels: [], locked: false, bot: false }, packet }, clock);
    return journal.case(hashTriage([scope, number, issue.revision]))!;
  }
  const admission = (owner: TriageJournal, opinion: Parameters<typeof createHistoryAdmission>[3], assertOwned = () => {}) =>
    createHistoryAdmission(owner, repository.id, assertOwned, opinion, row => owner.packet(row), () => clock);
  return { journal, open, add, admission };
}

function bodies(prompt: string): { left: string; right: string } {
  return JSON.parse(prompt.split('\nDATA ')[1]!);
}

test('simultaneous reports reserve one canonical; the follower remains eligible for its own history review', async t => {
  const { journal, add, admission } = setup(t);
  const first = add(8, a), second = add(9, b, 'Acknowledgement precedes durable queue write');
  const roles: string[] = [];
  const gate = admission(journal, async (role, prompt) => {
    assert.deepEqual(bodies(prompt), { left: b, right: a });
    roles.push(role);
    return approve(b, a);
  });
  const receipts = await Promise.all([gate.admit(first), gate.admit(second)]);
  assert.deepEqual(receipts, [{ canonical: first.id }, { canonical: first.id }]);
  assert.deepEqual(roles.sort(), ['detective', 'investigator']);
  gate.settleFollower(second, journal.packet(second)!, clock, () => {});
  assert.deepEqual(journal.pending(clock).map(row => ({ ...row })), [{ id: first.id, generation: 0 }]);
  const saved = journal.case(second.id)!;
  const decision = journal.reviewed(saved)!;
  assert.equal(saved.reason, 'insufficient-evidence');
  assert.equal(decision.abstention, 'insufficient-evidence');
  assert.equal(decision.binding?.issue, second.number);
  assert.equal(decision.binding?.revision, second.revision);
  assert.equal(decision.binding?.packetSha256, hashTriage(journal.packet(second)));
  assert.deepEqual(decision.labels, []);
  assert.equal(decision.answer, null);
  assert.deepEqual(journal.historyPending('fixture-history', 1, 10).map(row => row.id), [second.id]);
  journal.saveCaseHistory(saved, 'fixture-history', 1, { outcome: 'candidates', candidates: [{ number: first.number,
    kind: 'issue', state: 'open', revision: first.revision, clipped: [] }], truncated: false, queryClipped: false, queryTermsLimited: false });
  assert.equal(journal.historyReviewNext('fixture-history', 1, 'publish', 0, clock)?.id, second.id);
});

test('same title and shared symptoms do not suppress different causes; unrelated reports need no opinions', async t => {
  const { journal, add, admission } = setup(t);
  const first = add(1, a), second = add(2, c), unrelated = add(3, 'Palette buttons render purple outlines.', 'Theme colors');
  let calls = 0;
  const gate = admission(journal, async role => {
    calls++;
    return role === 'detective' ? approve(c, a) : reject;
  });
  const rows = [first, second, unrelated];
  assert.deepEqual(await Promise.all(rows.map(row => gate.admit(row))), rows.map(row => ({ canonical: row.id })));
  assert.equal(calls, 2);
});

test('malformed opinions and invalid citations leave admission pending without a self-claim', async t => {
  const { journal, add, admission } = setup(t);
  const first = add(1, a), second = add(2, b);
  for (const malformed of ['not JSON', '{"sameCause":false,"extra":true}', '{"sameCause":true}',
    approve(title, a), approve(b, 'Invented evidence for the reported cause.')]) {
    const gate = admission(journal, async role => role === 'detective' ? malformed : approve(b, a));
    await gate.admit(first);
    assert.equal(await gate.admit(second), undefined);
    assert.equal(gate.claim(second), undefined);
    assert.ok(!journal.pending(clock).some(row => row.id === second.id));
    assert.ok(journal.pending(clock + 60_000).some(row => row.id === second.id));
  }
});

test('failed comparisons rotate behind later reports even if the next tick runs late', async t => {
  const { journal, add, admission } = setup(t);
  const first = add(1, a);
  const gate = admission(journal, async () => { throw new Error('offline'); });
  await gate.admit(first);
  const stalled = Array.from({ length: 8 }, (_, i) => add(i + 2, b));
  for (const row of stalled) await gate.admit(row);
  const next = add(10, b);
  const ready = journal.pending(clock + 90_000).filter(row => row.id !== first.id);
  assert.equal(ready[0]?.id, next.id);
  assert.equal(journal.case(stalled[0]!.id)?.retries, 0);
});

test('SQLite restart retries a pending admission after an opinion outage', async t => {
  const { journal, open, add, admission } = setup(t);
  const first = add(1, a), second = add(2, b);
  const offline = admission(journal, async role => {
    if (role === 'detective') throw new Error('opinion service unavailable');
    return approve(b, a);
  });
  assert.deepEqual(await offline.admit(first), { canonical: first.id });
  assert.equal(await offline.admit(second), undefined);
  assert.equal(offline.claim(second), undefined);
  journal.close();

  const reopened = open();
  const online = admission(reopened, async () => approve(b, a));
  const pending = reopened.case(second.id)!;
  assert.ok(!reopened.pending(clock + 59_999).some(row => row.id === pending.id));
  assert.ok(reopened.pending(clock + 60_000).some(row => row.id === pending.id));
  assert.equal(online.claim(pending), undefined);
  assert.deepEqual(await online.admit(pending), { canonical: first.id });
  assert.equal(online.claim(pending)?.canonical, first.id);
});

test('reopening SQLite reuses a confirmed claim without inference, but a changed revision needs a new claim', async t => {
  const { journal, open, add, admission } = setup(t);
  const first = add(1, a), second = add(2, b), gate = admission(journal, async () => approve(b, a));
  await gate.admit(first);
  await gate.admit(second);
  const edited = add(2, c);
  journal.close();
  const reopened = open();
  let calls = 0;
  const restarted = admission(reopened, async () => { calls++; return reject; });
  assert.equal((await restarted.admit(second))?.canonical, first.id);
  assert.equal(calls, 0);
  assert.deepEqual(await restarted.admit(edited), { canonical: edited.id });
  assert.equal(calls, 2);
});

test('competing admissions recheck canonical candidates after inference on separate connections', async t => {
  const { journal, open, add, admission } = setup(t);
  const other = open(), seed = add(1, c), first = add(2, a), second = add(3, b);
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  const primary = admission(journal, async () => reject);
  const concurrent = admission(other, async (_role, prompt) => {
    const { left, right } = bodies(prompt);
    if (right === c) { await paused; return reject; }
    return approve(left, right);
  });
  await primary.admit(seed);
  const deciding = concurrent.admit(second);
  assert.equal(concurrent.claim(second), undefined);
  try { assert.deepEqual(await primary.admit(first), { canonical: first.id }); }
  finally { release(); }
  assert.deepEqual(await deciding, { canonical: first.id });
});

test('a fenced-out opinion cannot commit even if both bodies support it', async t => {
  const { journal, add, admission } = setup(t);
  const first = add(1, a), second = add(2, b);
  const owner = journal.store.claim('admission-test', 'runner-one', 60_000)!;
  const gate = admission(journal, async () => { owner.release(); return approve(b, a); }, owner.assert);
  await gate.admit(first);
  await assert.rejects(gate.admit(second), /ownership lost/);
  assert.equal(gate.claim(second), undefined);
  const replacement = journal.store.claim('admission-test', 'runner-two', 60_000)!;
  assert.deepEqual(await admission(journal, async () => approve(b, a), replacement.assert).admit(second), { canonical: first.id });
});
