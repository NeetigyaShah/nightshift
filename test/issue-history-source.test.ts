import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createHistoryIndex } from '../src/issue-history-index.ts';
import { createHistorySource, HistorySourceError } from '../src/issue-history-source.ts';
import type { TriageConfig } from '../src/issue-triage-config.ts';
import { createIssueGitHub } from '../src/issue-triage-github.ts';

const scope = { id: '42', slug: 'fixture/history' };
const repo = { id: 42, full_name: scope.slug, archived: false, disabled: false, has_issues: true };
const prefix = `/repos/${scope.slug}`, api = `https://api.github.com${prefix}`;
const clock = Date.parse('2025-01-01T12:00:00Z');
const old = '2009-05-05T12:00:00Z';
const settings: TriageConfig = { repositoryId: scope.id, app: { id: '10', installationId: '11', botId: '12', botLogin: 'history[bot]' },
  effects: { labels: false, reply: false }, startAt: old, commit: 'a'.repeat(40), evidence: [],
  policy: { labels: { type: [], area: [], priority: [], platform: [] }, version: 'v1', allowReply: false, holdLabels: [] },
  worker: { origin: 'https://unused.invalid', route: 'unused' } };
const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const token = 'fixture-private-app-token';
const issue = (number: number, updated_at = old, body: string | null = null) => ({ id: number + 1000, number,
  state: 'open', created_at: old, updated_at, title: `Report ${number}`, body, repository_url: api, url: `${api}/issues/${number}` });
const pull = (number: number, state: 'open' | 'closed' | 'merged', updated_at = old) => ({ ...issue(number, updated_at),
  url: `${api}/pulls/${number}`, state: state === 'merged' ? 'closed' : state, merged_at: state === 'merged' ? updated_at : null, base: { repo } });
const marker = (number: number, updated_at = old) => ({ ...issue(number, updated_at), pull_request: { url: `${api}/pulls/${number}` } });

type Row = ReturnType<typeof issue> | ReturnType<typeof pull> | ReturnType<typeof marker>;
function fixture(issues: Row[], pulls: Row[] = [], historyGrant = true) {
  const reads: { list: string; page: number; sort: string }[] = [];
  const mints: unknown[] = [];
  let now = clock;
  let beforePage: ((list: string, page: number) => Response | undefined) | undefined;
  const json = (value: unknown) => Response.json(value);
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    const auth = new Headers(init?.headers).get('authorization');
    if (url.pathname === '/app/installations/11') {
      assert.equal(init?.method, 'GET');
      return json({ id: 11, app_id: 10, suspended_at: null, permissions: { metadata: 'read', issues: 'read', contents: 'read',
        ...(historyGrant ? { pull_requests: 'read' } : {}) } });
    }
    if (url.pathname === '/app/installations/11/access_tokens') {
      assert.equal(init?.method, 'POST');
      const input = JSON.parse(String(init.body));
      assert.deepEqual(input.repository_ids, [42]);
      mints.push(input.permissions);
      return json({ token, expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: input.permissions });
    }
    if (url.pathname === '/app') return json({ id: 10, slug: 'history' });
    assert.equal(auth, `Bearer ${token}`);
    assert.equal(init?.method, 'GET');
    if (url.pathname === '/installation/repositories') return json({ total_count: 1, repositories: [repo] });
    if (url.pathname === prefix) return json(repo);
    if (url.pathname === '/users/history%5Bbot%5D') return json({ id: 12, login: 'history[bot]', type: 'Bot' });
    assert.ok([`${prefix}/issues`, `${prefix}/pulls`].includes(url.pathname));
    assert.equal(url.searchParams.get('state'), 'all');
    assert.equal(url.searchParams.has('since'), false);
    const list = url.pathname.endsWith('/issues') ? 'issues' : 'pulls';
    const page = Number(url.searchParams.get('page')), perPage = Number(url.searchParams.get('per_page'));
    const sort = url.searchParams.get('sort')!;
    assert.equal(perPage, 8);
    assert.equal(url.searchParams.get('direction'), sort === 'created' ? 'asc' : 'desc');
    reads.push({ list, page, sort });
    const fault = beforePage?.(list, page);
    if (fault) return fault;
    const key = sort === 'created' ? 'created_at' : 'updated_at';
    const rows = [...(list === 'issues' ? issues : pulls)].sort((a, b) =>
      sort === 'created' ? Date.parse(a[key]) - Date.parse(b[key]) : Date.parse(b[key]) - Date.parse(a[key]));
    return json(rows.slice((page - 1) * perPage, page * perPage));
  };
  return { reads, mints, fetcher, setNow(value: number) { now = value; },
    onPage(fn?: typeof beforePage) { beforePage = fn; },
    source(db: DatabaseSync) { return createHistorySource({ db, slug: scope.slug, settings, credential: pem, fetcher, now: () => now }); } };
}

type Source = ReturnType<typeof createHistorySource>;
async function stage(source: Source) {
  for (let i = 0; i < 80; i++) {
    const p = source.progress()!;
    if (p.position.phase === 'delivery') return p;
    await source.advance(p.position);
  }
  assert.fail('Fixture did not reach delivery');
}
const fault = (code: string) => (error: unknown) => error instanceof HistorySourceError && error.code === code && error.message === code;

test('authorized full traversal stages tied pages across file restart and delivers descending bounded pages with old mixed history', async () => {
  const date = old, body = '🎫 original\r\nsecond line\r\n';
  const issues = Array.from({ length: 42 }, (_, i): Row => issue(i + 10));
  issues.push({ ...issue(3, date, body), state: 'closed' }, marker(2), marker(5), marker(7));
  const fixtureData = fixture(issues, [pull(2, 'merged'), pull(7, 'closed'), pull(5, 'open')]);
  const directory = mkdtempSync(join(tmpdir(), 'nightcrew-history-source-'));
  const path = join(directory, 'history.sqlite');
  let db = new DatabaseSync(path);
  try {
    let index = createHistoryIndex(db, scope), source = fixtureData.source(db);
    let p = index.start({ mode: 'backfill', snapshot: 'complete-history', expected: index.progress().position });
    const start = source.begin(p);
    const first = await source.advance(start.position);
    assert.deepEqual([first.position.page, first.staged], [2, 8]);
    assert.throws(() => source.indexPage(p), fault('stale-generation'));
    db.close();
    db = new DatabaseSync(path);
    index = createHistoryIndex(db, scope); source = fixtureData.source(db);
    assert.deepEqual(source.progress(), first);
    assert.equal((await stage(source)).staged, 46);
    const top = source.indexPage(p);
    assert.equal(top.complete, false);
    assert.deepEqual(top.records.map(row => row.number), Array.from({ length: 40 }, (_, i) => 51 - i));
    p = index.applyPage(top);
    db.close();
    db = new DatabaseSync(path);
    index = createHistoryIndex(db, scope); source = fixtureData.source(db);
    assert.throws(() => source.indexPage({ ...p, position: { ...p.position, cursor: `${p.position.cursor}bad` } }), fault('stale-generation'));
    const tail = source.indexPage(index.progress());
    assert.deepEqual(tail.records.map(row => [row.number, row.kind, row.state]), [
      [11, 'issue', 'open'], [10, 'issue', 'open'], [7, 'pull', 'closed'], [5, 'pull', 'open'], [3, 'issue', 'closed'], [2, 'pull', 'merged'],
    ]);
    assert.equal(tail.records.find(row => row.number === 3)?.body, body);
    assert.equal(tail.complete, true);
    assert.equal(index.applyPage(tail).status, 'ready');
    assert.ok(fixtureData.reads.some(r => r.page > 1));
    assert.ok(fixtureData.mints.length > 0);
    for (const grants of fixtureData.mints) assert.deepEqual(grants, { issues: 'read', pull_requests: 'read' });
    assert.doesNotMatch(JSON.stringify(source.progress()), /fixture-private-app-token|original/);
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('shifted tied offsets persist refusal and require a fresh reconciliation generation', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const issues = Array.from({ length: 12 }, (_, i) => issue(i + 1));
    const f = fixture(issues);
    const index = createHistoryIndex(db, scope), source = f.source(db);
    const p = index.start({ mode: 'backfill', snapshot: 'unsettled', expected: index.progress().position });
    const start = source.begin(p);
    const first = await source.advance(start.position);
    issues.reverse(); // Same cohort timestamp, different offset boundaries.
    await assert.rejects(source.advance(first.position), fault('unstable-pages'));
    const held = source.progress()!;
    assert.equal(held.position.phase, 'shifted');
    assert.equal(held.staged, 8);
    assert.equal(index.progress().status, 'partial');
    assert.throws(() => source.indexPage(p), fault('stale-generation'));
    const reconcile = index.start({ mode: 'reconcile', snapshot: 'fresh', expected: p.position });
    source.begin(reconcile);
    await assert.rejects(source.advance(held.position), fault('stale-generation'));
    assert.ok(source.prune() > 0);
    await stage(source);
    assert.equal(index.applyPage(source.indexPage(reconcile)).coverage.indexed, 12);
  } finally { db.close(); }
});

test('the verification pass detects same-timestamp content drift, not just boundary or ID changes', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const issues = [issue(1, old, 'original'), issue(2)];
    const source = fixture(issues).source(db), index = createHistoryIndex(db, scope);
    const p = index.start({ mode: 'backfill', snapshot: 'drift', expected: index.progress().position });
    source.begin(p);
    for (let i = 0; i < 3; i++) await source.advance(source.progress()!.position);
    const verify = source.progress()!;
    assert.equal(verify.position.phase, 'issues-verify');
    issues[0]!.body = 'edited in the same clock tick';
    await assert.rejects(source.advance(verify.position), fault('unstable-pages'));
    assert.equal(source.progress()?.position.phase, 'shifted');
    assert.equal(index.progress().coverage.indexed, 0);
  } finally { db.close(); }
});

test('incremental traversal overlaps the last watermark, includes the boundary tie and defers above-ceiling changes', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const issues = [issue(30)], pulls: Row[] = [];
    const f = fixture(issues, pulls);
    const index = createHistoryIndex(db, scope), source = f.source(db);
    const backfill = index.start({ mode: 'backfill', expected: index.progress().position, snapshot: 'initial' });
    source.begin(backfill); await stage(source);
    const initial = index.applyPage(source.indexPage(backfill));
    assert.ok(initial.watermark);
    f.setNow(clock + 300_000);
    const at = (delta: number) => new Date(clock + delta).toISOString();
    const boundary = at(-630_000);
    issues.push(issue(21, at(0)), issue(20, at(280_000)), issue(5, boundary), issue(8, at(-630_001)), marker(3, boundary));
    pulls.push(pull(3, 'merged', boundary));
    const refresh = index.start({ mode: 'refresh', expected: initial.position, fromWatermark: initial.watermark, snapshot: 'overlap' });
    source.begin(refresh); await stage(source);
    const page = source.indexPage(refresh);
    assert.deepEqual(page.records.map(row => row.number), [21, 5, 3]);
    assert.equal(page.records.at(-1)?.state, 'merged');
    assert.equal(index.applyPage(page).coverage.indexed, 4);
    assert.ok(f.reads.some(r => r.list === 'pulls' && r.sort === 'updated'));
  } finally { db.close(); }
});

test('refusals, redirects and foreign pages do not advance or expose unsafe upstream data', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const f = fixture([issue(1)]);
    const index = createHistoryIndex(db, scope), source = f.source(db);
    const initial = source.begin(index.start({ mode: 'backfill', snapshot: 'refusal', expected: index.progress().position }));
    for (const [response, reason] of [
      [new Response('PRIVATE_UPSTREAM_ERROR', { status: 403 }), 'remote-refused'],
      [new Response(null, { status: 302, headers: { location: 'https://foreign.invalid/private' } }), 'remote-refused'],
      [new Response('PRIVATE_RATE_LIMIT', { status: 429, headers: { 'retry-after': '3' } }), 'remote-backoff'],
      [Response.json([{ ...issue(1), repository_url: 'https://api.github.com/repos/foreign/history', body: 'PRIVATE_FOREIGN' }]), 'invalid-page'],
    ] as const) {
      f.onPage(() => response);
      await assert.rejects(source.advance(initial.position), fault(reason));
      assert.deepEqual(source.progress(), initial);
    }
    f.onPage();
    const next = await source.advance(initial.position);
    assert.equal(next.staged, 1);
    assert.equal(next.position.page, 2);
  } finally { db.close(); }
});

test('default Issue #1 preflight mints no PR permission; history refuses an unprovisioned installation', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const f = fixture([], [], false);
    await createIssueGitHub(scope.slug, settings, pem, f.fetcher).preflight();
    assert.deepEqual(f.mints, [{ issues: 'read', contents: 'read' }]);
    const index = createHistoryIndex(db, scope), source = f.source(db);
    const initial = source.begin(index.start({ mode: 'backfill', snapshot: 'missing-grant', expected: index.progress().position }));
    await assert.rejects(source.advance(initial.position), fault('remote-refused'));
    assert.deepEqual(source.progress(), initial);
    assert.deepEqual(f.mints, [{ issues: 'read', contents: 'read' }]);
  } finally { db.close(); }
});