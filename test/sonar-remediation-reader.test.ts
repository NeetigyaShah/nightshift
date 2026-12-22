import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { decideSonarRemediation } from '../src/sonar-remediation-evidence.ts';
import { approvedScan, collectSonarRemediation, describeSonarRemediationBaseline, remediationReader, sonarContextScheme,
  sonarRemediationPolicyFile } from '../src/sonar-remediation-reader.ts';
import type { Config } from '../src/types.ts';

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const base = 'a'.repeat(40), head = 'b'.repeat(40), project = 'demo', rule = 'ts:S1192', slug = 'demo/repo';
const mainBranch = 'main', botBranch = 'nightcrew/1/case';
const sonarUrl = 'https://sonar.example/sonar';
const sources: Record<string, Record<string, string>> = {
  [mainBranch]: { 'src/a.ts': 'one\ntwo\nthree\nfour\n', 'src/b.ts': 'alpha\nbeta\n' },
  [botBranch]: { 'src/a.ts': 'one\ntwo\nfixed\nfour\n', 'src/b.ts': 'alpha\nbeta\n' },
};
type Row = { key: string; rule: string; file: string; line: number; status: string; updated: string };
const f1: Row = { key: 'f1', rule, file: 'src/a.ts', line: 2, status: 'OPEN', updated: '2026-01-01T00:00:00+0000' };
const u1: Row = { key: 'u1', rule: 'ts:S1', file: 'src/b.ts', line: 1, status: 'OPEN', updated: '2026-01-01T00:00:00+0000' };
const span = (branch: string, row: Row) => digest(sources[branch]![row.file]!.split('\n').slice(0, -1).slice(Math.max(0, row.line - 3), row.line + 2));
/** Mirrors the intake version fingerprint so a pin minted by intake is accepted here. */
const versionOf = (branch: string, r: Row) => digest([r.key, r.rule, 'CODE_SMELL:MAINTAINABILITY', `${project}:${r.file}`, r.file, r.line,
  span(branch, r), r.status === 'OPEN' ? 'open' : 'accepted', r.status, r.status, null, null, [['MAINTAINABILITY', 'LOW']],
  new Date(r.updated).toISOString()]);
const issue = (r: Row) => ({ key: r.key, rule: r.rule, project, component: `${project}:${r.file}`, line: r.line, status: r.status,
  issueStatus: r.status, type: 'CODE_SMELL', impacts: [{ softwareQuality: 'MAINTAINABILITY', severity: 'LOW' }], updateDate: r.updated,
  message: 'PRIVATE_ISSUE_TEXT' });

type Doc = { version: number; scopes: (Record<string, unknown> & { policy: Record<string, unknown> })[]; diffs: Record<string, unknown>[];
  extra?: number };
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'nightcrew-remediation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  await mkdir(stateDir);
  const config: Config = { stateDir, sonarUrl, repos: [{ slug, path: join(root, 'checkout'), sonarProject: project }] };
  const s = {
    analyses: { [mainBranch]: { key: 'an-base', revision: base }, [botBranch]: { key: 'an-head', revision: head } } as Record<string, { key: string; revision: string }>,
    issues: { [mainBranch]: [{ ...f1 }, { ...u1 }], [botBranch]: [{ ...u1 }] } as Record<string, Row[]>,
    task: { id: 'task-head', componentKey: project, branch: botBranch, status: 'SUCCESS', analysisId: 'an-head' } as Record<string, unknown>,
    gate: 'OK', profileUpdated: '1', token: 'fixture-token' as string | undefined, pageCap: 100,
    hook: undefined as undefined | ((endpoint: string, q: URLSearchParams) => void),
  };
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), q = url.searchParams, endpoint = url.pathname.split('/api/')[1]!;
    assert.equal(url.origin, 'https://sonar.example');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-token');
    calls.push(endpoint);
    s.hook?.(endpoint, q);
    const branch = q.get('branch') ?? '';
    switch (endpoint) {
      case 'project_analyses/search': return Response.json({ analyses: [s.analyses[branch]] });
      case 'qualityprofiles/search': return Response.json({ profiles: [{ key: 'p1', name: 'Sonar way', language: 'ts', rulesUpdatedAt: s.profileUpdated }] });
      case 'rules/show': return Response.json({ rule: { key: rule, status: 'READY' }, actives: [{ qProfile: 'p1', severity: 'MAJOR', params: [] }] });
      case 'settings/values': return Response.json({ settings: [{ key: 'sonar.exclusions', values: ['dist/**'] }] });
      case 'ce/task': return Response.json({ task: s.task });
      case 'ce/activity': return Response.json({ tasks: [{ id: 'task-base', componentKey: project, branch: mainBranch, analysisId: 'an-base' },
        { id: 'task-head', componentKey: project, branch: botBranch, analysisId: 'an-head' }] });
      case 'qualitygates/project_status': return Response.json({ projectStatus: { status: q.get('analysisId') === 'an-head' ? s.gate : 'OK',
        conditions: [{ metricKey: 'new_violations', comparator: 'GT', errorThreshold: '0', status: q.get('analysisId') === 'an-head' ? s.gate : 'OK' }] } });
      case 'components/tree': return Response.json({ paging: { pageIndex: 1, pageSize: 500, total: 2 },
        components: Object.keys(sources[branch]!).map(path => ({ key: `${project}:${path}`, path })) });
      case 'sources/raw': return new Response(sources[branch]![q.get('key')!.slice(project.length + 1)]!);
      case 'issues/search': {
        const all = s.issues[branch]!, exact = q.get('issues');
        const pageIndex = Number(q.get('p')), size = Number(q.get('ps'));
        const rows = exact ? all.filter(r => r.key === exact) : all.slice((pageIndex - 1) * size, pageIndex * size);
        return Response.json({ paging: { pageIndex, pageSize: size, total: exact ? rows.length : all.length }, issues: rows.map(issue),
          components: [...new Set(rows.map(r => r.file))].map(path => ({ key: `${project}:${path}`, path })) });
      }
      default: return new Response('PRIVATE_RESPONSE', { status: 404 });
    }
  };
  const ports = { fetch: fetcher, env: { SONAR_TOKEN: s.token } };
  const anchor = { caseId: 'case-1', signalId: 'signal-1', findingKey: 'f1', findingVersion: versionOf(mainBranch, f1), repository: slug,
    sonarUrl: `${sonarUrl}/`, project, baseBranch: mainBranch, base, branch: botBranch, candidate: head, taskId: 'task-head', analysisId: 'an-head' };
  const baseline = await describeSonarRemediationBaseline(config, { project, branch: mainBranch, rule }, ports);
  const policy = (mutate: (doc: Doc) => void = () => {}) => {
    const doc: Doc = { version: 1,
      scopes: [{ repository: slug, sonarUrl, project, baseBranch: mainBranch, base, rule, findingKey: 'f1', findingVersion: anchor.findingVersion,
        contextScheme: sonarContextScheme, policy: { ...baseline.policy }, files: [{ before: 'src/a.ts', after: 'src/a.ts' }] }],
      diffs: [{ caseId: 'case-1', signalId: 'signal-1', repository: slug, project, base, branch: botBranch, candidate: head,
        reviewedBy: 'maintainer', reviewedAt: new Date().toISOString(), changes: [{ before: 'src/a.ts', after: 'src/a.ts' }],
        suppression: 'absent', scopeChanges: 'absent', policyChanges: 'absent', findingStatusChanges: 'absent', weakenedTests: 'absent' }] };
    mutate(doc);
    return writeFile(join(stateDir, sonarRemediationPolicyFile), JSON.stringify(doc));
  };
  await policy();
  calls.length = 0;
  return { s, config, ports, anchor, calls, policy, stateDir, read: (a = anchor) => collectSonarRemediation(config, a, ports) };
}

test('returns a packet only after the exact reviewed repair verifies against live Sonar', async t => {
  const f = await fixture(t);
  const read = await f.read();
  assert.equal(read.status, 'ready');
  assert.ok(read.status === 'ready');
  assert.deepEqual(decideSonarRemediation(read.scope, read.evidence), read.decision);
  assert.equal(read.decision.outcome, 'verified');
  assert.equal(read.evidence.before.id, 'an-base');
  assert.equal(read.evidence.before.taskId, 'task-base');
  assert.equal(read.evidence.after.taskId, 'task-head');
  assert.equal(read.evidence.current.finding?.version, f.anchor.findingVersion);
  assert.doesNotMatch(JSON.stringify(read), /PRIVATE_|fixture-token/);
  const packet = await remediationReader(f.config, f.ports)(f.anchor);
  assert.equal(packet?.scope.findingKey, 'f1');
  assert.equal(packet?.evidence.after.id, 'an-head');
});

test('unattended remediation requires the exact independently inspected preapproved patch', async t => {
  const f = await fixture(t);
  const patchSha256 = 'a'.repeat(64);
  const inspect = (digest: string) => collectSonarRemediation(f.config, f.anchor, { ...f.ports, inspectedPatch: digest });
  assert.deepEqual(await inspect(patchSha256), { status: 'refused', reason: 'policy-diff-missing' });
  await f.policy(doc => {
    const { candidate: _candidate, ...review } = doc.diffs[0];
    Object.assign(doc, { patches: [{ ...review, patchSha256 }] });
    doc.diffs = [];
  });
  assert.deepEqual(await inspect('b'.repeat(64)), { status: 'refused', reason: 'policy-diff-missing' });
  assert.equal(approvedScan(f.config, f.anchor, 'b'.repeat(64), rule), false);
  assert.equal(approvedScan(f.config, { ...f.anchor, branch: 'other' }, patchSha256, rule), false);
  assert.equal(approvedScan(f.config, f.anchor, patchSha256, rule), true);
  assert.equal(f.calls.length, 0);
  const result = await inspect(patchSha256);
  assert.ok(result.status === 'ready');
  assert.equal(result.decision.reason, 'finding-disappeared');
  assert.equal(result.evidence.reviewedDiff.candidate, f.anchor.candidate);
  assert.deepEqual(await f.read(), { status: 'refused', reason: 'policy-diff-missing' });
});

test('reads every page of both branches and the whole file universe', async t => {
  const f = await fixture(t);
  f.s.issues[mainBranch] = [{ ...f1 }, ...Array.from({ length: 150 }, (_, i) => ({ ...u1, key: `u${i}` }))];
  f.s.issues[botBranch] = f.s.issues[mainBranch].filter(r => r.key !== 'f1');
  const read = await f.read();
  assert.ok(read.status === 'ready');
  assert.deepEqual(read.evidence.before.pages.map(p => p.findings.length), [100, 51]);
  assert.deepEqual(read.evidence.after.pages.map(p => p.findings.length), [100, 50]);
  assert.deepEqual(read.evidence.after.covered, ['src/a.ts', 'src/b.ts']);
});

test('refuses without protected operator facts, with ambiguity, or with unreviewed diff changes', async t => {
  const f = await fixture(t);
  const cases: [string, (doc: Doc) => void, string][] = [
    ['unknown policy key', d => { d.extra = 1; }, 'policy-invalid'],
    ['pinned version differs', d => { d.scopes[0].findingVersion = '1'.repeat(64); }, 'policy-scope-mismatch'],
    ['no scope for the finding', d => { d.scopes[0].findingKey = 'other'; }, 'policy-scope-missing'],
    ['duplicate scope', d => { d.scopes.push({ ...d.scopes[0] }); }, 'policy-ambiguous'],
    ['diff reviewed for another case', d => { d.diffs[0].caseId = 'case-2'; }, 'policy-diff-missing'],
    ['diff reviewed for another candidate', d => { d.diffs[0].candidate = 'c'.repeat(40); }, 'policy-diff-missing'],
    ['two reviews of one candidate', d => { d.diffs.push({ ...d.diffs[0], caseId: 'case-2' }); }, 'policy-ambiguous'],
    ['suppression in diff', d => { d.diffs[0].suppression = 'present'; }, 'decision-disallowed-change'],
    ['unknown diff fact', d => { d.diffs[0].weakenedTests = 'unknown'; }, 'decision-diff-incomplete'],
    ['diff outside scope', d => { d.diffs[0].changes = [{ before: 'src/b.ts', after: 'src/b.ts' }]; }, 'decision-diff-outside-scope'],
    ['gate identity differs', d => { d.scopes[0].policy.gate = '2'.repeat(64); }, 'decision-policy-changed'],
    ['coverage identity differs', d => { d.scopes[0].policy.coverage = '2'.repeat(64); }, 'decision-policy-changed'],
    ['context scheme differs', d => { d.scopes[0].contextScheme = 'other-scheme'; }, 'decision-context-scheme-mismatch'],
  ];
  for (const [name, mutate, reason] of cases) {
    await f.policy(mutate);
    assert.deepEqual(await f.read(), { status: 'refused', reason }, name);
  }
  await rm(join(f.stateDir, sonarRemediationPolicyFile));
  f.calls.length = 0;
  assert.deepEqual(await f.read(), { status: 'refused', reason: 'policy-unavailable' });
  assert.equal(await remediationReader(f.config, f.ports)(f.anchor), undefined);
  assert.deepEqual(f.calls, []);
});

test('refuses a policy file that is a link or has another name', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const file = join(f.stateDir, sonarRemediationPolicyFile), copy = join(f.stateDir, 'copy.json');
  await link(file, copy);
  assert.deepEqual(await f.read(), { status: 'refused', reason: 'policy-unavailable' });
  await rm(copy); await rm(file);
  await writeFile(copy, '{}');
  await symlink(copy, file);
  assert.equal((await f.read()).status, 'refused');
});

test('refuses stale, superseded, failed, pending or still-present Sonar evidence', async t => {
  const refused = async (setup: (f: Awaited<ReturnType<typeof fixture>>) => void, reason: string) => {
    const f = await fixture(t);
    setup(f);
    assert.deepEqual(await f.read(), { status: 'refused', reason });
  };
  await refused(f => { f.s.analyses[mainBranch] = { key: 'an-newer', revision: 'c'.repeat(40) }; }, 'baseline-stale');
  await refused(f => { f.s.analyses[botBranch] = { key: 'an-newer', revision: head }; }, 'candidate-stale');
  await refused(f => { f.s.analyses[botBranch] = { key: 'an-head', revision: 'c'.repeat(40) }; }, 'candidate-stale');
  await refused(f => { f.s.task.status = 'IN_PROGRESS'; }, 'task-not-completed');
  await refused(f => { f.s.task.branch = 'other'; }, 'task-mismatch');
  await refused(f => { f.s.task.analysisId = 'an-other'; }, 'task-mismatch');
  await refused(f => { f.s.gate = 'ERROR'; }, 'decision-original-gate-failed');
  await refused(f => { f.s.issues[botBranch].push({ ...f1 }); }, 'decision-finding-still-present');
  await refused(f => { f.s.issues[botBranch].push({ ...f1, key: 'moved', line: 3 }); }, 'decision-new-relevant-finding');
  await refused(f => { f.s.issues[mainBranch][0]!.updated = '2026-02-01T00:00:00+0000'; }, 'finding-pin-mismatch');
  await refused(f => { f.s.issues[mainBranch][0]!.status = 'ACCEPTED'; }, 'finding-pin-mismatch');
  await refused(f => { f.s.profileUpdated = '2'; }, 'decision-policy-changed');
});

test('refuses missing credentials, provider failures and malformed pages without leaking them', async t => {
  const f = await fixture(t);
  assert.deepEqual(await collectSonarRemediation(f.config, f.anchor, { ...f.ports, env: {} }), { status: 'refused', reason: 'authentication-unavailable' });
  f.s.hook = endpoint => { if (endpoint === 'rules/show') throw new Error('PRIVATE_NETWORK'); };
  assert.deepEqual(await f.read(), { status: 'refused', reason: 'transport-unavailable' });
  f.s.hook = undefined;
  f.s.issues[mainBranch] = [{ ...f1 }, ...Array.from({ length: 150 }, (_, i) => ({ ...u1, key: `u${i}` }))];
  f.s.hook = (endpoint, q) => { if (endpoint === 'issues/search' && q.get('p') === '2') f.s.issues[mainBranch].pop(); };
  const read = await f.read();
  assert.deepEqual(read, { status: 'refused', reason: 'decision-baseline-pages-incomplete' });
  f.s.hook = endpoint => { if (endpoint === 'ce/task') f.s.task = {}; };
  assert.deepEqual(await f.read(), { status: 'refused', reason: 'task-mismatch' });
});

test('refuses when Sonar or its policy moves while pages are read', async t => {
  const f = await fixture(t);
  f.s.hook = (endpoint, q) => { if (endpoint === 'issues/search' && q.get('branch') === botBranch) f.s.analyses[botBranch] = { key: 'an-newer', revision: head }; };
  assert.deepEqual(await f.read(), { status: 'refused', reason: 'candidate-stale' });
  const g = await fixture(t);
  let seen = 0;
  g.s.hook = endpoint => { if (endpoint === 'qualityprofiles/search' && ++seen === 2) g.s.profileUpdated = '9'; };
  assert.deepEqual(await g.read(), { status: 'refused', reason: 'policy-changed-during-read' });
});

test('restart safety: nothing is cached, so later drift refuses and a repaired state recovers', async t => {
  const f = await fixture(t);
  const reader = remediationReader(f.config, f.ports);
  assert.ok(await reader(f.anchor));
  f.s.issues[mainBranch][0]!.updated = '2026-03-01T00:00:00+0000';
  assert.equal(await reader(f.anchor), undefined);
  f.s.issues[mainBranch][0]!.updated = '2026-01-01T00:00:00+0000';
  assert.ok(await reader(f.anchor));
  await f.policy(d => { d.diffs[0].reviewedBy = 'maintainer'; d.diffs[0].candidate = 'c'.repeat(40); });
  assert.equal(await reader(f.anchor), undefined);
  await f.policy();
  assert.ok(await reader({ ...f.anchor }));
  assert.equal(await reader({ ...f.anchor, caseId: 'case-2' }), undefined);
  assert.equal(await reader({ ...f.anchor, sonarUrl: 'https://evil.example/sonar' }), undefined);
  assert.equal(await reader({ ...f.anchor, repository: 'other/repo' }), undefined);
});
