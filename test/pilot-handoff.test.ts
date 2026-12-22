import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fingerprintTirionReturn } from '../src/pilot-tirion-receipt.ts';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const base = '1'.repeat(40), candidate = '2'.repeat(40), baseline = '3'.repeat(64);
const privateText = 'private-output-must-not-be-logged';
function example(handoff: string, pin = base, head = candidate) {
  return { session_id: 'sess_synthetic', outcome: { status: 'completed' }, exit_classification: 'success',
    final_text: privateText, structured_output: { protocol: 'nightcrew-manual-tirion-return-v1', scenario: 'empty-list-count',
      handoff, base: pin, candidate: head } };
}

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nightcrew-handoff-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state'), checkout = join(root, 'example');
  for (const dir of [state, checkout]) mkdirSync(dir, { mode: 0o700 });
  function config(issue: number, publish = false) {
    const path = join(root, `pilot-${issue}-${publish}.json`);
    writeFileSync(path, JSON.stringify({ stateDir: 'handoff', repos: [{ slug: 'sample/count', path: checkout }],
      pilot: { repo: 'sample/count', issue }, publish, tirion: 'must-never-run' }));
    return path;
  }
  const file = config(7);
  const invoke = async (args: string[], stdin = '') => {
    const started = run(process.execPath, [cli, ...args], { env: { ...process.env, NIGHTCREW_STATE_ROOT: state },
      timeout: 30_000, maxBuffer: 32_768 });
    started.child.stdin?.end(stdin);
    const { stdout } = await started;
    assert.ok(!stdout.includes(privateText));
    const { time, ...result } = JSON.parse(stdout);
    assert.equal(new Date(time).toISOString(), time);
    return result;
  };
  const action = (verb: string, file: string, ...args: string[]) => invoke(['pilot-handoff', verb, '--config', file, ...args]);
  const approve = (path = file, sha = base, scenario = 'empty-list-count') =>
    action('approve', path, '--scenario', scenario, '--base', sha, '--baseline', baseline);
  const record = (id: string, path = file, sha = base, head = candidate, result = JSON.stringify(example(id, sha, head))) =>
    invoke(['pilot-handoff', 'record', '--config', path, '--handoff', id, '--base', sha, '--candidate', head], result);
  const report = async (path = file) => (await invoke(['report', '--config', path])).pilot;
  return { approve, record, report, action, config, file, db: join(state, 'handoff', 'cases.sqlite') };
}

test('one CLI process parks the Omega checkpoint; a new one records the exact return without running Tirion', async t => {
  const f = fixture(t);
  const approved = await f.approve();
  assert.equal(approved.status, 'awaiting-tirion');
  assert.equal(approved.tirionBrief.expected, 'The displayed count is 0.');
  assert.deepEqual([approved.tirionBrief.repo, approved.tirionBrief.issue, approved.tirionBrief.base], ['sample/count', 7, base]);
  assert.deepEqual(approved.tirionBrief.structuredOutputSchema.properties.handoff.enum, [approved.handoff]);
  assert.equal((await f.approve()).handoff, approved.handoff);
  const stored = () => {
    const db = new DatabaseSync(f.db, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM manual_tirion_handoff_v1').get()?.n, 1);
      assert.equal(db.prepare('SELECT count(*) AS n FROM cases').get()?.n, 0, 'This must never enqueue a pilot job');
      return String(db.prepare('SELECT checkpoint FROM manual_tirion_handoff_v1').get()?.checkpoint);
    } finally { db.close(); }
  };
  const pending = JSON.parse(stored());
  assert.equal(pending.phase, 'waiting');
  assert.deepEqual(pending.nextNodeIds, ['tirionReceipt']);
  assert.equal(pending.state.input.handoff, approved.handoff);
  const before = await f.report();
  assert.equal(before.outcome, 'not-started');
  assert.equal(before.manualHandoff.status, 'awaiting-tirion');
  const saved = await f.record(approved.handoff);
  assert.equal(saved.status, 'awaiting-independent-review');
  assert.equal(saved.receipt, 'matching-result-json-imported');
  assert.equal(saved.independentVerification, 'not-performed');
  const first = stored(), done = JSON.parse(first);
  assert.equal(done.phase, 'finished');
  assert.equal(done.state.nodes.reviewHandoff.candidate, candidate);
  assert.ok(!first.includes(privateText) && !first.includes('sess_synthetic'), 'raw answer or session ID must not reach disk');
  assert.deepEqual(await f.record(approved.handoff), saved);
  assert.equal(stored(), first, 'An identical retry must not replace even the finished Omega checkpoint');
  const after = await f.report();
  assert.equal(after.manualHandoff.tirionArtifactSha256, createHash('sha256').update(JSON.stringify(example(approved.handoff))).digest('hex'));
  assert.equal(after.outcome, 'not-started', 'A manual receipt is not an executed or verified repair');
  assert.equal(after.publicationMode, 'disabled');
});

test('mismatched case, moved base, unapproved behavior and unsuitable artifact refuse without consuming the wait', async t => {
  const f = fixture(t), other = f.config(8);
  const { handoff } = await f.approve();
  const foreign = await f.approve(other);
  assert.notEqual(foreign.handoff, handoff);
  const changed = '9'.repeat(40);
  await Promise.all([
    assert.rejects(f.record(handoff, other), /No matching human approval/),
    assert.rejects(f.record(handoff, f.file, changed), /does not match this baseline/),
    assert.rejects(f.approve(f.file, changed), /different approval/),
    assert.rejects(f.approve(f.file, base, 'any-issue'), /Unrecognized case/),
    assert.rejects(f.record(handoff, f.file, base, base), /invalid handoff/),
    assert.rejects(f.record(handoff, f.file, base, candidate, JSON.stringify(example(foreign.handoff))), /out-of-scope Tirion result/),
    assert.rejects(f.approve(f.config(8, true)), /publishing must be disabled/),
  ]);
  assert.equal((await f.report()).manualHandoff.status, 'awaiting-tirion');
  assert.equal((await f.report(other)).manualHandoff.status, 'awaiting-tirion');
});

test('different concurrent results cannot overwrite one another, and withdrawal survives restart', async t => {
  const f = fixture(t), { handoff } = await f.approve();
  const results = await Promise.allSettled([f.record(handoff), f.record(handoff, f.file, base, '7'.repeat(40))]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const loser = results.find(r => r.status === 'rejected');
  assert.match(String(loser?.reason), /different Tirion return/);
  await f.action('withdraw', f.file, '--handoff', handoff);
  assert.equal((await f.action('withdraw', f.file, '--handoff', handoff)).status, 'withdrawn');
  await assert.rejects(f.record(handoff), /withdrawn/);
  await assert.rejects(f.approve(), /withdrawn/);
  const { manualHandoff } = await f.report();
  assert.equal(manualHandoff.status, 'withdrawn');
  assert.ok(!('candidate' in manualHandoff));
});

test('a mismatched persisted Omega checkpoint cannot be imported or reported as a completed repair', async t => {
  const f = fixture(t), { handoff } = await f.approve();
  const db = new DatabaseSync(f.db);
  try {
    db.prepare("UPDATE manual_tirion_handoff_v1 SET checkpoint=json_set(checkpoint, '$.state.input.handoff', ?)").run('a'.repeat(64));
  } finally { db.close(); }
  const status = await f.report();
  assert.equal(status.manualHandoff.status, 'inconsistent-receipts');
  assert.equal(status.outcome, 'not-started');
  await assert.rejects(f.record(handoff), /does not match its checkpoint/);
});

test('an unrecognized Omega graph version is not reported as a matching finished handoff', async t => {
  const f = fixture(t), { handoff } = await f.approve();
  await f.record(handoff);
  const db = new DatabaseSync(f.db);
  try {
    db.prepare("UPDATE manual_tirion_handoff_v1 SET checkpoint=json_set(checkpoint, '$.graphFingerprint', ?)").run('a'.repeat(64));
  } finally { db.close(); }
  assert.equal((await f.report()).manualHandoff.status, 'inconsistent-receipts');
  await assert.rejects(f.record(handoff), /does not match its checkpoint/);
});

test('the offline importer accepts a terminal structured result, never a prompt, incomplete run or oversized transcript', async () => {
  const handoff = 'c'.repeat(64), good = example(handoff), binding = { handoff, base, candidate };
  async function ingest(value: Uint8Array) { return fingerprintTirionReturn(Readable.from([value]), binding); }
  const json = (v: unknown) => Buffer.from(JSON.stringify(v));
  for (const bad of [
    { ...good, outcome: { status: 'incomplete' } }, { ...good, exit_classification: 'connection_lost' },
    { ...good, session_id: 'sess_ok\n' }, { ...good, structured_output_error: 'invalid' },
    { ...good, structured_output: { ...good.structured_output, anotherTask: privateText } },
    { ...good, structured_output: { ...good.structured_output, base: 'a'.repeat(40) } },
    { ...good, structured_output: { ...good.structured_output, candidate: 'b'.repeat(40) } },
    { ...good, structured_output: { ...good.structured_output, scenario: 'other-case' } },
  ]) await assert.rejects(ingest(json(bad)), /Invalid, incomplete or out-of-scope/);
  await assert.rejects(ingest(Buffer.alloc(65_537)), /Invalid, incomplete or out-of-scope/);
  await assert.rejects(ingest(Buffer.from([255])), /Invalid, incomplete or out-of-scope/);
  assert.equal(await ingest(json(good)), createHash('sha256').update(json(good)).digest('hex'));
});
