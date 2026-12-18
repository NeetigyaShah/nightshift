import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hashTriage } from '../src/issue-triage-config.ts';
import { TriageJournal } from '../src/issue-triage-journal.ts';
import { createIssueSweep, readIssueSweep } from '../src/issue-triage-sweep.ts';

const start = '2025-01-01T00:00:00.000Z';
const tied = '2025-01-01T01:00:00.000Z';
const now = Date.parse(tied) + 30_000; // The entire tie is exactly on the sweep ceiling.
const row = (number: number) => ({ id: number, number, updated_at: tied, title: `issue ${number}` });
type Row = ReturnType<typeof row>;

function fixture(count: number) {
  const dir = mkdtempSync(join(tmpdir(), 'nightcrew-sweep-'));
  let journal = new TriageJournal(dir, 'fixture', true);
  const rows = Array.from({ length: count }, (_, i) => row(i + 1));
  const reads: [string, number][] = [];
  let beforeRead: (() => void) | undefined;
  async function read(since: string, page: number, perPage: number) {
    reads.push([since, page]);
    beforeRead?.();
    return rows.filter(value => value.updated_at > since).sort((a, b) => a.updated_at.localeCompare(b.updated_at))
      .slice((page - 1) * perPage, page * perPage).map(value => ({ ...value }));
  }
  return {
    rows, reads,
    onRead(fn: () => void) { beforeRead = fn; },
    restart() { journal.close(); journal = new TriageJournal(dir, 'fixture', true); },
    close() { journal.close(); rmSync(dir, { recursive: true, force: true }); },
    count: () => journal.db.prepare('SELECT count(*) AS n FROM issue_triage_v1_case').get()?.n,
    numbers: () => journal.db.prepare('SELECT DISTINCT number FROM issue_triage_v1_case ORDER BY number').all().map(entry => entry.number),
    async poll(t = now, failSave = false) {
      const sweep = createIssueSweep(journal);
      const batch = await readIssueSweep(read, sweep.load(), start, journal.source()?.watermark ?? start, t);
      const entries = (batch.rows as Row[]).map(({ number, title, updated_at }) => ({ packet: null, issue: {
        number, title, body: '', url: `https://github.com/fixture/triage/issues/${number}`, updatedAt: updated_at,
        revision: hashTriage([number, title]), state: 'open' as const, locked: false, bot: false, labels: [],
      } }));
      journal.admitPoll(entries, batch.watermark, t, () => {}, () => {
        sweep.save(batch.cursor);
        if (failSave) throw new Error('fixture rollback');
      });
      return batch;
    },
  };
}

for (const count of [359, 360, 361, 781]) {
  test(`sweep admits ${count} tied rows with bounded reads and durable continuation`, async () => {
    const f = fixture(count);
    try {
      let batch = await f.poll();
      assert.equal(f.count(), Math.min(count, 360));
      assert.equal(f.reads.length, 24);
      assert.equal(batch.watermark, count > 359 ? start : tied);
      for (let i = 0; batch.cursor && i < 3; i++) {
        const anchor = batch.cursor.page;
        const before: number = f.reads.length;
        f.restart();
        batch = await f.poll(now + 120_000);
        assert.equal(f.reads[before]?.[1], anchor);
        assert.ok(f.reads.length - before <= 24);
      }
      assert.equal(batch.cursor, null);
      assert.equal(batch.watermark, tied);
      assert.deepEqual(f.numbers(), Array.from({ length: count }, (_, i) => i + 1));
      // A fresh overlapping sweep replays the same revisions without creating new effect candidates.
      const readCount = f.reads.length;
      batch = await f.poll(now + 120_000);
      assert.equal(f.reads[readCount]?.[0], new Date(Date.parse(tied) - 600_000).toISOString());
      while (batch.cursor) batch = await f.poll(now + 120_000);
      assert.equal(f.count(), count);
    } finally { f.close(); }
  });
}

test('a changed offset boundary rewinds after an update and deletion without skipping the old tail', async () => {
  const f = fixture(361);
  try {
    await f.poll();
    f.rows.shift(); // Delete an admitted row before the saved offset.
    f.rows[0]!.title = 'edited';
    f.rows[0]!.updated_at = '2025-01-01T01:01:00.000Z';
    f.restart();
    const rewind = await f.poll(now + 120_000);
    assert.equal(rewind.cursor?.page, 1);
    assert.equal(rewind.watermark, start);
    assert.equal(f.count(), 360);
    const complete = await f.poll(now + 120_000);
    assert.equal(complete.watermark, tied);
    assert.equal(complete.cursor, null);
    assert.equal(f.count(), 362); // Unseen #361 plus a new revision of #2, not 359 replays.
    assert.ok(f.numbers().includes(361));
  } finally { f.close(); }
});

test('a growing tail does not move the saved horizon or starve the next sweep', async () => {
  const f = fixture(361);
  try {
    await f.poll();
    const newer = '2025-01-01T01:01:00.000Z';
    for (let number = 362; number <= 722; number++) f.rows.push({ ...row(number), updated_at: newer });
    const complete = await f.poll(now + 120_000);
    assert.equal(complete.cursor, null);
    assert.equal(complete.watermark, tied);
    const next = await f.poll(now + 120_000);
    assert.equal(next.cursor?.ceiling, new Date(now + 90_000).toISOString());
    let batch = next;
    for (let i = 0; batch.cursor && i < 3; i++) batch = await f.poll(now + 120_000);
    assert.equal(batch.cursor, null);
    assert.equal(f.count(), 722);
  } finally { f.close(); }
});

test('double read rejects shifting pages and duplicate identities without committing anything', async () => {
  const f = fixture(361);
  try {
    f.onRead(() => { if (f.reads.length === 13) f.rows.shift(); });
    await assert.rejects(f.poll(), /github-pagination-unstable/);
    assert.equal(f.count(), 0);
    f.rows.splice(30, 0, { ...f.rows[29]! });
    await assert.rejects(f.poll(), /github-pagination-unstable/);
    assert.equal(f.count(), 0);
  } finally { f.close(); }
});

test('admission, watermark and offset roll back together if progress cannot commit', async () => {
  const f = fixture(361);
  try {
    await assert.rejects(f.poll(now, true), /fixture rollback/);
    assert.equal(f.count(), 0);
    f.restart();
    assert.equal((await f.poll()).cursor?.page, 12);
    assert.equal(f.reads[24]?.[1], 1);
  } finally { f.close(); }
});
