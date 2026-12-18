import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createHistoryEvidenceReader, createHistoryIndex, HistoryIndexError, historyIndexLimits as limits,
  type HistoryIndexRecord } from '../src/issue-history-index.ts';
import type { HistoryQuery } from '../src/issue-history-candidates.ts';

const repo = { id: '42', slug: 'fixture/history' };
const other = { id: '43', slug: 'fixture/other' };
const issue = (number: number, title: string, body = '', sourceVersion = 1): HistoryIndexRecord =>
  ({ repository: repo, kind: 'issue', state: 'open', number, title, body, sourceVersion });
const pull = (number: number, state: 'open' | 'closed' | 'merged', title: string, body = ''): HistoryIndexRecord =>
  ({ repository: repo, kind: 'pull', state, number, title, body, sourceVersion: 1 });
const query = (title: string, body = '', repository = repo, number = 999): HistoryQuery =>
  ({ repository, subject: { number, revision: 'a'.repeat(64), title, body } });
const rejects = (call: () => unknown, code: string) =>
  assert.throws(call, (error: unknown) => error instanceof HistoryIndexError && error.code === code && error.message === code);

test('file-backed FTS5 resumes an uncapped backfill and finds older history across all states', () => {
  const directory = mkdtempSync(join(tmpdir(), 'nightcrew-history-index-'));
  const file = join(directory, 'history.sqlite');
  let db = new DatabaseSync(file);
  try {
    let index = createHistoryIndex(db, repo);
    const subject = query('An unrelated headline', 'Saw E_QUEUE[7]');
    assert.equal(index.search(subject).progress.status, 'unstarted');
    const first = index.start({ expected: index.progress().position, snapshot: 'snapshot-1', mode: 'backfill' });
    const partial = index.applyPage({ expected: first.position, complete: false, nextCursor: 'older /+=',
      records: [issue(95, 'No shared terms'), pull(90, 'open', 'Open PR', 'E_NOISE[1]')] });
    assert.equal(partial.status, 'partial');
    assert.equal(index.search(subject).progress.status, 'partial');
    assert.deepEqual(index.search(subject).candidates, []);
    db.close();
    db = new DatabaseSync(file);
    index = createHistoryIndex(db, repo);
    assert.deepEqual(index.progress(), partial);
    assert.equal(index.progress().position.cursor, 'older /+=');
    const final = index.applyPage({ expected: index.progress().position, complete: true, watermark: 'through-1', records: [
      pull(4, 'closed', 'Abandoned retry patch', 'Worker.flush'),
      { ...issue(7, 'Wait for the queue', 'E_QUEUE[7]'), state: 'closed' },
      pull(88, 'merged', 'Fix a flaky task', 'E_QUEUE[7]'),
    ] });
    assert.equal(final.status, 'ready');
    assert.equal(final.position.page, 2);
    assert.equal(final.watermark, 'through-1');
    assert.deepEqual(final.coverage, { indexed: 5, fullyIndexed: 5, clipped: 0 });
    const results = index.search(subject);
    assert.deepEqual(results.candidates.map(row => [row.kind, row.state, row.number]), [
      ['issue', 'closed', 7], ['pull', 'merged', 88],
    ]);
    assert.deepEqual(index.search(query('Separate symptom', 'Worker.flush')).candidates.map(row => [row.number, row.state]), [[4, 'closed']]);
    assert.deepEqual(index.search(query('Open PR', 'E_NOISE[1]', repo, 89)).candidates.map(row => [row.number, row.state]), [[90, 'open']]);
    assert.ok(!index.search(query('Open PR', 'E_NOISE[1]', repo, 90)).candidates.some(row => row.number === 90));
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('long originals survive verbatim but only prefixes are searchable; evidence requires an exact scoped revision', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const index = createHistoryIndex(db, repo);
    const start = index.start({ expected: index.progress().position, snapshot: 'full', mode: 'backfill' });
    const clipped = issue(6, `Distinct headline ${'a'.repeat(limits.title)} hiddentitle`,
      `🎫 alpha\r\nsecond line\r\n${'b'.repeat(limits.body)} hiddenbody\r\n`);
    index.applyPage({ expected: start.position, complete: true, watermark: 'mark', records: [clipped, issue(5, 'Small neighbor')] });
    const result = index.search(query('Distinct alpha'));
    assert.deepEqual(result.progress.coverage, { indexed: 2, fullyIndexed: 1, clipped: 1 });
    const match = result.candidates[0]!;
    assert.equal(result.searchableClipped, 1);
    const excludingSelf = index.search(query('Distinct alpha', '', repo, 6));
    assert.equal(excludingSelf.searchableClipped, 0);
    assert.equal(excludingSelf.progress.coverage.clipped, 1);
    assert.deepEqual(excludingSelf.candidates, []);
    assert.equal(match.number, 6);
    assert.deepEqual(match.clipped, ['title', 'body']);
    assert.deepEqual(index.search(query('hiddentitle hiddenbody')).candidates, []);
    assert.ok(!JSON.stringify(result).includes('Distinct'));
    const read = createHistoryEvidenceReader(db, repo);
    assert.deepEqual(read({ number: match.number, revision: match.revision }), {
      repository: repo, kind: 'issue', state: 'open', number: 6, title: clipped.title, body: clipped.body,
    });
    assert.equal(read({ number: match.number, revision: 'b'.repeat(64) }), null);
    assert.equal(createHistoryEvidenceReader(db, other)(match), null);
  } finally { db.close(); }
});

test('FTS produces bounded stable ties, weights distinct title matches, and binds literal query terms', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const index = createHistoryIndex(db, repo);
    const start = index.start({ expected: index.progress().position, snapshot: 'scores', mode: 'backfill' });
    const records = Array.from({ length: 11 }, (_, i) => issue(i + 1, 'Repeated reports', 'quantum '.repeat(i + 1)));
    records.push(issue(12, 'Quantum'));
    index.applyPage({ expected: start.position, complete: true, watermark: 'mark', records: records.reverse() });
    const hits = index.search(query('Quantum quantum'));
    assert.equal(hits.truncated, true);
    assert.deepEqual(hits.candidates.map(row => row.number), [12, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(hits.candidates.map(row => row.score), [4, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(index.search(query('" OR NEAR(unknown) {scope}: "*')).candidates, []);
    assert.equal(index.search(query('x'.repeat(limits.title + 1))).queryClipped, true);
    assert.equal(index.search(query('One', Array.from({ length: 30 }, (_, i) => `word${i}`).join(' '))).queryTermsLimited, true);
  } finally { db.close(); }
});

test('ready-empty is explicit and only a trusted opt-in expands fixed synonym groups', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const index = createHistoryIndex(db, repo);
    const start = index.start({ expected: index.progress().position, snapshot: 'first', mode: 'backfill' });
    const empty = index.applyPage({ expected: start.position, complete: true, watermark: 'first-end', records: [] });
    assert.equal(empty.status, 'ready-empty');
    const refresh = index.start({ expected: empty.position, snapshot: 'follow-up', mode: 'refresh', fromWatermark: 'first-end' });
    index.applyPage({ expected: refresh.position, complete: true, watermark: 'second-end', records: [issue(8, 'Timed out')] });
    assert.deepEqual(index.search(query('Timeout')).candidates, []);
    const approved = createHistoryIndex(db, repo, { approvedSynonyms: ['timeout'] });
    assert.equal(approved.search(query('Timeout')).candidates[0]?.number, 8);
  } finally { db.close(); }
});

test('refresh scopes positions and watermarks and cannot replace a newer revision with old overlap', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const index = createHistoryIndex(db, repo);
    const isolated = createHistoryIndex(db, other);
    const start = index.start({ expected: index.progress().position, snapshot: 'first', mode: 'backfill' });
    const own = issue(10, 'Quantum current', 'CRLF\r\n', 5);
    const ready = index.applyPage({ expected: start.position, complete: true, watermark: 'end-1', records: [own, own] });
    assert.equal(ready.coverage.indexed, 1);
    const existing = index.search(query('Quantum')).candidates[0]!;
    const otherStart = isolated.start({ expected: isolated.progress().position, snapshot: 'first', mode: 'backfill' });
    isolated.applyPage({ expected: otherStart.position, complete: true, watermark: 'other-end',
      records: [{ ...issue(10, 'Quantum alien'), repository: other }] });
    assert.equal(index.search(query('Quantum')).candidates.length, 1);
    assert.equal(index.search(query('alien')).candidates.length, 0);
    assert.equal(isolated.search(query('current', '', other)).candidates.length, 0);
    rejects(() => index.search(query('Quantum', '', other)), 'invalid-query');
    rejects(() => index.start({ expected: ready.position, snapshot: 'wrong', mode: 'refresh', fromWatermark: 'other-end' }), 'invalid-start');
    rejects(() => index.start({ expected: isolated.progress().position, snapshot: 'wrong', mode: 'reconcile' }), 'stale-position');
    const refresh = index.start({ expected: ready.position, snapshot: 'refresh', mode: 'refresh', fromWatermark: 'end-1' });
    rejects(() => index.applyPage({ expected: start.position, complete: true, watermark: 'old', records: [] }), 'stale-position');
    const final = index.applyPage({ expected: refresh.position, complete: true, watermark: 'end-2',
      records: [issue(10, 'Outdated', '', 4), issue(9, 'Older visible record')] });
    assert.equal(final.status, 'ready');
    assert.equal(final.coverage.indexed, 2);
    assert.deepEqual(index.search(query('Quantum')).candidates, [existing]);
    assert.deepEqual(index.search(query('Outdated')).candidates, []);
  } finally { db.close(); }
});

test('invalid pages and snapshot conflicts do not advance; a fresh reconciliation keeps the mirror while rebuilding coverage', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const index = createHistoryIndex(db, repo);
    const start = index.start({ expected: index.progress().position, snapshot: 'unstable', mode: 'backfill' });
    const known = issue(10, 'Known initial');
    const partial = index.applyPage({ expected: start.position, complete: false, nextCursor: 'next', records: [known] });
    const read = createHistoryEvidenceReader(db, repo);
    const ref = index.search(query('Known')).candidates[0]!;
    const complete = (records: readonly HistoryIndexRecord[]) => index.applyPage({ expected: partial.position,
      complete: true, watermark: 'not-acknowledged', records });
    rejects(() => complete([{ ...issue(9, 'Foreign'), repository: other }]), 'invalid-page');
    rejects(() => complete([issue(10, 'Known replay')]), 'invalid-page');
    rejects(() => complete([issue(0, 'Bad identity')]), 'invalid-page');
    rejects(() => complete([{ ...issue(9, 'Bad state'), state: 'merged' } as HistoryIndexRecord]), 'invalid-page');
    rejects(() => complete(Array.from({ length: limits.pageItems + 1 }, () => issue(9, 'Too many'))), 'invalid-page');
    rejects(() => complete([issue(9, 'Too big', 'a'.repeat(limits.payloadBytes / 2))]), 'payload-limit');
    const longBody = 'a'.repeat(limits.body);
    rejects(() => complete([issue(9, 'Conflicting', `${longBody}a`), issue(9, 'Conflicting', `${longBody}b`)]), 'snapshot-conflict');
    assert.deepEqual(index.progress(), partial);
    assert.equal(read(ref)?.title, known.title);
    const restarted = index.start({ expected: partial.position, snapshot: 'confirmed', mode: 'reconcile' });
    assert.equal(restarted.status, 'partial');
    assert.equal(restarted.coverage.indexed, 1);
    assert.equal(restarted.position.cursor, null);
    rejects(() => complete([issue(9, 'Ignored stale continuation')]), 'stale-position');
    rejects(() => index.applyPage({ expected: restarted.position, complete: true, watermark: 'end',
      records: [issue(9, 'Roll back earlier row'), issue(10, 'Conflicting current version')] }), 'snapshot-conflict');
    assert.deepEqual(index.progress(), restarted);
    assert.deepEqual(index.search(query('earlier')).candidates, []);
    const final = index.applyPage({ expected: restarted.position, complete: true, watermark: 'end',
      records: [issue(10, 'Known edited', '', 2), issue(9, 'Confirmed older')] });
    assert.equal(final.status, 'ready');
    assert.equal(final.coverage.indexed, 2);
    assert.equal(read(ref), null);
    assert.equal(index.search(query('Known')).candidates[0]?.number, 10);
  } finally { db.close(); }
});

test('SQLite failure rolls back FTS rows, evidence and the cursor together', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const index = createHistoryIndex(db, repo);
    const start = index.start({ expected: index.progress().position, snapshot: 'one', mode: 'backfill' });
    db.exec(`CREATE TRIGGER fail_history_page BEFORE UPDATE ON issue_history_v1_progress
      WHEN NEW.page > OLD.page BEGIN SELECT RAISE(ABORT,'fixture private text'); END`);
    const apply = () => index.applyPage({ expected: start.position, complete: true, watermark: 'done', records: [issue(8, 'Quantum')] });
    rejects(apply, 'database-error');
    assert.deepEqual(index.progress(), start);
    assert.deepEqual(index.search(query('Quantum')).candidates, []);
    assert.equal(db.prepare('SELECT count(*) AS n FROM issue_history_v1_record').get()?.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM issue_history_v1_fts').get()?.n, 0);
    db.exec('DROP TRIGGER fail_history_page');
    assert.equal(apply().status, 'ready');
    assert.equal(index.search(query('Quantum')).candidates[0]?.number, 8);
  } finally { db.close(); }
});