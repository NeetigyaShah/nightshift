import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { main } from '../src/cli.ts';
import { Store } from '../src/store.ts';

const sha = 'a'.repeat(40), rule = 'ts:S1192', branch = 'work/baseline', project = 'demo';
const path = 'src/demo.ts', component = `${project}:${path}`;
const row = (key: string) => ({ key, rule, project, component, line: 2, status: 'OPEN', issueStatus: 'OPEN',
  type: 'CODE_SMELL', impacts: [{ softwareQuality: 'MAINTAINABILITY', severity: 'LOW' }],
  updateDate: '2026-01-01T00:00:00+0000', message: 'PRIVATE_ISSUE_TEXT' });

async function fixture(t: TestContext, total = 1) {
  const root = await mkdtemp(join(tmpdir(), 'nightcrew-sonar-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state'), checkout = join(root, 'checkout'), file = join(root, 'config.json');
  await mkdir(checkout);
  const config = { stateDir, repos: [{ slug: 'demo/repo', path: checkout, sonarProject: project, enabled: [] }],
    sonarUrl: 'https://sonar.example/sonar', publish: false, sonarIntake: { branch, baselineSha: sha, rule, path } };
  const write = (input: unknown = config) => writeFile(file, JSON.stringify(input));
  await write();
  const requests: string[] = [];
  const settings = { analysis: 'analysis-1', sha, current: row('a'), type: 'CODE_SMELL', http: 0, malformed: false,
    missingRevision: false, source: 'first\nPRIVATE_SOURCE\nlast\n', hook: undefined as undefined | (() => Promise<void>) };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), q = url.searchParams, route = url.pathname.split('/').at(-2);
    assert.equal(url.origin, 'https://sonar.example');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-token');
    assert.equal(q.get('branch'), branch);
    if (route === 'project_analyses') {
      requests.push('analysis');
      assert.equal(q.get('project'), project);
      assert.equal(q.get('ps'), '1');
      if (settings.http) return new Response('PRIVATE_RESPONSE', { status: settings.http });
      return Response.json({ analyses: [{ key: settings.analysis, revision: settings.missingRevision ? undefined : settings.sha }] });
    }
    if (route === 'sources') {
      requests.push('source');
      assert.equal(q.get('key'), component);
      return new Response(settings.source);
    }
    assert.equal(route, 'issues');
    assert.equal(q.get('componentKeys'), project);
    for (const key of ['resolved', 'statuses', 'issueStatuses']) assert.equal(q.has(key), false);
    const pageIndex = Number(q.get('p')), pageSize = Number(q.get('ps'));
    const exact = q.get('issues');
    requests.push(exact ? `exact:${exact}` : `page:${pageIndex}`);
    if (!exact) {
      assert.equal(q.get('rules'), rule);
      if (settings.hook) await settings.hook();
    }
    if (settings.malformed) return Response.json({ issues: [] });
    const count = exact ? 1 : total;
    const issues = exact ? [settings.current] : Array.from({ length: Math.min(pageSize, count - (pageIndex - 1) * pageSize) }, (_, i) =>
      ({ ...row(pageIndex === 1 && i === 0 ? 'a' : `z-${pageIndex}-${i}`), type: settings.type }));
    return Response.json({ paging: { pageIndex, pageSize, total: count }, issues, components: [{ key: component, path }] });
  };
  const ports = { fetch: fetcher, fixtureState: true, env: { SONAR_TOKEN: 'fixture-token' } };
  return { settings, requests, write, config, stateDir,
    run: () => main(['run', '--config', file, '--once'], { sonarIntakePorts: ports }),
    async report() {
      let output = '';
      await main(['report', '--config', file], { sonarIntakePorts: ports, print: line => { output = line; } });
      assert.doesNotMatch(output, /PRIVATE_|fixture-token/);
      return JSON.parse(output);
    } };
}

test('CLI checkpoints one page per tick, reconfirms on restart and never dispatches a replay', async t => {
  const f = await fixture(t, 101);
  await f.run();
  assert.deepEqual(f.requests.splice(0), ['analysis', 'page:1', 'source', 'analysis']);
  assert.equal((await f.report()).coverage.nextPage, 2);
  await f.run();
  assert.deepEqual(f.requests.splice(0), ['analysis', 'page:2', 'source', 'analysis']);
  assert.equal((await f.report()).coverage.confirmed, false);
  await f.run();
  const { time: _first, ...first } = await f.report();
  assert.equal(first.coverage.confirmed, true);
  assert.equal(first.coverage.findingsSaved, 101);
  assert.equal(first.reason, 'issue-3-worker-to-publisher-handoff-missing');
  assert.equal(first.authority, 'none');
  assert.equal(first.selected.key, 'a');
  assert.deepEqual(f.requests.splice(0), ['analysis', 'exact:a', 'source', 'analysis']);
  await f.run();
  const { time: _second, ...second } = await f.report();
  assert.deepEqual(second, first);
  assert.deepEqual(f.requests, ['analysis', 'exact:a', 'source', 'analysis']);
  const store = new Store(f.stateDir);
  try {
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM cases').get()?.n, 0);
    const saved = store.db.prepare('SELECT checkpoint, report FROM sonar_intake').all();
    assert.equal(saved.length, 1);
    assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_|fixture-token|2026-01-01/);
  } finally { store.close(); }
});

test('changed status, update version or source before selection is held; stale analysis revokes even a completed inventory', async t => {
  for (const change of ['status', 'updated', 'source', 'analysis'] as const) {
    await t.test(change, async s => {
      const f = await fixture(s);
      await f.run();
      if (change === 'status') f.settings.current = { ...row('a'), status: 'ACCEPTED', issueStatus: 'ACCEPTED' };
      if (change === 'updated') f.settings.current.updateDate = '2026-01-02T00:00:00+0000';
      if (change === 'source') f.settings.source = 'different\nPRIVATE_SOURCE\nlast';
      if (change === 'analysis') { await f.run(); f.settings.analysis = 'analysis-2'; }
      f.requests.length = 0;
      await f.run();
      const report = await f.report();
      assert.equal(report.reason, change === 'analysis' ? 'snapshot-changed' : 'selected-finding-changed');
      assert.equal(report.selected, null);
      assert.equal(report.coverage.confirmed, false);
      assert.equal(f.requests.some(r => r.startsWith('page:')), false);
    });
  }
});

test('concurrent stale page result cannot overwrite the winning SQLite checkpoint and report', async t => {
  const f = await fixture(t);
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  f.settings.hook = async () => { enter(); await paused; };
  const first = f.run();
  await started;
  f.settings.hook = undefined;
  try { await f.run(); } finally { f.settings.malformed = true; release(); await first; }
  assert.equal((await f.report()).reason, 'awaiting-final-snapshot');
  assert.equal((await f.report()).coverage.pagesSaved, 1);
});

test('invalid or security evidence fails closed, and other lanes cannot coexist', async t => {
  for (const scenario of ['refused', 'redirect', 'oversize', 'missing-revision', 'wrong-sha', 'bad-page', 'security'] as const) {
    await t.test(scenario, async s => {
      const f = await fixture(s);
      if (scenario === 'refused') f.settings.http = 403;
      if (scenario === 'redirect') f.settings.http = 302;
      if (scenario === 'oversize') f.settings.source = 'x'.repeat(512 * 1024 + 1);
      if (scenario === 'missing-revision') f.settings.missingRevision = true;
      if (scenario === 'wrong-sha') f.settings.sha = 'b'.repeat(40);
      if (scenario === 'bad-page') f.settings.malformed = true;
      if (scenario === 'security') f.settings.type = 'VULNERABILITY';
      await f.run();
      if (scenario === 'security') { await f.run(); assert.equal(f.requests.includes('source'), false); }
      const report = await f.report();
      assert.equal(report.selected, null);
      assert.equal(report.reason, ({ refused: 'provider-refused', redirect: 'provider-refused', oversize: 'response-size-or-format',
        'missing-revision': 'provider-evidence-invalid', 'wrong-sha': 'baseline-sha-mismatch', 'bad-page': 'provider-evidence-invalid', security: 'no-eligible-finding' })[scenario]);
    });
  }
  const f = await fixture(t);
  for (const extra of [{ publish: true }, { pilot: { repo: 'demo/repo', issue: 1 } }, { triage: {} }, { sonarUrl: 'http://sonar.example' }]) {
    await f.write({ ...f.config, ...extra });
    await assert.rejects(f.run, /Invalid|publishing must be disabled/);
  }
  assert.deepEqual(f.requests, []);
});
