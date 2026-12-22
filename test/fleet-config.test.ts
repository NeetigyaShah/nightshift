import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fleetPathWithin, loadFleet, parseFleet, safeFleetPath, type FleetCase } from '../src/fleet-config.ts';
import { pilotCaseId } from '../src/store.ts';
import type { Config } from '../src/types.ts';

const base = 'a'.repeat(40), slug = 'owner/project', rule = 'ts:S1192', file = 'src/a.ts', cause = `sha256:${'c'.repeat(64)}`;
type Json = Record<string, any>;

function privateRoot(t: TestContext) {
  const root = join(mkdtempSync(join(realpathSync.native(tmpdir()), 'fleet-config-')), 'private');
  mkdirSync(root, { mode: 0o700 });
  const old = process.env.NIGHTCREW_STATE_ROOT;
  process.env.NIGHTCREW_STATE_ROOT = root;
  t.after(() => {
    if (old === undefined) delete process.env.NIGHTCREW_STATE_ROOT; else process.env.NIGHTCREW_STATE_ROOT = old;
    rmSync(dirname(root), { recursive: true, force: true });
  });
  return root;
}
function write(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
}
const goodCase = (): FleetCase => ({ key: 'one', issue: 7, base, cause, paths: ['src'], resources: ['sonar:finding-1'] });
const manifestOf = (cases: unknown[], extra: Json = {}) =>
  ({ version: 1, repo: slug, branch: 'main', limit: 2, workers: 2, memoryMiB: 512, cases, ...extra });

type Mutations = { entry?: Partial<FleetCase>; policy?: (v: Json) => void; cause?: (v: Json) => void; remediation?: (v: Json) => void;
  configs?: (v: Record<string, Json>) => void };
/** A complete, valid case on disk plus a loader stub that returns pre-built configs for the pinned files. */
function world(t: TestContext, change: Mutations = {}) {
  const root = privateRoot(t);
  const entry = { ...goodCase(), ...change.entry };
  const manifest = join(root, 'fleet-config', 'fleet.json');
  write(manifest, manifestOf([entry]));
  const stateDir = join(root, 'fleet-jobs', entry.key), checkout = join(root, 'checkout');
  const issue = entry.issue;
  const policy: Json = { protocol: 'nightcrew-v1', broker: '/usr/bin/broker', localProof: true,
    repos: { [slug]: { path: checkout, base, paths: [file], consent: 'ok' } }, repairWorker: { repo: slug, issue, project: 'project' } };
  const reason: Json = { version: 1, verdict: 'same-cause', repository: slug, base, canonicalCase: pilotCaseId(slug, issue), issueNumber: issue,
    finding: { id: 'finding-1', project: 'project' }, causeRef: cause };
  const remediation: Json = { version: 1, diffs: [],
    scopes: [{ repository: slug, project: 'project', baseBranch: 'main', base, findingKey: 'finding-1', files: [{ before: file, after: file }] }],
    patches: [{ caseId: pilotCaseId(slug, issue), repository: slug, project: 'project', base, patchSha256: 'd'.repeat(64),
      changes: [{ before: file, after: file }] }] };
  change.policy?.(policy); change.cause?.(reason); change.remediation?.(remediation);
  write(join(stateDir, 'repair-policy.json'), policy);
  write(join(stateDir, 'sonar-cause.json'), reason);
  write(join(stateDir, 'sonar-remediation-policy.json'), remediation);
  const repo = { slug, path: checkout, sonarProject: 'project' };
  const common = { stateDir, repos: [repo], publish: false };
  const configs: Record<string, Json> = {
    triage: { ...common, triage: { repositoryId: '1', startAt: '2025-01-01T00:00:00Z', commit: base,
      app: { id: '2', installationId: '3', botId: '4', botLogin: 'crew[bot]' }, effects: { labels: false, reply: false },
      evidence: [{ path: file, startLine: 1, endLine: 2 }], worker: { origin: 'https://worker.example', route: 'route' },
      policy: { version: 'v1', allowReply: false, labels: { type: ['bug'], area: [], priority: [], platform: [] }, holdLabels: ['hold'] },
      history: { repositoryId: '1', repositorySlug: slug, app: { id: '5', installationId: '6' }, review: 'report' } } },
    pilot: { ...common, repos: [{ ...repo, allowedPaths: [file] }], pilot: { repo: slug, issue } },
    sonar: { ...common, sonarUrl: 'https://sonar.example', sonarIntake: { branch: 'main', baselineSha: base, rule, path: file } },
    publisher: { stateDir, repos: [{ ...repo, allowedPaths: [file], checks: [{ file: '/usr/bin/true', args: [] }] }], publish: true,
      scan: { file: '/usr/bin/scan', args: [] }, sonarUrl: 'https://sonar.example' },
  };
  change.configs?.(configs);
  const dir = join(root, 'fleet-config', entry.key);
  for (const name of Object.keys(configs)) write(join(dir, `${name}.json`), `{"name":"${name}"}`);
  const loads: string[] = [];
  const load = async (path: string) => { loads.push(path); return configs[basename(path, '.json')] as Config; };
  return { root, entry, manifest, stateDir, dir, loads, load, fleet: () => loadFleet(load) };
}

test('manifest accepts 10000 cases and rejects duplicates, bad bounds, unknown fields and unsafe keys or paths', () => {
  const many = Array.from({ length: 10_000 }, (_, i) => ({ key: `c${i}`, issue: i + 1, base, cause: `cause-${i}`, paths: [`pkg${i}`], resources: [`r${i}`] }));
  assert.equal(parseFleet(JSON.stringify(manifestOf(many, { limit: 25, workers: 25, memoryMiB: 25 * 256 }))).cases.length, 10_000);
  assert.throws(() => parseFleet(JSON.stringify(manifestOf([...many, { ...many[0], key: 'extra', issue: 10_001 }]))));
  const one = goodCase();
  const bad = (cases: unknown[], extra: Json = {}) => assert.throws(() => parseFleet(JSON.stringify(manifestOf(cases, extra))), /Invalid fleet manifest/);
  assert.equal(parseFleet(JSON.stringify(manifestOf([one]))).cases[0]!.key, 'one');
  bad([]);
  bad([one, { ...one, issue: 8 }]);
  bad([one, { ...one, key: 'two' }]);
  bad([{ ...one, extra: 1 }]);
  bad([{ ...one, issue: 0 }]);
  bad([{ ...one, issue: 1.5 }]);
  bad([{ ...one, base: 'A'.repeat(40) }]);
  bad([{ ...one, resources: [] }]);
  bad([{ ...one, resources: ['a', 'a'] }]);
  bad([{ ...one, resources: ['bad resource'] }]);
  bad([{ ...one, paths: [] }]);
  bad([{ ...one, paths: ['src', 'src'] }]);
  for (const key of ['', 'One', 'a/b', '../x', 'a b', 'runs', 'nul', '-x', 'a'.repeat(65), 'a.b']) bad([{ ...one, key }]);
  for (const path of ['', '/abs', 'a//b', 'a/', './a', 'a/../b', '..', '.', '...', 'a\\b', 'src/*', 'a?b', '[x]', '{a,b}', '.git/config',
    'src/.env', 'C:x', 'a b', 'src/\u202e', 'k.pem', 'a'.repeat(241), 'src\0']) bad([{ ...one, paths: [path] }]);
  for (const extra of [{ limit: 0 }, { limit: 26 }, { workers: 0 }, { workers: 26 }, { memoryMiB: 255 }, { memoryMiB: 1.5 }, { version: 2 }, { repo: 'owner' },
    { branch: '../x' }, { branch: '-x' }, { limit: '2' }, { unknown: 1 }]) bad([one], extra);
  assert.throws(() => parseFleet('{'), /Invalid fleet manifest/);
  assert.equal(safeFleetPath('src/a-b_c.ts'), true);
  assert.equal(fleetPathWithin('src/a.ts', ['src']), true);
  assert.equal(fleetPathWithin('srcx/a.ts', ['src']), false);
});

test('manifest is pinned at startup by inode metadata and rejects replacement, hard links and loose permissions', async t => {
  const w = world(t);
  const fleet = await w.fleet();
  assert.deepEqual(fleet.config.cases, [w.entry]);
  await fleet.assertConfig();
  assert.equal(w.loads.length, 0);
  appendFileSync(w.manifest, ' ');
  await assert.rejects(fleet.assertConfig(), /changed or is unprotected/);
  await assert.rejects(fleet.prepare(w.entry), /changed or is unprotected/);

  const linked = world(t);
  linkSync(linked.manifest, `${linked.manifest}.alias`);
  await assert.rejects(linked.fleet(), /unprotected/);
});

test('POSIX: group-writable manifest or job files are refused', async t => {
  if (process.getuid === undefined) return t.skip('POSIX ownership and modes only');
  const loose = world(t);
  chmodSync(loose.manifest, 0o666);
  await assert.rejects(loose.fleet(), /unprotected/);
  const job = world(t);
  chmodSync(join(job.stateDir, 'repair-policy.json'), 0o666);
  await assert.rejects((await job.fleet()).prepare(job.entry), /unprotected/);
});

test('a case is validated lazily once, pinned across calls and fingerprinted deterministically', async t => {
  const w = world(t);
  const fleet = await w.fleet();
  assert.equal(w.loads.length, 0);
  const first = await fleet.prepare(w.entry);
  assert.equal(w.loads.length, 4);
  assert.match(first.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(first.plans.fleet, true);
  assert.equal(first.plans.pilot.pilot?.issue, 7);
  assert.strictEqual(await fleet.prepare({ ...w.entry }), first);
  assert.equal(w.loads.length, 4);
  assert.equal((await (await w.fleet()).prepare(w.entry)).fingerprint, first.fingerprint);
  await assert.rejects(fleet.prepare({ ...w.entry, issue: 8 }), /unknown-case/);
  await assert.rejects(fleet.prepare({ ...w.entry, key: 'other' }), /unknown-case/);
  await first.assertConfig();
  writeFileSync(join(w.dir, 'sonar.json'), '{"name":"changed"}');
  await assert.rejects(first.assertConfig(), /changed or is unprotected/);
  await assert.rejects(fleet.prepare(w.entry), /changed or is unprotected/);
});

test('protected job files are pinned after admission, even when only the content is swapped', async t => {
  for (const name of ['repair-policy.json', 'sonar-cause.json', 'sonar-remediation-policy.json']) {
    const w = world(t);
    const job = await (await w.fleet()).prepare(w.entry);
    const path = join(w.stateDir, name);
    await job.assertConfig();
    writeFileSync(path, `${readFileSync(path, 'utf8')}\n`);
    await assert.rejects(job.assertConfig(), /changed or is unprotected/);
  }
});

test('hard-linked job files and a config changed while loading are refused', async t => {
  const linked = world(t);
  linkSync(join(linked.stateDir, 'sonar-cause.json'), join(linked.stateDir, 'alias.json'));
  await assert.rejects((await linked.fleet()).prepare(linked.entry), /unprotected/);
  const racing = world(t);
  const fleet = await loadFleet(async path => {
    const config = await racing.load(path);
    if (basename(path) === 'pilot.json') appendFileSync(path, ' ');
    return config;
  });
  await assert.rejects(fleet.prepare(racing.entry), /changed or is unprotected/);
});

test('scope, identity, cause, resource and path widening are all refused', async t => {
  const cases: [string, RegExp, Mutations][] = [
    ['issue mismatch', /identity/, { configs: c => { c.pilot!.pilot.issue = 8; } }],
    ['repo mismatch', /identity/, { configs: c => { c.pilot!.pilot.repo = 'owner/other'; c.pilot!.repos[0].slug = 'owner/other'; c.triage!.repos[0].slug = 'owner/other';
      c.sonar!.repos[0].slug = 'owner/other'; c.triage!.triage.history.repositorySlug = 'owner/other'; } }],
    ['base mismatch', /base|serial-scope/, { configs: c => { c.triage!.triage.commit = 'b'.repeat(40); } }],
    ['sonar branch', /branch/, { configs: c => { c.sonar!.sonarIntake.branch = 'release'; } }],
    ['sonar path outside scope', /branch/, { entry: { paths: ['lib'] } }],
    ['separate state directories', /state-directory/, { configs: c => { c.publisher!.stateDir = `${c.publisher!.stateDir}-x`; } }],
    ['publishing in pilot', /serial-scope/, { configs: c => { c.pilot!.publish = true; } }],
    ['wider publisher paths', /publisher/, { configs: c => { c.publisher!.repos[0].allowedPaths = ['src/']; c.pilot!.repos[0].allowedPaths = ['src/a.ts']; } }],
    ['publisher without paths', /publisher/, { configs: c => { delete c.publisher!.repos[0].allowedPaths; } }],
    ['publisher retargeted', /publisher/, { configs: c => { c.publisher!.repos[0].defaultBranch = 'release'; } }],
    ['wider pilot paths', /pilot-paths/, { configs: c => { c.pilot!.repos[0].allowedPaths = ['src', 'docs']; } }],
    ['unsafe pilot path', /pilot-paths/, { configs: c => { c.pilot!.repos[0].allowedPaths = ['src/../x']; } }],
    ['repair policy outside scope', /repair-policy/, { policy: p => { p.repos[slug].paths = ['docs/x.md']; } }],
    ['repair policy base', /repair-policy/, { policy: p => { p.repos[slug].base = 'b'.repeat(40); } }],
    ['repair policy extra repo', /repair-policy/, { policy: p => { p.repos['owner/other'] = p.repos[slug]; } }],
    ['repair worker issue', /repair-policy/, { policy: p => { p.repairWorker.issue = 9; } }],
    ['missing worker', /repair-policy/, { policy: p => { delete p.repairWorker; } }],
    ['cause differs', /cause/, { cause: c => { c.causeRef = `sha256:${'e'.repeat(64)}`; } }],
    ['different-cause verdict', /cause/, { cause: c => { c.verdict = 'different-cause'; } }],
    ['cause issue', /cause/, { cause: c => { c.issueNumber = 9; } }],
    ['missing finding resource', /resources/, { entry: { resources: ['other'] } }],
    ['another finding resource', /resources/, { cause: c => { c.finding.id = 'finding-2'; } }],
    ['no reviewed patch', /remediation/, { remediation: r => { r.patches = []; } }],
    ['two scopes', /remediation/, { remediation: r => { r.scopes.push(r.scopes[0]); } }],
    ['finding mismatch', /remediation/, { remediation: r => { r.scopes[0].findingKey = 'finding-2'; } }],
    ['remediation file outside scope', /remediation/, { remediation: r => { r.scopes[0].files.push({ before: 'docs/x.md', after: 'docs/x.md' }); } }],
    ['patch outside scope', /remediation/, { remediation: r => { r.patches[0].changes = [{ before: 'docs/x.md', after: 'docs/x.md' }]; } }],
    ['patch for another case', /remediation/, { remediation: r => { r.patches[0].caseId = 'other'; } }],
    ['unreadable policy', /repair-policy/, { policy: p => { for (const key of Object.keys(p)) delete p[key]; p.repos = 1; } }],
  ];
  for (const [name, expected, change] of cases) {
    const w = world(t, change);
    await assert.rejects((await w.fleet()).prepare(w.entry), expected, name);
  }
  const ok = world(t);
  assert.equal((await (await ok.fleet()).prepare(ok.entry)).plans.publisher.publish, true);
});

test('a failed admission is not cached, so a repaired case is validated again', async t => {
  const w = world(t);
  const fleet = await w.fleet();
  const good = readFileSync(join(w.stateDir, 'sonar-cause.json'), 'utf8');
  writeFileSync(join(w.stateDir, 'sonar-cause.json'), good.replace('same-cause', 'uncertain'));
  await assert.rejects(fleet.prepare(w.entry), /cause/);
  writeFileSync(join(w.stateDir, 'sonar-cause.json'), good);
  assert.match((await fleet.prepare(w.entry)).fingerprint, /^[a-f0-9]{64}$/);
});
