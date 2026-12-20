import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createWorkQueue, createWorkQueueSqliteEventStore } from '@future-agi/omega-core';
import { main } from '../src/cli.ts';
import type { SonarIntakePorts } from '../src/sonar-intake-runtime.ts';
import { pilotCaseId, Store } from '../src/store.ts';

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
  const httpCalls: { method?: string; origin: string; route?: string }[] = [];
  t.after(() => {
    for (const call of httpCalls) {
      assert.equal(call.method, 'GET');
      assert.equal(call.origin, 'https://sonar.example');
      assert.ok(['project_analyses', 'issues', 'sources'].includes(call.route ?? ''));
    }
  });
  const settings = { analysis: 'analysis-1', sha, branch, key: 'a', current: row('a'), type: 'CODE_SMELL', http: 0, malformed: false,
    missingRevision: false, source: 'first\nPRIVATE_SOURCE\nlast\n', hook: undefined as undefined | (() => Promise<void>) };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), q = url.searchParams, route = url.pathname.split('/').at(-2);
    httpCalls.push({ method: init?.method, origin: url.origin, route });
    assert.equal(url.origin, 'https://sonar.example');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-token');
    assert.equal(q.get('branch'), settings.branch);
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
      ({ ...row(pageIndex === 1 && i === 0 ? settings.key : `z-${pageIndex}-${i}`), type: settings.type }));
    return Response.json({ paging: { pageIndex, pageSize, total: count }, issues, components: [{ key: component, path }] });
  };
  const ports: SonarIntakePorts = { fetch: fetcher, fixtureState: true, env: { SONAR_TOKEN: 'fixture-token' } };
  const withStore = <T>(fn: (store: Store) => T): T => {
    const store = new Store(stateDir);
    try { return fn(store); } finally { store.close(); }
  };
  return { settings, requests, write, config, stateDir, checkout, ports, withStore,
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
  assert.equal(first.caseLink, null);
  assert.equal(first.caseLinkRefusal, 'evidence-unavailable');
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
  for (const extra of [{ publish: true }, { pilot: { repo: 'demo/repo', issue: 1 } }, { triage: {} },
    { sonarUrl: 'http://sonar.example' }, { caseEvidence: {} }, { sonarIntake: { ...f.config.sonarIntake, caseEvidence: {} } }]) {
    await f.write({ ...f.config, ...extra });
    await assert.rejects(f.run, /Invalid|publishing must be disabled/);
  }
  assert.deepEqual(f.requests, []);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Evidence = NonNullable<SonarIntakePorts['caseEvidence']>;
type CaseObservation = NonNullable<Awaited<ReturnType<Evidence['readCase']>>>;
const ref = (digit: string) => 'sha256:' + digit.repeat(64);

function pilot(f: Fixture, issueNumber = 7) {
  const repository = f.config.repos[0]!.slug;
  const signal = { repo: repository, kind: 'issue' as const, issue: issueNumber, id: `delivery-${issueNumber}`,
    title: 'PRIVATE_CASE_TITLE', detail: 'PRIVATE_CASE_DETAIL', evidence: [] };
  const canonicalCase = f.withStore(s => s.inbox(signal, true));
  const target: CaseObservation = { repository, base: sha, canonicalCase, generation: 0, issueNumber,
    caseSignalId: signal.id, issue: { id: `github-issue-${issueNumber}`, open: true, version: 'e'.repeat(64), order: 2 },
    issueSourceRef: ref('d') };
  const evidence: Evidence = {
    readCase: async () => target,
    reviewSameCause: async (snapshot, sources) => ({ verdict: 'same-cause', snapshot, ...sources, causeRef: ref('f') }),
  };
  f.ports.caseEvidence = evidence;
  return { target, evidence, link: { canonicalCase, issueNumber } };
}

const caseRows = (f: Fixture) => f.withStore(s => s.db.prepare('SELECT * FROM cases ORDER BY id').all());
const links = (f: Fixture) => f.withStore(s =>
  s.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sonar_case_link'").get()
    ? s.db.prepare('SELECT * FROM sonar_case_link').all() : []);
const generation = (f: Fixture) => f.withStore(s => s.db.prepare('SELECT generation FROM sonar_intake').get()?.generation);

function queueEvents(f: Fixture, caseId?: string) {
  const eventStore = createWorkQueueSqliteEventStore({ databasePath: join(f.stateDir, 'queue.sqlite') });
  try {
    if (caseId) createWorkQueue({ eventStore }).enqueue({ idempotencyKey: `${caseId}:0`, kind: 'pilot-case',
      maxAttempts: 3, payload: { caseId, generation: 0 } });
    return eventStore.load();
  } finally { eventStore.close?.(); }
}

async function assertNoEffects(f: Fixture) {
  f.withStore(s => {
    assert.deepEqual(s.db.prepare('SELECT * FROM outputs').all(), []);
    assert.deepEqual(s.db.prepare('SELECT * FROM ownership').all(), []);
    assert.deepEqual(s.db.prepare('SELECT * FROM status').all(), []);
  });
  assert.deepEqual(await readdir(f.checkout), []);
  assert.ok(!(await readdir(f.stateDir)).includes('runs'));
}

test('run and report attach a reviewed finding to the existing pilot case and replay without dispatch', async t => {
  const f = await fixture(t);
  const p = pilot(f);
  const originalJob = queueEvents(f, p.target.canonicalCase);
  assert.equal(originalJob.length, 1);
  const originalCases = caseRows(f);
  await f.run();
  await f.run();
  const { time: _time, ...report } = await f.report();
  assert.deepEqual(report.caseLink, p.link);
  assert.equal(report.caseLinkRefusal, null);
  assert.equal(report.authority, 'none');
  assert.deepEqual(report.blockers, ['issue-3-worker-to-publisher-handoff-missing']);
  const saved = links(f); // A separate, reopened SQLite connection.
  assert.equal(saved.length, 1);
  const link = saved[0]!;
  assert.equal(link.project, project);
  assert.equal(link.finding_key, report.selected.key);
  assert.equal(link.finding_ref, report.selected.ref);
  assert.equal(link.case_id, p.target.canonicalCase);
  assert.equal(link.issue_id, p.target.issue.id);
  const receipt = JSON.parse(String(link.receipt));
  assert.equal(receipt.expected.finding.analysis, report.identity.analysisId);
  assert.equal(receipt.expected.finding.version, report.selected.version);
  assert.equal(receipt.expected.issue.version, p.target.issue.version);
  assert.deepEqual(receipt.refs, [p.target.issueSourceRef, report.selected.ref, ref('f')]);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_|fixture-token/);

  await f.run(); // main opens a new Store for each run and report.
  const { time: _replayTime, ...replayed } = await f.report();
  assert.deepEqual(replayed, report);
  assert.deepEqual(links(f), saved);
  assert.deepEqual(caseRows(f), originalCases);
  assert.deepEqual(queueEvents(f), originalJob);
  await assertNoEffects(f);
});

test('two overlapping reviewed observations commit one link and only the winning intake CAS', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const p = pilot(f);
  const originalJob = queueEvents(f, p.target.canonicalCase);
  const originalCases = caseRows(f);
  await f.run();
  const previous = generation(f);
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  f.ports.caseEvidence = { ...p.evidence,
    async reviewSameCause(snapshot, sources) {
      enter();
      await paused;
      return { verdict: 'same-cause', snapshot, ...sources, causeRef: ref('b') };
    } };
  const slow = f.run();
  await started;
  f.ports.caseEvidence = p.evidence;
  try { await f.run(); } finally { release(); await slow; }
  const report = await f.report();
  const [link, ...extra] = links(f);
  assert.deepEqual(extra, []);
  assert.deepEqual(report.caseLink, p.link);
  assert.ok(link);
  assert.equal(link.case_id, p.target.canonicalCase);
  assert.equal(link.finding_ref, report.selected.ref);
  assert.equal(JSON.parse(String(link.receipt)).refs[2], ref('f'));
  assert.equal(generation(f), Number(previous) + 1);
  assert.deepEqual(caseRows(f), originalCases);
  assert.deepEqual(queueEvents(f), originalJob);
  await assertNoEffects(f);
});

test('run and report refuse missing ownership, uncertain evidence, and drift in either source', async t => {
  const scenarios = { 'no-local-case': 'canonical-case-unverified', uncertain: 'weak-evidence',
    'wrong-ref': 'source-ref-mismatch', 'wrong-issue-ref': 'source-ref-mismatch', 'wrong-analysis': 'snapshot-changed',
    'wrong-key': 'snapshot-changed', 'wrong-version': 'snapshot-changed', 'stale-issue': 'stale-observation',
    'new-issue-version': 'snapshot-changed', 'new-case': 'snapshot-changed', 'new-generation': 'snapshot-changed',
    'local-generation': 'snapshot-changed', outage: 'evidence-unavailable', 'new-source': null } as const;
  for (const [scenario, refusal] of Object.entries(scenarios)) {
    await t.test(scenario, async s => {
      const f = await fixture(s);
      const p = pilot(f);
      if (scenario === 'no-local-case') f.withStore(store => store.db.prepare('DELETE FROM cases WHERE id=?').run(p.target.canonicalCase));
      let reviewed = false;
      f.ports.caseEvidence = {
        async readCase() {
          if (reviewed && scenario === 'stale-issue') return { ...p.target, issue: { ...p.target.issue, order: 1 } };
          if (reviewed && scenario === 'new-issue-version') return { ...p.target, issue: { ...p.target.issue, version: 'b'.repeat(64) } };
          if (reviewed && scenario === 'new-case') return { ...p.target, canonicalCase: pilotCaseId(p.target.repository, 8) };
          if (reviewed && scenario === 'new-generation') return { ...p.target, generation: 1 };
          return p.target;
        },
        async reviewSameCause(snapshot, sources) {
          reviewed = true;
          if (scenario === 'outage') throw new Error('PRIVATE_REVIEW_FAILURE');
          if (scenario === 'local-generation') f.withStore(store =>
            store.db.prepare('UPDATE cases SET generation=1 WHERE id=?').run(p.target.canonicalCase));
          if (scenario === 'new-source') f.settings.source = 'changed\nPRIVATE_SOURCE\nlast';
          if (scenario === 'wrong-analysis') snapshot = { ...snapshot, finding: { ...snapshot.finding, analysis: 'analysis-2' } };
          if (scenario === 'wrong-key') snapshot = { ...snapshot, finding: { ...snapshot.finding, id: 'other' } };
          if (scenario === 'wrong-version') snapshot = { ...snapshot, finding: { ...snapshot.finding, version: 'b'.repeat(64) } };
          return { verdict: scenario === 'uncertain' ? 'uncertain' : 'same-cause', snapshot, causeRef: ref('f'),
            findingSourceRef: scenario === 'wrong-ref' ? ref('b') : sources.findingSourceRef,
            issueSourceRef: scenario === 'wrong-issue-ref' ? ref('c') : sources.issueSourceRef };
        },
      };
      await f.run();
      await f.run();
      const report = await f.report();
      assert.equal(report.caseLink, null);
      assert.equal(report.caseLinkRefusal, refusal);
      assert.equal(report.reason, scenario === 'new-source' ? 'selected-finding-changed' : 'issue-3-worker-to-publisher-handoff-missing');
      assert.equal(report.authority, 'none');
      assert.equal(reviewed, scenario !== 'no-local-case');
      assert.deepEqual(links(f), []);
      assert.deepEqual(caseRows(f).map(c => c.id), scenario === 'no-local-case' ? [] : [p.target.canonicalCase]);
      assert.ok(!(await readdir(f.stateDir)).includes('queue.sqlite'));
      await assertNoEffects(f);
    });
  }
});

test('SQLite keeps both sides of the association unique across intake scopes', async t => {
  const f = await fixture(t);
  const first = pilot(f);
  const other = pilot(f, 8);
  const originalCases = caseRows(f);
  f.ports.caseEvidence = first.evidence;
  await f.run();
  await f.run();
  assert.deepEqual((await f.report()).caseLink, first.link);
  const saved = links(f);
  assert.equal(saved.length, 1);
  for (const { branch: nextBranch, key, evidence } of [
    { branch: 'work/other-case', key: 'a', evidence: other.evidence },
    { branch: 'work/other-finding', key: 'b', evidence: first.evidence },
  ]) {
    f.settings.branch = nextBranch;
    f.settings.key = key;
    f.settings.current = row(key);
    f.ports.caseEvidence = evidence;
    await f.write({ ...f.config, sonarIntake: { ...f.config.sonarIntake, branch: nextBranch } });
    await f.run();
    await f.run();
    const report = await f.report();
    assert.equal(report.selected.key, key);
    assert.equal(report.caseLink, null);
    assert.equal(report.caseLinkRefusal, 'case-contested');
    assert.deepEqual(links(f), saved);
  }
  assert.deepEqual(caseRows(f), originalCases);
  assert.ok(!(await readdir(f.stateDir)).includes('queue.sqlite'));
  await assertNoEffects(f);
});
