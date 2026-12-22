import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beginEvidence, shiftMs, submissionLog } from '../src/fleet-evidence.ts';
import { Store } from '../src/store.ts';

const release = 'a'.repeat(40), repo = 'example/fixture', base = 'b'.repeat(40);
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-')));
  const store = new Store(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  // Only private, temporary databases. Tests never write into the repository's runs directory.
  const insert = store.db.prepare('INSERT INTO status(time,case_id,event,detail) VALUES(?,?,?,?)');
  function session(duration = shiftMs, stage = 'sonar-linked', start = Date.parse('2026-12-18T00:00:00Z')) {
    const run = randomUUID();
    const row = (sequence: number, event: string, elapsedMs: number, fields: object) => insert.run(
      new Date(start + elapsedMs).toISOString(), run, event, JSON.stringify({ run, sequence, elapsedMs, ...fields, raw: 'PRIVATE' }));
    row(0, 'shift.start', 0, { repo, release });
    row(1, 'shift.work', 100, { issue: 31, base, stage });
    row(2, 'shift.work', duration - 1, { issue: 31, base, stage: 'pr-review', pull: { number: 44, head: 'c'.repeat(40), body: 'SECRET' } });
    row(3, 'shift.end', duration, {});
    return run;
  }
  return { store, session };
}

test('a live audit correlates stages by UTC and run ID, never joins another process after interruption', t => {
  const { store } = fixture(t);
  const first = beginEvidence(store, repo, release);
  first.record({ issue: 8, base }, 'triage-start');
  const next = beginEvidence(store, repo, release);
  next.record({ issue: 8, base }, 'repair-start');
  next.end();
  const row = store.db.prepare("SELECT time,detail FROM status WHERE case_id=? AND event='shift.work'").get(first.run)!;
  assert.match(String(row.time), /Z$/);
  assert.equal(JSON.parse(String(row.detail)).stage, 'triage-start');
  for (const run of [first.run, next.run]) assert.throws(() => submissionLog(store, run), /Incomplete/);
});

test('review copy contains only approved fields of one session and preserves PR and release pins', t => {
  const { store, session } = fixture(t);
  const run = session();
  const out = submissionLog(store, run);
  assert.doesNotMatch(out, /SECRET|PRIVATE/);
  const rows = out.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows[0].release, release);
  assert.equal(rows[1].issue, 31);
  assert.equal(rows[2].pr, 44);
  assert.equal(rows[3].elapsedMs, shiftMs);
  assert.ok(rows.every(r => r.run === run));
  store.db.prepare("DELETE FROM status WHERE case_id=? AND json_extract(detail,'$.sequence')=2").run(run);
  assert.throws(() => submissionLog(store, run), /Incomplete/);
});

test('exports known steps with their case and refuses unknown names or outcomes', t => {
  const { store, session } = fixture(t);
  const withStep = (name: string, outcome: string) => {
    const run = session();
    store.db.prepare(`UPDATE status SET event='shift.step', detail=json_set(json_remove(detail,'$.stage','$.pull'),
      '$.name',?,'$.outcome',?) WHERE case_id=? AND json_extract(detail,'$.sequence')=2`).run(name, outcome, run);
    return run;
  };
  const row = JSON.parse(submissionLog(store, withStep('publisher-branch', 'confirmed')).split('\n')[2]!);
  assert.equal(row.step, 'publisher-branch');
  assert.equal(row.outcome, 'confirmed');
  assert.equal(row.issue, 31);
  assert.equal(row.raw, undefined);
  assert.throws(() => submissionLog(store, withStep('SECRET', 'confirmed')), /Incomplete/);
  assert.throws(() => submissionLog(store, withStep('publisher-branch', 'SECRET')), /Incomplete/);
});

test('rejects short, idle, off-event, injected and clock-shifted evidence', t => {
  const { store, session } = fixture(t);
  const jumped = session();
  store.db.prepare("UPDATE status SET time='2026-12-18T07:00:00.000Z' WHERE case_id=? AND event='shift.end'").run(jumped);
  for (const run of [session(shiftMs - 1), session(shiftMs, 'waiting'), session(shiftMs, 'PRIVATE'),
    session(shiftMs, 'published', Date.parse('2026-12-24T00:00:00Z')), jumped, '../bad']) {
    assert.throws(() => submissionLog(store, run), /Incomplete/);
  }
});
