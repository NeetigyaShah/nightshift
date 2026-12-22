import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { main } from '../src/cli.ts';
import { localSessionDirectory, operatorStateDirectory } from '../src/state-path.ts';
import { Store } from '../src/store.ts';

const unsafe = /^Error: Unsafe NightCrew state path or artifact$/;

function tryLink(operation: () => void): boolean {
  try { operation(); return true; }
  catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return false;
  }
}

function fixture(t: TestContext) {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'nightcrew-state-'));
  const root = join(temp, 'private');
  mkdirSync(root, { mode: 0o700 });
  const oldRoot = process.env.NIGHTCREW_STATE_ROOT;
  process.env.NIGHTCREW_STATE_ROOT = root;
  t.after(() => {
    if (oldRoot === undefined) delete process.env.NIGHTCREW_STATE_ROOT;
    else process.env.NIGHTCREW_STATE_ROOT = oldRoot;
    rmSync(temp, { recursive: true, force: true });
  });
  return { temp, root };
}

test('operator selectors are strict descendants, not paths, SQLite URIs or options', t => {
  const { temp, root } = fixture(t);
  for (const input of ['', '.', '..', '../private-sibling', 'nested/../ok', 'nested\\..\\ok',
    root, `${root}-sibling`, '/tmp/state', 'C:state', '\\\\server\\share', 'file:cases.sqlite?mode=memory',
    ':memory:', '--state', 'state?mode=ro', 'state:stream', 'nested//ok', 'nested/', 'runs/another', 'NUL', 'ok\n']) {
    assert.throws(() => operatorStateDirectory(input), unsafe);
    assert.throws(() => localSessionDirectory(input), unsafe);
  }
  assert.equal(operatorStateDirectory('pilot_A/phase-2'), join(root, 'pilot_A', 'phase-2'));
  const session = localSessionDirectory('pilot_A');
  assert.match(session.slice(join(root, '.local-triage').length), /^[/\\][a-f0-9]{64}$/);
  assert.notEqual(session, operatorStateDirectory('pilot_A'));
  assert.equal(session, localSessionDirectory('pilot_A'));
  const nested = localSessionDirectory('pilot_A/phase-2');
  assert.notEqual(nested, session);
  assert.match(nested.slice(join(root, '.local-triage').length), /^[/\\][a-f0-9]{64}$/);
  assert.deepEqual(readdirSync(root), []);
  process.env.NIGHTCREW_STATE_ROOT = 'relative-root';
  assert.throws(() => operatorStateDirectory('pilot'), unsafe);
  process.env.NIGHTCREW_STATE_ROOT = join(temp, 'missing');
  assert.throws(() => operatorStateDirectory('pilot'), unsafe);
});

test('a checkout sibling reached through a link is rejected by CLI and Store', t => {
  const { temp, root } = fixture(t);
  const sibling = `${root}-sibling`;
  mkdirSync(sibling);
  const alias = join(root, 'alias');
  if (!tryLink(() => symlinkSync(sibling, alias, 'junction'))) return t.skip('Directory links unavailable');
  assert.throws(() => operatorStateDirectory('alias/nested'), unsafe);
  const localParent = join(root, '.local-triage');
  symlinkSync(sibling, localParent, 'junction');
  assert.throws(() => localSessionDirectory('pilot'), unsafe);
  assert.throws(() => new Store(join(alias, 'nested')), unsafe);
  assert.deepEqual(readdirSync(sibling), []);
  process.env.NIGHTCREW_STATE_ROOT = alias;
  assert.throws(() => operatorStateDirectory('nested'), unsafe);
  assert.equal(existsSync(join(temp, 'nested')), false);
});

test('an insecure POSIX operator root is rejected before creating state', t => {
  if (process.platform === 'win32') return t.skip('POSIX modes only');
  const { temp } = fixture(t);
  const root = join(temp, 'not-private');
  mkdirSync(root);
  chmodSync(root, 0o755);
  process.env.NIGHTCREW_STATE_ROOT = root;
  assert.throws(() => operatorStateDirectory('pilot'), unsafe);
  assert.deepEqual(readdirSync(root), []);
});

test('database, sidecar and run-log hard links are rejected before SQLite opens', t => {
  const { temp, root } = fixture(t);
  const state = join(root, 'pilot');
  const target = join(temp, 'untouched');
  mkdirSync(join(state, 'runs'), { recursive: true, mode: 0o700 });
  writeFileSync(target, 'keep');
  for (const name of ['cases.sqlite', 'cases.sqlite-wal', 'cases.sqlite-shm', 'cases.sqlite-journal',
    'queue.sqlite', 'queue.sqlite-wal', 'queue.sqlite-shm', 'queue.sqlite-journal', 'runs/old.jsonl']) {
    const artifact = join(state, name);
    if (!tryLink(() => linkSync(target, artifact))) return t.skip('Hard links unavailable');
    assert.throws(() => operatorStateDirectory('pilot'), unsafe);
    assert.throws(() => new Store(state), unsafe);
    assert.equal(readFileSync(target, 'utf8'), 'keep');
    rmSync(artifact);
    assert.equal(existsSync(join(state, 'cases.sqlite')), false);
  }
});

test('dangling file links and a replaced runs directory are refused', t => {
  const { temp, root } = fixture(t);
  const state = join(root, 'pilot');
  const missing = join(temp, 'missing');
  mkdirSync(state, { mode: 0o700 });
  const artifact = join(state, 'queue.sqlite-wal');
  if (tryLink(() => symlinkSync(missing, artifact, 'file'))) {
    assert.throws(() => new Store(state), unsafe);
    assert.equal(existsSync(join(state, 'cases.sqlite')), false);
    rmSync(artifact);
  } else t.diagnostic('File symlinks unavailable');
  const store = new Store(state);
  try {
    mkdirSync(missing);
    if (!tryLink(() => symlinkSync(missing, join(state, 'runs'), 'junction'))) return t.skip('Directory links unavailable');
    assert.throws(() => store.startRun(), unsafe);
    assert.deepEqual(readdirSync(missing), []);
  } finally { store.close(); }
});

test('run, report and local-triage reject untrusted state locations; safe report and Store work', async t => {
  const { temp, root } = fixture(t);
  const checkout = join(temp, 'checkout');
  const config = join(temp, 'config.json');
  mkdirSync(checkout);
  const write = (stateDir: string) => writeFileSync(config, JSON.stringify({ stateDir, fixtureState: true,
    repos: [{ slug: 'test/repo', path: checkout }] }));
  write(join(temp, 'outside'));
  for (const action of ['run', 'report']) await assert.rejects(main([action, '--config', config]), unsafe);
  await assert.rejects(main(['local-triage', '--snapshot', config, '--state-dir', '../outside']), unsafe);
  assert.equal(existsSync(join(temp, 'outside')), false);
  write('safe/nested');
  const output: string[] = [];
  await main(['report', '--config', config], { print: line => output.push(line) });
  assert.deepEqual(JSON.parse(output[0]!).entries, []);
  const state = join(root, 'safe', 'nested');
  const store = new Store(state);
  try {
    store.startRun();
    store.log('test.event', { safe: true });
    assert.equal(store.report().length, 1);
    const runs = join(state, 'runs');
    const [log] = readdirSync(runs);
    assert.match(readFileSync(join(runs, log!), 'utf8'), /test\.event/);
  } finally { store.close(); }
});
