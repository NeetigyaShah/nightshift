import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loggedCommand, step, withSteps } from '../src/workflow-log.ts';
import { Store } from '../src/store.ts';
import { beginEvidence } from '../src/fleet-evidence.ts';

test('parallel async work stays on its own timeline, including retries and failures without raw errors', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'steps-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = [11, 12].map(issue => loggedCommand(root, 'run', async () => {
    step('case-history', 'started');
    await new Promise(resolve => setImmediate(resolve));
    if (issue === 11) throw new Error('private raw details');
    step('case-history', 'completed');
    step('case-repair-attempt', 'resumed');
  }, issue));
  const result = await Promise.allSettled(calls);
  assert.deepEqual(result.map(r => r.status), ['rejected', 'fulfilled']);
  const folder = join(root, 'runs');
  const sessions = new Set<string>();
  for (const file of readdirSync(folder)) {
    const source = readFileSync(join(folder, file), 'utf8');
    assert.doesNotMatch(source, /private raw details/);
    const records = source.trim().split('\n').map(line => JSON.parse(line));
    const { issue, run } = records[0];
    sessions.add(run);
    assert.ok(records.every((r, i) => r.issue === issue && r.run === run && r.sequence === i && new Date(r.time).toISOString() === r.time));
    assert.deepEqual(records.map(r => r.outcome), issue === 11 ? ['started', 'failed'] : ['started', 'completed', 'resumed', 'completed']);
  }
  assert.equal(sessions.size, 2);
});

test('connected sessions bind unnumbered steps to the active case without misattributing a repository sweep', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'steps-')));
  const store = new Store(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const audit = beginEvidence(store, 'example/repo', 'a'.repeat(40));
  const entry = { issue: 11, base: 'b'.repeat(40) };
  await audit.trace(entry, async () => {
    step('case-history', 'completed');
    step('publisher-branch', 'started', 11);
    step('publisher-branch', 'confirmed', 11);
  });
  await audit.trace(entry, async () => step('case-history', 'completed', 12));
  await audit.trace(entry, async () => step('case-history', 'completed', 12), true);
  const rows = store.db.prepare("SELECT detail FROM status WHERE case_id=? AND event='shift.step' ORDER BY id").all(audit.run);
  assert.deepEqual(rows.map(row => JSON.parse(String(row.detail)).issue), [11, 11, 11, 12]);
  // The misdirected step is not recorded against issue 11; its missing number makes the run unexportable.
  assert.deepEqual(rows.map(row => JSON.parse(String(row.detail)).sequence), [1, 2, 3, 5]);
});

test('a failing log never interrupts the work it observes', async () => {
  const done: string[] = [];
  const result = await withSteps(() => { throw new Error('disk full'); }, async () => {
    step('publisher-branch', 'started', 1);
    done.push('pushed');
    step('publisher-branch', 'completed', 1);
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.deepEqual(done, ['pushed']);
});
