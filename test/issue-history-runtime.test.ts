import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/types.ts';
import { triageScope, validateTriageConfig, type TriageConfig } from '../src/issue-triage-config.ts';
import { runIssueTriage, triageReport } from '../src/issue-triage-runtime.ts';

const key = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const triageKey = key(), historyKey = key(), workerToken = 'fixture-private-worker-token';
const triageRead = 'fixture-private-triage-token', historyRead = 'fixture-private-history-token';
const slug = 'fixture/triage', repoPath = `/repos/${slug}`, api = `https://api.github.com${repoPath}`;
const repo = { id: 42, full_name: slug, archived: false, disabled: false, has_issues: true };
const old = '2009-01-01T00:00:00Z';
const bug = 'The empty query branch rejects a valid default request.';
const pinned = Buffer.from([bug, 'The quickstart points readers at the obsolete settings filename.',
  'The service reads settings.json in its working directory.', 'The exporter does not include a bulk report control.'].join('\n'));
const blob = 'e2306b134e1089fec0beccf91d0cc99b24ba3ff6', commit = 'a'.repeat(40), tree = 'b'.repeat(40);
const historyRow = (number: number, title: string, body: string, updated_at = old) => ({ id: number + 1000, number, title, body,
  state: 'open', created_at: old, updated_at, url: `${api}/issues/${number}`, repository_url: api });

function fixture(enable = true) {
  const root = mkdtempSync(join(tmpdir(), 'nightcrew-history-runtime-'));
  let now = Date.now();
  const triage: TriageConfig = { repositoryId: '42', app: { id: '11', installationId: '22', botId: '77', botLogin: 'fixture-app[bot]' },
    startAt: new Date(now - 600_000).toISOString(), commit, evidence: [{ path: 'evidence.txt', startLine: 1, endLine: 4 }],
    policy: { version: 'fixture-v1', labels: { type: ['type: bug'], area: [], priority: [], platform: [] }, holdLabels: [], allowReply: false },
    worker: { origin: 'https://worker.example', route: 'fixture-route' }, effects: { labels: false, reply: false },
    ...(enable ? { history: { repositoryId: '42', repositorySlug: slug, app: { id: '31', installationId: '32' } } } : {}) };
  const config: Config = { stateDir: join(root, 'state'), repos: [{ slug, path: root, enabled: ['issue'] }], triage, publish: false };
  const triageRows = [historyRow(200, 'Newest symptom', 'Trace ZXY_ERROR[777] PRIVATE_REPORT_BODY', new Date(now - 90_000).toISOString()),
    historyRow(201, 'Irrelevant floating modal', 'Only mysterious shades', new Date(now - 90_000).toISOString())]
    .map(row => ({ ...row, html_url: `https://github.com/${slug}/issues/${row.number}`, labels: [], locked: false, user: { id: 99, type: 'User' } }));
  const archive = [historyRow(3, 'Ancient service shutdown', 'ZXY_ERROR[777] PRIVATE_OLD_BODY\r\n'),
    ...Array.from({ length: 9 }, (_, i) => historyRow(10 + i, 'Archived batch detail', 'Routine status'))];
  const newer = new Date(now - 60_000).toISOString();
  const newerPull = { ...historyRow(202, 'Reland parser compatibility', 'ZXY_ERROR[777]', newer),
    created_at: newer, url: `${api}/pulls/202`, merged_at: null, base: { repo } };
  const pullMarker = { ...historyRow(202, 'Marker only', '', newerPull.updated_at),
    created_at: newerPull.created_at, pull_request: { url: newerPull.url } };
  archive.push({ ...historyRow(203, 'Request defaults', 'ZXY_ERROR[777]', newerPull.updated_at), created_at: newerPull.created_at });
  const historyReads: { sort: string | null; page: number }[] = [], mints: unknown[] = [], unexpectedWrites: string[] = [];
  const leases = new Map<string, { role: string; nonce: string }>();
  const toggles = { refuse: false, historyKey: true, worker: true, reuseContext: false, interrupt: false, reopened: false };
  const replies: { id: number; body: string; user: { id: number; login: string; type: string } }[] = [];
  const published: string[] = [];
  const controls = { veto: undefined as string | undefined, edited: false, transient: false };
  const opinions: string[] = [];
  const observations = ['The parser drops the empty query argument.', 'A missing argument disables the fallback branch.'];
  const proof = { protocol: 'nightcrew-issue-ask-v1', freshContext: true, noCheckout: true, noTools: true, noHostSecrets: true,
    providerOnlyEgress: true, privateEphemeralState: true, enforcedLimits: true };
  const fetcher: typeof fetch = async (input, req) => {
    const url = new URL(String(input)), route = url.pathname, auth = new Headers(req?.headers).get('authorization');
    const data = req?.body ? JSON.parse(String(req.body)) : undefined;
    const json = (value: unknown) => Response.json(value);
    assert.equal(req?.redirect, 'error');
    if (url.origin === triage.worker.origin) {
      assert.equal(auth, `Bearer ${workerToken}`);
      if (route === '/v1/preflight') return json({ providerReady: true, nonce: data.nonce, proof: { ...proof, providerRoute: triage.worker.route } });
      if (route === '/v1/leases') {
        const leaseId = `fixture-history-lease-${leases.size + 1}`;
        leases.set(leaseId, { role: data.role, nonce: data.nonce });
        return json({ leaseId, expiresAt: new Date(Date.now() + 90_000).toISOString(), nonce: data.nonce,
          proof: { ...proof, role: data.role, providerRoute: triage.worker.route } });
      }
      const match = /^\/v1\/leases\/([^/]+)\/(run|release)$/.exec(route);
      assert.ok(match);
      const lease = leases.get(match[1]!);
      assert.equal(lease?.nonce, data.nonce);
      if (match[2] === 'release') return json({ released: true, treeStopped: true });
      if (data.stdin.includes('You independently review issue history')) {
        opinions.push(lease!.role);
        const quote = observations[Number(lease!.role === 'investigator')];
        const value = JSON.stringify({ matches: [{ number: 3, basis: 'same-cause',
          subject: { comment: '1200', quote }, candidate: { comment: '1003', quote } }] });
        return json({ nonce: data.nonce, providerRoute: triage.worker.route, treeStopped: true, code: 0,
          stdout: JSON.stringify({ session_id: toggles.reuseContext ? 'sess_repeated' : `sess_${match[1]}`,
            outcome: { status: 'completed' }, exit_classification: 'success',
            structured_output: { classification: { value: 'undetermined', citations: [] }, labels: [], answers: [{ value, citations: [] }] } }) });
      }
      const claim = (value: string) => ({ value, citations: [{ excerptId: 'E1', quote: bug }] });
      return json({ nonce: data.nonce, providerRoute: triage.worker.route, treeStopped: true, code: 0,
        stdout: JSON.stringify({ session_id: `sess_${match[1]}`, outcome: { status: 'completed' }, exit_classification: 'success',
          structured_output: { classification: claim('bug'), labels: [claim('type: bug')], answers: [] } }) });
    }
    assert.equal(url.origin, 'https://api.github.com');
    if (route === '/app') return json({ id: 11, slug: 'fixture-app' });
    if (route === '/app/installations/22') return json({ id: 22, app_id: 11, suspended_at: null,
      permissions: { issues: triage.effects.reply ? 'write' : 'read', contents: 'read' } });
    if (route === '/app/installations/32') return json({ id: 32, app_id: 31, suspended_at: null, permissions: { issues: 'read', pull_requests: 'read' } });
    if (route === '/app/installations/22/access_tokens' || route === '/app/installations/32/access_tokens') {
      assert.deepEqual(data.repository_ids, [42]);
      const forHistory = route.includes('/32/');
      if (!forHistory && data.permissions.issues === 'write') {
        assert.ok(triage.effects.reply);
        assert.deepEqual(data.permissions, { issues: 'write' });
        return json({ token: 'fixture-writer', expires_at: new Date(Date.now() + 240_000).toISOString(), permissions: data.permissions });
      }
      assert.deepEqual(data.permissions, forHistory ? { issues: 'read', pull_requests: 'read' } : { issues: 'read', contents: 'read' });
      mints.push(data.permissions);
      return json({ token: forHistory ? historyRead : triageRead, expires_at: new Date(Date.now() + 240_000).toISOString(), permissions: data.permissions });
    }
    if (auth === 'Bearer fixture-writer' && req?.method === 'POST') {
      assert.ok(triage.effects.reply);
      if (route === `${repoPath}/issues/200/comments`) {
        published.push('comment');
        replies.push({ id: 701, body: data.body, user: { id: 77, login: 'fixture-app[bot]', type: 'Bot' } });
        return json(replies[0]);
      }
      const current = triageRows.find(item => route === `${repoPath}/issues/${item.number}/labels`);
      assert.ok(current);
      published.push(data.labels[0]);
      const labels: { name: string }[] = current.labels;
      labels.push({ name: data.labels[0] });
      return json(labels);
    }
    if (req?.method !== 'GET') {
      unexpectedWrites.push(route);
      assert.fail('GitHub effects are not part of this fixture');
    }
    if (route === '/installation/repositories') return json({ total_count: 1, repositories: [repo] });
    if (route === repoPath) return json(repo);
    if (auth === `Bearer ${historyRead}`) {
      const comments = /\/issues\/(\d+)\/comments$/.exec(route);
      if (comments) return json([{ id: 1000 + Number(comments[1]), updated_at: old,
        body: observations.join(' ') + (controls.edited ? ' Edited.' : '') }]);
      assert.ok(route === `${repoPath}/issues` || route === `${repoPath}/pulls`);
      const sort = url.searchParams.get('sort'), page = Number(url.searchParams.get('page'));
      historyReads.push({ sort, page });
      if (toggles.refuse) return new Response('PRIVATE_REMOTE_REFUSAL', { status: 403 });
      const rows = route.endsWith('/pulls') ? [newerPull] : [...archive, ...triageRows, pullMarker];
      const order = sort === 'updated' ? 'updated_at' : 'created_at';
      const direction = url.searchParams.get('direction') === 'asc' ? 1 : -1;
      rows.sort((a, b) => direction * (Date.parse(a[order]) - Date.parse(b[order])));
      return json(rows.slice((page - 1) * 8, page * 8));
    }
    assert.equal(auth, `Bearer ${triageRead}`);
    if (decodeURIComponent(route) === '/users/fixture-app[bot]') return json({ id: 77, login: 'fixture-app[bot]', type: 'Bot' });
    if (route === `${repoPath}/labels`) return json(['type: bug', 'duplicate', 'hold'].map(name => ({ name })));
    if (route === `${repoPath}/issues/200/comments`) return json(replies);
    if (route === `${repoPath}/issues/200/events`) return json(toggles.reopened ? [{ id: 902, event: 'reopened' }] : []);
    if (route === `${repoPath}/issues/3` && controls.transient) return new Response(null, { status: 503 });
    if (route === `${repoPath}/issues/3`) return json({ ...archive.find(item => item.number === 3),
      html_url: `https://github.com/${slug}/issues/3`, labels: [], locked: false, user: { id: 98, type: 'User' } });
    if (route === `${repoPath}/git/commits/${commit}`) return json({ sha: commit, tree: { sha: tree } });
    if (route === `${repoPath}/git/trees/${tree}`) return json({ sha: tree, truncated: false, tree: [{ path: 'evidence.txt', sha: blob, type: 'blob', mode: '100644' }] });
    if (route === `${repoPath}/git/blobs/${blob}`) return json({ sha: blob, size: pinned.length, encoding: 'base64', content: pinned.toString('base64') });
    if (route === `${repoPath}/issues`) return json(triageRows);
    const row = triageRows.find(issue => `${repoPath}/issues/${issue.number}` === route);
    assert.ok(row, `unexpected read: ${route}`);
    return json(row);
  };
  const run = () => runIssueTriage(config, true, { fetch: fetcher, fixtureState: true, now: () => now,
    afterDispatch: (_, key) => { if (key === 'history-reply' && toggles.interrupt) throw new Error('stop'); },
    env: { NIGHTCREW_TRIAGE_APP_KEY: triageKey, NIGHTCREW_TRIAGE_WORKER_TOKEN: toggles.worker ? workerToken : undefined,
      NIGHTCREW_HISTORY_VETO: controls.veto, NIGHTCREW_HISTORY_APP_KEY: toggles.historyKey ? historyKey : undefined } });
  const report = () => triageReport(config, true);
  const finish = async () => {
    for (let i = 0; i < 24; i++) { await run(); const latest = report(); if (latest.history.status === 'complete') return latest; }
    assert.fail(`history never completed: ${JSON.stringify(report().history)}`);
  };
  return { config, triage, report, run, finish, archive, historyReads, mints, unexpectedWrites, toggles, opinions, replies, published, controls,
    close: () => rmSync(root, { recursive: true, force: true }), advance: (ms: number) => { now += ms; }, updated: () => new Date(now).toISOString() };
}

const privateData = /PRIVATE_(?:REPORT|OLD|REMOTE)|fixture-private|\bhs1\.|"cursor"|"watermark"\s*:\s*"hs1/;

test('a transient preflight backs off across restart and rechecks evidence before writing', async () => {
  for (const scenario of ['recover', 'veto', 'edit', 'edited-veto']) {
    const f = fixture();
    try {
      f.triage.history!.review = 'publish';
      f.triage.policy.labels.area = ['duplicate'];
      f.triage.policy.holdLabels = ['hold'];
      f.triage.policy.allowReply = true;
      f.triage.effects = { labels: true, reply: true };
      const veto = `42:200:1200:${'a'.repeat(64)}`;
      if (scenario === 'edited-veto') f.controls.veto = veto;
      f.controls.transient = true;
      await f.finish();
      f.controls.transient = false;
      await f.run();
      assert.equal(f.replies.length, 0);
      if (scenario === 'veto') f.controls.veto = veto;
      if (scenario === 'edit') f.controls.edited = true;
      f.advance(61_000);
      await f.run();
      const history = f.report().entries.find(row => row.issue.endsWith('/200'))?.history;
      assert.ok(history && 'review' in history);
      assert.deepEqual(f.published.filter(name => name !== 'type: bug'), scenario === 'recover' ? ['comment', 'duplicate'] : []);
      if (scenario === 'edited-veto') assert.equal(history.review?.finding.reason, 'maintainer-veto');
      if (scenario === 'veto') assert.equal(history.review?.effects?.at(-1)?.reason, 'history-authority-changed');
      if (scenario === 'edit') assert.equal(history.review?.effects?.at(-1)?.reason, 'discussion-changed');
    } finally { f.close(); }
  }
});

test('run to report recovers duplicate comment once and respects intervening reopen', async () => {
  for (const reopened of [false, true]) {
    const f = fixture();
    try {
      f.triage.history!.review = 'publish';
      f.triage.policy.labels.area = ['duplicate'];
      f.triage.policy.holdLabels = ['hold'];
      f.triage.policy.allowReply = true;
      f.triage.effects = { labels: true, reply: true };
      f.toggles.interrupt = true;
      await assert.rejects(f.finish(), /fixture-interrupted/);
      assert.match(f.replies[0]!.body, /^Duplicate of #3 /);
      f.toggles.interrupt = false;
      f.toggles.reopened = reopened;
      await f.run();
      await f.run();
      assert.deepEqual(f.published.filter(name => name !== 'type: bug'), reopened ? ['comment'] : ['comment', 'duplicate']);
      const history = f.report().entries.find(row => row.issue.endsWith('/200'))?.history;
      assert.ok(history && 'review' in history);
      assert.equal(history.review?.effects?.at(-1)?.reason, reopened ? 'issue-reopened' : 'effect-confirmed');
      assert.equal(f.opinions.length, 2);
    } finally { f.close(); }
  }
});

test('report-only adjudication persists independent evidence through restart and rejects shared contexts', async () => {
  for (const reuseContext of [false, true]) {
    const f = fixture();
    try {
      f.triage.history!.review = 'report';
      f.toggles.reuseContext = reuseContext;
      await f.finish();
      await f.run();
      const history = f.report().entries.find(row => row.issue.endsWith('/200'))?.history;
      assert.ok(history && 'review' in history);
      const review = history.review;
      assert.equal(review?.finding.status, reuseContext ? 'uncertain' : 'duplicate');
      assert.equal(review?.authoritativeUrl, reuseContext ? undefined : `https://github.com/${slug}/issues/3`);
      assert.deepEqual(f.opinions.sort(), ['detective', 'investigator']);
      assert.deepEqual(f.unexpectedWrites, []);
      assert.doesNotMatch(JSON.stringify(f.report()), privateData);
    } finally { f.close(); }
  }
});

test('opt-in run/report resumes partial history and finds older and newer candidates but not self, without affecting Issue #1', async () => {
  const f = fixture();
  try {
    assert.equal(f.report().history.status, 'not-ready');
    await f.run();
    const early = f.report();
    assert.equal(early.history.status, 'partial');
    assert.equal(early.history.indexed, 0);
    assert.equal(early.entries.find(row => row.issue.endsWith('/200'))?.history?.outcome, 'unavailable');
    assert.equal(f.historyReads.length, 1);
    const complete = await f.finish(); // Each run reopens the database and takes a new runner lease.
    assert.equal(complete.history.indexed, f.archive.length + 3);
    const confirmed = complete.entries.find(row => row.issue.endsWith('/200'))!;
    assert.equal(confirmed.decision?.classification.value, 'bug');
    assert.equal(confirmed.history?.outcome, 'candidates');
    if (confirmed.history?.outcome !== 'candidates') return;
    assert.deepEqual(confirmed.history.candidates.map(c => [c.number, c.kind, c.state]),
      [[3, 'issue', 'open'], [202, 'pull', 'open'], [203, 'issue', 'open']]);
    assert.match(confirmed.history.candidates[0]!.revision, /^[a-f0-9]{64}$/);
    assert.equal(complete.entries.find(row => row.issue.endsWith('/201'))?.history?.outcome, 'no-matches');
    assert.deepEqual(f.unexpectedWrites, []);
    assert.doesNotMatch(JSON.stringify(complete), privateData);
  } finally { f.close(); }
});

test('a shift and a refused read stay partial; a fresh reconcile and later refresh publish only committed coverage', async () => {
  const f = fixture();
  try {
    await f.run();
    f.archive.reverse();
    await f.run();
    assert.equal(f.report().history.reason, 'history-shifted');
    assert.equal(f.report().history.status, 'partial');
    const count = f.historyReads.length;
    await f.run();
    assert.equal(f.historyReads.length, count); // Durable backoff across process restarts.
    f.advance(60_000);
    f.toggles.refuse = true;
    await f.run();
    assert.equal(f.report().history.reason, 'history-app-or-source-refused');
    assert.equal(f.report().history.status, 'partial');
    assert.doesNotMatch(JSON.stringify(f.report()), privateData);
    f.toggles.refuse = false;
    f.advance(60_000);
    const ready = await f.finish();
    assert.equal(ready.history.status, 'complete');
    f.advance(5 * 60_000);
    const row = f.archive.find(item => item.number === 3)!;
    row.updated_at = f.updated();
    row.body += 'x'.repeat(4_100);
    f.advance(60_000);
    await f.run();
    const refreshing = f.report();
    assert.equal(refreshing.history.status, 'partial');
    assert.equal(refreshing.entries.find(entry => entry.issue.endsWith('/200'))?.history?.outcome, 'unavailable');
    const refreshed = await f.finish();
    assert.equal(refreshed.history.clipped, 1);
    assert.ok(f.historyReads.some(page => page.sort === 'updated'));
    const result = refreshed.entries.find(entry => entry.issue.endsWith('/200'))?.history;
    assert.equal(result?.outcome, 'candidates');
    if (result?.outcome === 'candidates') assert.deepEqual(result.candidates[0]?.clipped, ['body']);
    assert.equal(refreshed.entries.find(entry => entry.issue.endsWith('/201'))?.history?.outcome, 'inconclusive');
    assert.deepEqual(f.unexpectedWrites, []);
    assert.doesNotMatch(JSON.stringify(refreshed), privateData);
  } finally { f.close(); }
});

test('missing history key does not fall back to triage credentials; blocked model does not block the history slice', async () => {
  const f = fixture();
  try {
    f.toggles.historyKey = false;
    await f.run();
    assert.equal(f.report().history.reason, 'history-app-unavailable');
    assert.equal(f.report().entries.find(row => row.issue.endsWith('/200'))?.decision?.classification.value, 'bug');
    assert.deepEqual(f.historyReads, []);
    assert.deepEqual(f.mints, [{ issues: 'read', contents: 'read' }]);
    f.toggles.historyKey = true;
    f.toggles.worker = false;
    await assert.rejects(f.run()); // Preserve the original triage preflight failure.
    assert.equal(f.report().history.status, 'partial');
    assert.equal(f.historyReads.length, 1);
    assert.deepEqual(f.unexpectedWrites, []);
  } finally { f.close(); }
});

test('history settings are opt-in, repo-bound and independent from case scope', () => {
  const f = fixture(false);
  try {
    assert.deepEqual(f.report().history, { status: 'disabled' });
    const baseline = triageScope(f.config, validateTriageConfig(f.config));
    const history = { repositoryId: '42', repositorySlug: slug, app: { id: '31', installationId: '32' } };
    const check = (value: unknown) => validateTriageConfig({ ...f.config, triage: { ...f.triage, history: value } as TriageConfig });
    assert.equal(triageScope(f.config, check(history)), baseline);
    for (const bad of [{ ...history, repositoryId: '43' }, { ...history, repositorySlug: 'foreign/repo' },
      { ...history, app: { ...history.app, id: '11' } }, { ...history, app: { ...history.app, installationId: '22' } },
      { ...history, pem: 'not-configurable' }]) assert.throws(() => check(bad), /Invalid issue triage configuration/);
  } finally { f.close(); }
});