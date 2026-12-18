import assert from 'node:assert/strict';
import { test } from 'node:test';
import { historyCandidateLimits as limits, retrieveHistoryCandidates, scanHistoryCandidates,
  type HistoryCheckpoint, type HistoryPage, type HistoryQuery, type HistoryRecord } from '../src/issue-history-candidates.ts';

const repository = { id: '42', slug: 'fixture/history' };
const query: HistoryQuery = {
  repository,
  subject: { number: 999, revision: 'a'.repeat(64), title: 'Export queue stalls',
    body: '🎫 Worker.flush emitted E_QUEUE[7]; export never finishes.' },
  hints: [{ kind: 'symptom', text: 'export never finishes' }, { kind: 'symbol', text: 'Worker.flush' },
    { kind: 'error', text: 'E_QUEUE[7]' }],
};
const issue = (number: number, title = 'Export queue stalls', body = '', state: 'open' | 'closed' = 'open'): HistoryRecord =>
  ({ number, repository, kind: 'issue', state, title, body });
const pull = (number: number, body: string): HistoryRecord =>
  ({ number, repository, kind: 'pull', state: 'merged', title: 'Change retry handling', body });
const terminal = (records: readonly HistoryRecord[]): HistoryPage => ({ records, nextCursor: null, complete: true });
const next = (records: readonly HistoryRecord[], nextCursor: string): HistoryPage => ({ records, nextCursor, complete: false });

function fixture(pages: ReadonlyMap<string | null, HistoryPage>) {
  const reads: (string | null)[] = [], saved: HistoryCheckpoint[] = [];
  async function readPage(request: { cursor: string | null; snapshot: string; limit: number; repository: typeof repository }) {
    reads.push(request.cursor);
    assert.equal(request.snapshot, 'snapshot: pinned');
    assert.equal(request.limit, limits.pageItems);
    assert.deepEqual(request.repository, repository);
    const page = pages.get(request.cursor);
    assert.ok(page, `unexpected cursor: ${request.cursor}`);
    return page;
  }
  return { reads, saved, input: { query, snapshot: 'snapshot: pinned', readPage,
    async persist(checkpoint: HistoryCheckpoint) { saved.push(JSON.parse(JSON.stringify(checkpoint))); } } };
}

test('exact shared evidence outranks same-title, different behavior; citations select original text', () => {
  const merged = pull(35, '🎫 E_QUEUE[7] at Worker.flush; EXPORT never finishes.');
  const rows = [issue(8, 'Export queue stalls', 'Unrelated quota failure'),
    issue(9, 'Background hangs', 'Worker.flush', 'closed'), merged,
    issue(3, 'Other platform report', 'export never finishes'), issue(4, 'Unrelated', 'Worker.flushLater EE_QUEUE[7] E_QUEUE[7]suffix')];
  const result = retrieveHistoryCandidates(query, rows);
  assert.equal(result.status, 'ok');
  if (result.status !== 'ok') return;
  assert.deepEqual(result.candidates.map(c => [c.number, c.state, c.reasons.map(r => r.kind)]), [
    [35, 'merged', ['error', 'symbol', 'symptom']], [9, 'closed', ['symbol']], [3, 'open', ['symptom']], [8, 'open', ['title']],
  ]);
  const slices = result.candidates[0]!.reasons.flatMap(r => r.hits.map(({ subject, candidate }) => [
    query.subject[subject.field].slice(subject.offset, subject.offset + subject.length),
    merged[candidate.field].slice(candidate.offset, candidate.offset + candidate.length),
  ]));
  assert.deepEqual(slices, [['E_QUEUE[7]', 'E_QUEUE[7]'], ['Worker.flush', 'Worker.flush'], ['export never finishes', 'EXPORT never finishes']]);
  assert.equal(result.searched, 5);
  assert.equal(result.truncated, false);
  assert.ok(!JSON.stringify(result).includes('E_QUEUE[7]'));
});

test('pure ranking rejects invalid identities and states, drops conflicts, and breaks ties by number', () => {
  const rows: readonly HistoryRecord[] = [issue(7), issue(2), { ...issue(7), repository: { ...repository, slug: 'FIXTURE/History' } },
    issue(12), pull(12, 'E_QUEUE[7]'), issue(12), issue(999), issue(0), issue(1.5), issue(2 ** 53),
    { ...issue(16), repository: { id: '75', slug: repository.slug } },
    { ...issue(17), repository: { id: repository.id, slug: 'fixture/other' } },
    { ...pull(15, 'E_QUEUE[7]'), state: 'closed' } as HistoryRecord, issue(20, 'x'.repeat(241)),
    issue(21, 'Export queue stalls', 'x'.repeat(4001)), issue(22, 'This issue with error'),
    issue(23, 'Exporter queues have stalled'), issue(24, 'Unrelated', 'Other.Worker.flush Worker.flush.child')];
  const input = Object.freeze(rows.map(r => Object.freeze(r)));
  const result = retrieveHistoryCandidates(query, input);
  assert.deepEqual(retrieveHistoryCandidates({ ...query, hints: [...query.hints!].reverse() }, [...input].reverse()), result);
  assert.equal(result.status, 'ok');
  if (result.status !== 'ok') return;
  assert.deepEqual(result.candidates.map(c => c.number), [2, 7]);
  assert.equal(result.searched, 5);
  assert.equal(result.matched, 2);
  assert.deepEqual(retrieveHistoryCandidates(query, Array.from({ length: limits.pageItems + 1 }, (_, i) => issue(i + 1))), { status: 'record-limit' });
  assert.deepEqual(retrieveHistoryCandidates({ ...query, hints: [{ kind: 'symptom', text: 'export' }] }, []), { status: 'invalid-input' });
});

const full = (high: number) => Array.from({ length: limits.pageItems }, (_, i) => issue(high - i));

test('exact item/page boundary completes a full final page; shortlist truncation does not imply incomplete scan', async () => {
  const f = fixture(new Map([[null, next(full(120), 'p2')], ['p2', next(full(80), 'p3')], ['p3', terminal(full(40))]]));
  const result = await scanHistoryCandidates(f.input);
  assert.equal(result.status, 'complete');
  if (result.status !== 'complete') return;
  assert.equal(result.truncated, true);
  assert.equal(result.checkpoint.complete, true);
  assert.equal(result.checkpoint.searched, 120);
  assert.equal(result.checkpoint.matched, 120);
  assert.equal(result.checkpoint.pages, limits.pagesPerBatch);
  assert.deepEqual(result.checkpoint.candidates.map(c => c.number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(f.reads, [null, 'p2', 'p3']);
  assert.deepEqual(f.saved.map(c => [c.cursor, c.complete, c.searched]), [['p2', false, 40], ['p3', false, 80], [null, true, 120]]);
});

test('resumes beyond the first batch, finds an older merged match, and handles an empty terminal page', async () => {
  const f = fixture(new Map([[null, next(full(160), 'p2')], ['p2', next(full(120), 'p3')],
    ['p3', next(full(80), 'older /+==')], ['older /+==', next([issue(10), pull(1, 'E_QUEUE[7]'), issue(9)], 'end')],
    ['end', terminal([])]]));
  const first = await scanHistoryCandidates(f.input);
  assert.equal(first.status, 'partial');
  if (first.status !== 'partial') return;
  assert.equal(first.checkpoint.complete, false);
  assert.equal(first.truncated, true);
  assert.equal(first.checkpoint.searched, 120);
  assert.deepEqual(f.reads, [null, 'p2', 'p3']);
  const second = await scanHistoryCandidates({ ...f.input, checkpoint: f.saved.at(-1) });
  assert.equal(second.status, 'complete');
  if (second.status !== 'complete') return;
  assert.equal(second.truncated, true);
  assert.equal(second.checkpoint.searched, 123);
  assert.deepEqual(second.checkpoint.candidates.slice(0, 4).map(c => c.number), [1, 9, 10, 41]);
  assert.deepEqual(f.reads, [null, 'p2', 'p3', 'older /+==', 'end']);
  assert.deepEqual(await scanHistoryCandidates({ ...f.input, checkpoint: f.saved.at(-1) }), second);
  assert.equal(f.reads.length, 5);
  assert.equal(f.saved.length, 5);
});

test('source and save interruptions retain only acknowledged progress; resume reads the unacknowledged page', async () => {
  const f = fixture(new Map([[null, next([issue(20, 'Unrelated')], 'middle')],
    ['middle', next([issue(15, 'Unrelated')], 'old')], ['old', terminal([pull(1, 'E_QUEUE[7]')])]]));
  const first = await scanHistoryCandidates({ ...f.input, async readPage(request) {
    if (request.cursor === 'middle') throw new Error('fixture transient failure');
    return f.input.readPage(request);
  } });
  assert.equal(first.status, 'interrupted');
  if (first.status !== 'interrupted') return;
  assert.equal(first.reason, 'source-failed');
  assert.equal(first.truncated, false);
  assert.equal(first.checkpoint.complete, false);
  assert.deepEqual(first.checkpoint, f.saved[0]);
  const second = await scanHistoryCandidates({ ...f.input, checkpoint: f.saved.at(-1), async persist(checkpoint) {
    if (checkpoint.complete) throw new Error('fixture write failure');
    await f.input.persist(checkpoint);
  } });
  assert.equal(second.status, 'interrupted');
  if (second.status !== 'interrupted') return;
  assert.equal(second.reason, 'save-failed');
  assert.deepEqual(second.checkpoint, f.saved[1]);
  assert.equal(second.checkpoint.searched, 2);
  assert.equal(second.checkpoint.cursor, 'old');
  const third = await scanHistoryCandidates({ ...f.input, checkpoint: f.saved.at(-1) });
  assert.equal(third.status, 'complete');
  if (third.status !== 'complete') return;
  assert.equal(third.checkpoint.searched, 3);
  assert.equal(third.checkpoint.candidates[0]?.number, 1);
  assert.deepEqual(f.reads, [null, 'middle', 'old', 'old']);
  assert.equal(f.saved.length, 3);
});

test('rejects invalid pages without advancing the checkpoint or silently declaring complete', async () => {
  for (const rejected of [
    terminal(full(80).concat(issue(1))), // 41 items
    terminal([issue(81)]), // repeats a boundary record under a different cursor
    terminal([{ ...issue(35), repository: { ...repository, id: '43' } }]),
    terminal([{ ...issue(35), number: 0 }]),
    next([issue(35)], 'retry'), // same cursor
    next([], 'later'),
  ]) {
    const f = fixture(new Map([[null, next(full(120), 'retry')], ['retry', rejected]]));
    const result = await scanHistoryCandidates(f.input);
    assert.equal(result.status, 'interrupted');
    if (result.status !== 'interrupted') return;
    assert.equal(result.reason, 'invalid-page');
    assert.equal(result.checkpoint.cursor, 'retry');
    assert.equal(result.checkpoint.complete, false);
    assert.equal(f.saved.length, 1);
    assert.deepEqual(result.checkpoint, f.saved[0]);
  }
});

test('checkpoint binds authorization, issue revision and query, and adapter snapshot before any reads', async () => {
  const f = fixture(new Map([[null, terminal([issue(8)])]]));
  await scanHistoryCandidates(f.input);
  const checkpoint = f.saved.at(-1);
  assert.ok(checkpoint);
  for (const altered of [
    { query: { ...query, repository: { ...repository, id: '43' } } },
    { query: { ...query, subject: { ...query.subject, number: 1000 } } },
    { query: { ...query, subject: { ...query.subject, revision: 'b'.repeat(64) } } },
    { query: { ...query, hints: [] } },
    { snapshot: 'different-snapshot' },
    { checkpoint: { ...checkpoint, matched: 999 } },
  ]) {
    assert.deepEqual(await scanHistoryCandidates({ ...f.input, checkpoint, ...altered }), { status: 'invalid-checkpoint' });
  }
  assert.equal(f.reads.length, 1);
  assert.equal(f.saved.length, 1);
});