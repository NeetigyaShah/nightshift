import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readPilotOutcome } from '../src/pilot-outcome.ts';
import { Store } from '../src/store.ts';
import type { Signal } from '../src/types.ts';

const base = '1'.repeat(40), head = '2'.repeat(40), diff = '3'.repeat(64);
const selected = { repo: 'Fixture/Books', issue: 3 }, project = 'fixture_books';
const secret = 'PRIVATE-MATERIAL-DO-NOT-RETURN';
const signal: Signal = { ...selected, kind: 'issue', id: '3', title: secret, detail: secret, evidence: [] };
const acceptance = { base, scenario: secret + ' count-lines on an empty list', expected: secret + ' 0 lines', observed: secret + ' 1 line' };
const assessed = { disposition: 'repair', rootCause: secret, acceptance };
const vortex = { project, candidate: head, status: 'passed', diffSha256: diff };
const candidate = { base, sha: head, vortex, worktree: '/private/' + secret };
const passed = { passed: true, reason: secret, evidence: [secret] };
const finish = { status: 'recorded', reason: secret, attempt: 1, base, candidate: head, vortex, sonarQualityGate: 'not-run' };
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nightcrew-pilot-report-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateRoot = join(root, 'state'), checkout = join(root, 'books'), file = join(root, 'config.json');
  for (const dir of [stateRoot, checkout]) mkdirSync(dir, { mode: 0o700 });
  const state = join(stateRoot, 'one');
  writeFileSync(file, JSON.stringify({ stateDir: 'one', repos: [{ slug: selected.repo.toLowerCase(), path: checkout, sonarProject: project }],
    pilot: selected, publish: false, tirion: '/does/not/exist' }));
  function cliReport() {
    const result = spawnSync(process.execPath, [cli, 'report', '--config', file], {
      env: { ...process.env, NIGHTCREW_STATE_ROOT: stateRoot }, encoding: 'utf8', timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(secret), 'Raw case data, worker output and other cases must not be printed');
    const output = JSON.parse(result.stdout);
    assert.equal(output.event, 'morning.report');
    assert.ok(!('entries' in output), 'Pilot mode must not include an unscoped event log');
    return output.pilot;
  }
  function seed(fn: (store: Store, id: string) => void) {
    const store = new Store(state);
    try { fn(store, store.inbox(signal, true)); } finally { store.close(); }
  }
  return { state, seed, cliReport, read: () => readPilotOutcome(state, selected, project) };
}

test('report with no pilot case works without workers and does not create a state directory', t => {
  const f = fixture(t);
  assert.equal(f.cliReport().outcome, 'not-started');
  assert.equal(existsSync(f.state), false);
  const other = new Store(f.state);
  try { other.inbox({ ...signal, issue: 8 }, true); other.inbox(signal, false); }
  finally { other.close(); }
  assert.equal(f.cliReport().outcome, 'not-started');
});

test('report survives reopening the state; only the selected, matched local verdict is shown', t => {
  const f = fixture(t);
  f.seed((s, id) => { s.save(id, 'assessment', assessed); s.save(id, 'repair-1', candidate); });
  const interrupted = f.cliReport();
  assert.equal(interrupted.outcome, 'in-progress');
  assert.equal(interrupted.attempts[0].inspector, 'not-recorded');
  assert.equal(interrupted.handover, 'not-recorded');
  assert.equal(interrupted.sonarQualityGate, 'not-recorded');
  f.seed((s, id) => {
    s.save(id, 'verification-1', passed); s.save(id, 'publication', finish);
    const foreign = s.inbox({ ...signal, issue: 8 }, true);
    const insert = s.db.prepare("INSERT INTO status(time,case_id,event,detail) VALUES('utc',?,?,?)");
    insert.run(id, 'pilot.recovery', '{}');
    for (let i = 0; i < 501; i++) insert.run(foreign, 'unrelated.event', secret);
  });
  assert.equal(f.read().outcome, 'awaiting-settlement');
  f.seed((s, id) => s.settle(id, false));
  const result = f.cliReport();
  assert.equal(result.source, 'local-pilot-receipts');
  assert.equal(result.outcome, 'local-inspection-recorded');
  assert.equal(result.recovery, 'resume-recorded');
  assert.equal(result.publicationMode, 'disabled');
  assert.equal(result.sonarQualityGate, 'not-run');
  assert.deepEqual(result.baseline, { disposition: 'repair', base, expectedAndObserved: 'recorded-text-withheld' });
  assert.deepEqual(result.attempts, [{ round: 1, candidate: head, vortex: 'matching-receipt-recorded', inspector: 'pass-recorded' }]);
  assert.deepEqual(f.cliReport(), result);
});

test('blocked pilot, abstention and missing check are not synonyms for a verified fix', t => {
  const f = fixture(t);
  f.seed((s, id) => { s.save(id, 'publication', { status: 'blocked', reason: secret }); s.settle(id, false); });
  assert.equal(f.read().outcome, 'blocked');
  f.seed((s, id) => { s.save(id, 'assessment', { disposition: 'duplicate' }); s.save(id, 'publication', { status: 'recorded', reason: secret }); });
  const noRepair = f.cliReport();
  assert.equal(noRepair.outcome, 'no-repair'); assert.equal(noRepair.baseline.disposition, 'duplicate');
  f.seed((s, id) => s.save(id, 'assessment', assessed));
  assert.equal(f.read().outcome, 'inconsistent-receipts');
});

test('orphaned, stale, damaged or cross-case records can never produce a successful handover', t => {
  const f = fixture(t);
  f.seed((s, id) => { s.save(id, 'assessment', assessed); s.save(id, 'verification-1', passed); });
  assert.equal(f.read().outcome, 'inconsistent-receipts');
  f.seed((s, id) => s.save(id, 'repair-1', { ...candidate, vortex: { ...vortex, project: 'foreign' } }));
  assert.equal(f.read().outcome, 'inconsistent-receipts');
  f.seed((s, id) => { s.save(id, 'repair-1', candidate); s.save(id, 'publication', { ...finish, candidate: base }); });
  assert.equal(f.read().outcome, 'inconsistent-receipts');
  f.seed((s, id) => s.save(id, 'publication', { ...finish, vortex: { ...vortex, diffSha256: '9'.repeat(64) } }));
  assert.equal(f.read().outcome, 'inconsistent-receipts');
  f.seed((s, id) => s.db.prepare("UPDATE outputs SET value='not-json' WHERE case_id=? AND stage='publication'").run(id));
  assert.equal(f.read().outcome, 'inconsistent-receipts');
  f.seed((s, id) => { s.save(id, 'publication', finish); s.db.prepare('UPDATE cases SET signal=? WHERE id=?').run(JSON.stringify({ ...signal, issue: 44 }), id); });
  assert.equal(f.cliReport().outcome, 'inconsistent-receipts');
});

test('bounded correction history reports latest rejection without claiming a quality gate', t => {
  const f = fixture(t), second = '4'.repeat(40);
  const nextVortex = { ...vortex, candidate: second };
  f.seed((s, id) => {
    s.save(id, 'assessment', assessed); s.save(id, 'repair-1', candidate);
    s.save(id, 'verification-1', { passed: false, retryable: true, reason: secret, evidence: [] });
    s.save(id, 'repair-2', { ...candidate, sha: second, vortex: nextVortex });
    s.save(id, 'verification-2', { passed: false, reason: secret, evidence: [] });
    s.save(id, 'publication', { ...finish, status: 'blocked', attempt: 2, candidate: second, vortex: nextVortex });
    s.settle(id, false);
  });
  const result = f.cliReport();
  assert.deepEqual(result.attempts.map((v: { inspector: string }) => v.inspector), ['rejected-retry-allowed', 'rejected-no-retry']);
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.sonarQualityGate, 'not-run');
});
