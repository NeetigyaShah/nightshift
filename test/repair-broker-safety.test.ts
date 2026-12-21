import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pilotRegressionVerdict, pilotRunnerArgs, underModelLock } from '../src/broker.ts';

const sha = 'a'.repeat(40);
const args = ['/usr/lib/nightcrew/scenario.mjs', 'seat-count', '0'];

test('broker alone derives verdict and evidence from one measured scalar', () => {
  const pass = pilotRegressionVerdict('0\n', 0, sha, args);
  assert.equal(pass.code, 0);
  assert.deepEqual({ ...pass.result, evidence: undefined }, { sha, passed: true, scenario: 'seat-count', expected: '0', observed: '0', evidence: undefined });
  assert.match(pass.result.evidence, /^sha256:[a-f0-9]{64}$/);
  const fail = pilotRegressionVerdict('3', 0, sha, args);
  assert.equal(fail.code, 1);
  assert.equal(fail.result.passed, false);
  assert.equal(fail.result.failureKind, 'assertion');
  assert.equal(fail.result.observed, '3');
  assert.notEqual(fail.result.evidence, pass.result.evidence);
  // Evidence is bound to the case SHA and cannot be produced by the runner.
  assert.notEqual(pilotRegressionVerdict('0', 0, 'b'.repeat(40), args).result.evidence, pass.result.evidence);
  assert.equal(pilotRegressionVerdict('0\n', 0, sha, args).result.evidence, pass.result.evidence);
  const booleans = ['true', 'true'];
  assert.equal(pilotRegressionVerdict('true', 0, sha, [args[0], 'flag', booleans[1]]).code, 0);
  assert.equal(pilotRegressionVerdict('false', 0, sha, [args[0], 'flag', 'true']).code, 1);
  // sanity: digest changes when any bound value changes
  const other = createHash('sha256').update('x').digest('hex');
  assert.notEqual(pass.result.evidence, 'sha256:' + other);
});

test('runner never receives the pinned expected value', () => {
  assert.deepEqual(pilotRunnerArgs(args), [args[0], 'seat-count']);
  assert.throws(() => pilotRunnerArgs([args[0], 'seat-count']), /fixed assertion/);
});

test('objects, pass claims, text and nonzero exits are never accepted as measurements', () => {
  const evidence = 'sha256:' + 'b'.repeat(64);
  const bad: [string, number, string[]?][] = [
    [JSON.stringify({ passed: true }), 0],
    [JSON.stringify({ sha, passed: true, scenario: 'seat-count', expected: '0', observed: '0', evidence }), 0],
    [JSON.stringify({ observed: '0' }), 0],
    [JSON.stringify([0]), 0], ['"0"', 0], ['null', 0], ['PASSED', 0], ['all tests passed', 0], ['', 0], ['\n', 0],
    ['0\n0', 0], ['0 ', 0], ['00', 0], ['-0', 0], ['+1', 0], ['1.5', 0], ['1e3', 0], ['1000000', 0], ['-1000000', 0], ['TRUE', 0],
    ['0\n\n', 0], ['0'.padEnd(17, ' '), 0],
    ['0', 1], ['3', 1], ['true', 2],                      // nonzero runner exit is infrastructure, not a verdict
    ['0', 0, [args[0], 'seat-count']],                    // policy lacks pinned expected
    ['0', 0, [args[0], 'seat-count', 'zero']],
    ['0', 0, [args[0], 'Seat Count', '0']],
    ['0', 0, ['/tmp/scenario.mjs', 'seat-count', '0']],
  ];
  for (const [stdout, code, argv] of bad) assert.throws(() => pilotRegressionVerdict(stdout, code, sha, argv ?? args), /Runner evidence|fixed assertion/, JSON.stringify(stdout));
  assert.throws(() => pilotRegressionVerdict('0', 0, 'not-a-sha', args), /Runner evidence/);
});

test('model dispatch needs the real repair lock and refuses a competing holder', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'broker-lock-'));
  try {
    await chmod(dir, 0o700);
    let inner = 0, nested = false;
    await underModelLock(dir, async () => {
      inner++;
      await assert.rejects(underModelLock(dir, async () => { nested = true; }), /busy/i);
    });
    assert.equal(inner, 1);
    assert.equal(nested, false, 'work must not run without ownership');
    // Released on success and on failure: a restart can acquire it again.
    await assert.rejects(underModelLock(dir, async () => { throw Error('checkpoint rejected'); }), /checkpoint rejected/);
    assert.equal(await underModelLock(dir, async () => 'ok'), 'ok');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('lock refuses a repair directory that is not private', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'broker-lock-open-'));
  try {
    await chmod(dir, 0o755);
    let ran = false;
    await assert.rejects(underModelLock(dir, async () => { ran = true; }), /Private repair lock directory/);
    assert.equal(ran, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
