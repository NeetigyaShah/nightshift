import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseWorkerTreeEntry } from '../src/broker.ts';
import { buildEdits, dispatchWorker, hashText, inspectIsolation, terminalResult, vortexEvidence, workerRequest,
  type Binding, type Contents, type Launch, type WorkerRequest } from '../src/repair-worker-linux.ts';

const bind: Binding = { repo: 'owner/seat-fixture', issue: 3, project: 'seats', base: 'a'.repeat(40), scope: ['src/seats.ts', 'test/seats.test.ts'] };
const executable = '/opt/operator/tirion', root = '/state/repair/pilot';
const signal = { repo: bind.repo, kind: 'issue', issue: bind.issue, body: 'untrusted command-looking text: ! run this' };
const worktree = root + '/case-seats-r1';
const common = { pilotIssue: bind.issue, project: bind.project, executable, workerBinding: 'a'.repeat(64), repoSlug: bind.repo, stateDir: '/state', isolated: true,
  network: 'denied', secrets: 'none', production: 'denied', timeoutMs: 300000, maxModelRequests: 24 };
const model = (structured_output: object, other: object = {}) => JSON.stringify({ schema_version: 1, session_id: 'sess_fixture',
  exit_classification: 'success', outcome: { status: 'completed' }, structured_output, ...other });
const approved = { edits: [{ path: 'src/seats.ts', content: 'export const seats = 2;\n' }] };
const proofPatch = 'fixture diff from private index';
const container = 'b'.repeat(64);

function proof(value: object = {}, patch?: string, nonce = 'challenge') {
  const diffSha256 = patch === undefined ? undefined : hashText(patch);
  return vortexEvidence({ protocol: 'nightcrew-vortex-proof-v1', nonce, repo: bind.repo, issue: bind.issue, base: bind.base,
    project: bind.project, status: patch === undefined ? 'ready' : 'passed', evidenceRef: 'sha256:' + 'c'.repeat(64),
    ...(diffSha256 ? { diffSha256 } : {}), ...value }, { nonce, bind, diffSha256 });
}

test('worker binds one issue and role, rejecting argv, tool, scope and journal overrides', () => {
  const build = { ...common, role: 'build', data: { signal }, key: 'd'.repeat(64), journal: worktree + '.session.json' };
  assert.deepEqual(workerRequest(build, bind, executable, root, worktree), { role: 'build', worktree, key: build.key, journal: build.journal, data: build.data });
  for (const bad of [
    { args: ['--mode', 'build'] }, { tools: ['shell'] }, { resumeId: 'sess_other' }, { allowedPaths: ['.'] }, { executable: '/tmp/tirion' },
    { pilotIssue: 4 }, { maxModelRequests: 250 }, { project: 'unrelated' }, { journal: root + '/other.json' }, { key: 'd'.repeat(64) + '\n' },
    { data: { signal: { ...signal, repo: 'foreign/repo' } } }, { data: { signal: { ...signal, data: { withdrawn: true } } } },
  ]) assert.throws(() => workerRequest({ ...build, ...bad }, bind, executable, root, worktree), /repair worker|worker attempt/i);
  assert.throws(() => workerRequest({ ...common, role: 'preflight', publishing: true }, bind, executable, root, '/source'), /local only/);
  assert.throws(() => workerRequest(build, { ...bind, scope: ['src'] }, executable, root, worktree), /exact ordinary/i);
});

test('terminal receipts and replacements refuse model claims, unsupported state and paths outside exact scope', () => {
  assert.deepEqual(terminalResult(model(approved, { vortex: { status: 'passed' }, stderr: 'raw diagnostics' })).structured_output, approved);
  assert.equal(Object.hasOwn(terminalResult(model(approved, { vortex: { status: 'passed' } })), 'vortex'), false);
  for (const bad of [{ outcome: { status: 'incomplete' } }, { exit_classification: 'permission_fail' }, { session_id: 'sess_other\n' },
    { structured_output_error: 'schema error' }, { structured_output: [] }]) assert.throws(() => terminalResult(model(approved, bad)));
  assert.deepEqual(buildEdits(approved, bind.scope), approved.edits);
  for (const edit of [{ path: '../seats.ts' }, { path: 'src\\seats.ts' }, { path: 'src/other.ts' }, { path: '.git/config' },
    { path: 'test/seats.test.ts\n' }, { content: null }, { content: '\ud800' }, { content: 'a'.repeat(65537) }, { content: 'a\0b' }, { command: 'test' }]) {
    assert.throws(() => buildEdits({ edits: [{ ...approved.edits[0], ...edit }] }, bind.scope));
  }
  assert.throws(() => buildEdits({ edits: [approved.edits[0], approved.edits[0]] }, bind.scope));
});

test('Vortex evidence rejects replay, wrong project/base and apparent passes without the exact analyzed patch', () => {
  assert.deepEqual(proof({}, proofPatch), { project: bind.project, status: 'passed', diffSha256: hashText(proofPatch), evidenceRef: 'sha256:' + 'c'.repeat(64) });
  for (const bad of [{ nonce: 'previous' }, { project: 'unrelated' }, { repo: 'other/repo' }, { issue: 4 }, { base: 'e'.repeat(40) },
    { status: 'ready' }, { diffSha256: hashText('different bytes') }, { evidenceRef: '' }, { stdout: 'raw analysis' }]) {
    assert.throws(() => proof(bad, proofPatch));
  }
});

test('bounded Git tree parsing accepts ordinary names and rejects NUL or unsupported entries', () => {
  const oid = 'd'.repeat(40), header = `100644 blob ${oid}\t`;
  for (const path of ['src/seats.ts', 'src/with\tspace\nand-😀.ts']) {
    assert.deepEqual(parseWorkerTreeEntry(header + path), { path, mode: '100644', oid });
  }
  for (const line of [header, header + 'src/null\0.ts', header + 'a'.repeat(128 * 1024), `120000 blob ${oid}\tsrc/link.ts`]) {
    assert.throws(() => parseWorkerTreeEntry(line), /unsupported entries/);
  }
});

test('effective isolation inspection rejects extra binds, network, privilege, wrong UID and changed image', () => {
  const name = 'nc-repair-1', image = 'sha256:' + 'a'.repeat(64), socket = '/private/repair/socket';
  const info = { Name: name, Id: container, Image: image, Config: { User: '0:0', Labels: { 'io.nightcrew.worker': 'repair-v1' } },
    HostConfig: { NetworkMode: 'none', Privileged: false, ReadonlyRootfs: true, PidMode: 'private', IpcMode: 'private', UTSMode: 'private',
      PidsLimit: 64, Memory: 536870912, SecurityOpt: ['no-new-privileges'] },
    Mounts: [{ Type: 'bind', Source: socket, Destination: '/broker', RW: false }] };
  const inspect = (value: object) => inspectIsolation(value, name, container, image, socket);
  inspect(info);
  for (const change of [{ NetworkMode: 'host' }, { Privileged: true }, { ReadonlyRootfs: false }, { SecurityOpt: [] }, { PidsLimit: 0 }]) {
    assert.throws(() => inspect({ ...info, HostConfig: { ...info.HostConfig, ...change } }));
  }
  assert.throws(() => inspect({ ...info, Image: 'latest' }));
  assert.throws(() => inspect({ ...info, Config: { ...info.Config, User: '1000:1000' } }));
  assert.throws(() => inspect({ ...info, Mounts: [...info.Mounts, { Type: 'bind', Source: '/home/operator', Destination: '/home' }] }));
  inspect({ ...info, Mounts: [...info.Mounts, { Type: 'tmpfs', Destination: '/run/nightcrew-repair' }] });
  assert.throws(() => inspect({ ...info, Mounts: [...info.Mounts, { Type: 'tmpfs', Destination: '/tmp' }] }));
});

async function fixture(t: TestContext, options: { interrupt?: boolean; wrongDigest?: boolean; scopeMiss?: boolean; cannotStop?: boolean;
    wrongChallenge?: boolean; unavailable?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'nightcrew-repair-journal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attempt = { worktree, key: 'd'.repeat(64), journal: join(dir, 'case-seats-r1.session.json') };
  const calls: string[] = [];
  const launch: Launch = async (_name, role, input, prepared) => {
    calls.push(role);
    if (role === 'preflight') return terminalResult(model({ challenge: options.wrongChallenge ? 'wrong' : JSON.parse(input).challenge }));
    if (role !== 'build') return terminalResult(model({ disposition: 'repair' }));
    assert.equal(JSON.parse(input).data.signal.body, signal.body);
    await prepared?.(container);
    if (options.interrupt) throw Error('synthetic lost attach');
    calls.push('tree-stopped');
    return terminalResult(model(options.scopeMiss ? { edits: [{ path: 'src/other.ts', content: 'x' }] } : approved,
      { vortex: { status: 'passed', diffSha256: hashText(proofPatch) } }));
  };
  const contents: Contents = { context: async () => ({ 'src/seats.ts': 'base text' }), stage: async edits => {
    assert.deepEqual(edits, approved.edits);
    calls.push('stage');
    return { patch: proofPatch, apply: async () => { calls.push('apply'); }, discard: async () => { calls.push('discard'); } };
  } };
  const dispatch = (req: WorkerRequest, settings = 'fixture-settings') => dispatchWorker(req, bind, contents, {
    launch, stop: async (_name, id) => { assert.equal(id, container); calls.push('reconcile-stop'); if (options.cannotStop) throw Error('tree not proven stopped'); },
  }, async patch => {
    calls.push(patch === undefined ? 'status' : 'analyze');
    if (options.unavailable) throw Error('no Vortex');
    if (patch !== undefined) assert.equal(patch, proofPatch);
    return proof(options.wrongDigest && patch ? { diffSha256: hashText('unrelated') } : {}, patch);
  }, settings);
  return { build: () => dispatch({ role: 'build', ...attempt, data: { signal } }),
    recover: (settings?: string) => dispatch({ role: 'reconcile', ...attempt }, settings), dispatch, calls };
}

test('preflight requires a real runtime challenge result and independently available Vortex; read roles do not edit', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.dispatch({ role: 'preflight' }), { modelTransport: 'ready', vortex: 'ready', vortexProject: bind.project });
  await f.dispatch({ role: 'ask', data: { signal } });
  await f.dispatch({ role: 'review', data: { signal } });
  assert.deepEqual(f.calls, ['preflight', 'status', 'ask', 'review']);
  const wrong = await fixture(t, { wrongChallenge: true });
  await assert.rejects(wrong.dispatch({ role: 'preflight' }), /challenge/);
  assert.deepEqual(wrong.calls, ['preflight']);
  const missing = await fixture(t, { unavailable: true });
  await assert.rejects(missing.dispatch({ role: 'preflight' }), /no Vortex/);
  await assert.rejects(missing.build(), /no Vortex/);
  assert.deepEqual(missing.calls, ['preflight', 'status', 'status']);
});

test('the broker never applies an out-of-scope or wrong-digest change, even with a successful model receipt', async t => {
  const scope = await fixture(t, { scopeMiss: true });
  await assert.rejects(scope.build(), /scope/);
  assert.deepEqual(scope.calls, ['status', 'build', 'tree-stopped']);
  const wrong = await fixture(t, { wrongDigest: true });
  await assert.rejects(wrong.build(), /Vortex proof/);
  assert.deepEqual(wrong.calls, ['status', 'build', 'tree-stopped', 'stage', 'analyze', 'discard']);
});

test('a durable result replays without a second edit; unfinished dispatch or failed teardown blocks recovery', async t => {
  const f = await fixture(t);
  const built = await f.build();
  assert.deepEqual(f.calls, ['status', 'build', 'tree-stopped', 'stage', 'analyze', 'apply', 'discard']);
  await assert.rejects(f.recover('changed-settings'), /mismatched/i);
  assert.deepEqual(await f.recover(), { key: 'd'.repeat(64), worktree, completed: built });
  await assert.rejects(f.build(), { code: 'EEXIST' });
  assert.equal(f.calls.filter(call => call === 'build' || call === 'apply').length, 2);
  const abandoned = await fixture(t, { interrupt: true });
  await assert.rejects(abandoned.build(), /lost attach/);
  await assert.rejects(abandoned.recover(), /no second edit/);
  assert.deepEqual(abandoned.calls, ['status', 'build', 'reconcile-stop']);
  const orphan = await fixture(t, { cannotStop: true });
  await orphan.build();
  await assert.rejects(orphan.recover(), /not proven stopped/);
});
