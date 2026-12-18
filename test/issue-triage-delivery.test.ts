import assert from 'node:assert/strict';
import { test } from 'node:test';
import { protocolFixture } from './fixtures/issue-triage-protocol.ts';

test('rejected POST honors Retry-After across restarts without blocking other issues', async () => {
  const f = await protocolFixture();
  try {
    f.issue(1, 'question'); f.issue(2, 'bug');
    f.toggles.rejectPost = 1;
    await f.run();
    const entry = (await f.report()).entries.find(row => row.issue.endsWith('/1'))!;
    assert.equal(entry.state, 'waiting');
    assert.equal(entry.effects[0]?.status, 'rejected');
    assert.deepEqual(f.effects, [{ number: 2, name: 'type: bug' }]);
    f.toggles.rejectPost = undefined;
    f.advance(359_000);
    await f.run();
    assert.equal(f.comments.size, 0);
    f.advance(1_000);
    await f.run(); await f.run();
    assert.equal(f.comments.get(1)?.length, 1);
    assert.equal(f.asks.length, 4);
    assert.equal((await f.report()).entries.find(row => row.issue.endsWith('/1'))?.effects[0]?.status, 'confirmed');
  } finally { await f.close(); }
});

test('maintainer hold during backoff vetoes a previously rejected label', async () => {
  const f = await protocolFixture();
  try {
    const issue = f.issue(1, 'bug'); f.toggles.rejectPost = 1;
    await f.run();
    issue.labels.push({ name: 'triage: hold' });
    f.toggles.rejectPost = undefined; f.advance(361_000);
    await f.run();
    assert.equal((await f.report()).entries[0]?.delivery[0]?.reason, 'maintainer-hold');
    assert.deepEqual(f.effects, []);
  } finally { await f.close(); }
});

test('unknown POST outcome reconciles an accepted reply but never guesses a retry', async () => {
  for (const accepted of [true, false]) {
    const f = await protocolFixture();
    try {
      f.issue(1, 'question');
      f.toggles.loseResponse = accepted; f.toggles.ambiguousPost = !accepted;
      await f.run();
      f.toggles.loseResponse = f.toggles.ambiguousPost = false;
      f.advance(400_000); await f.run();
      assert.equal((await f.report()).entries[0]?.effects[0]?.status, accepted ? 'confirmed' : 'held');
      assert.equal(f.effects.length, accepted ? 1 : 0);
    } finally { await f.close(); }
  }
});

test('mismatched pinned Git blob blocks before model calls or writes', async () => {
  const f = await protocolFixture();
  try {
    f.issue(1, 'bug'); f.toggles.corruptBlob = true;
    await assert.rejects(f.run(), /pinned-evidence-unavailable/);
    assert.deepEqual(f.asks, []); assert.deepEqual(f.effects, []);
  } finally { await f.close(); }
});
