import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Store } from '../src/store.ts';
import { executionBudget, fleetReport, overlaps, scheduleFleet, type FleetPorts } from '../src/fleet-scheduler.ts';
import type { FleetConfig, FleetCase } from '../src/fleet-config.ts';
import { main } from '../src/cli.ts';

const item = (issue: number): FleetCase => ({ key: `case-${issue}`, issue, base: 'a'.repeat(40),
  cause: `sha256:${issue.toString(16).padStart(64, '0')}`, paths: [`src/f${issue}`], resources: [`sonar:f${issue}`] });
function fixture(t: TestContext, count = 3) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-')));
  const store = new Store(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const config: FleetConfig = { version: 1, repo: 'owner/target', branch: 'main', limit: 25, workers: 4, memoryMiB: 512,
    cases: Array.from({ length: count }, (_, i) => item(i + 1)) };
  const events: Record<string, unknown>[] = [];
  const ports: FleetPorts = { assertConfig: async () => {}, emit: event => events.push(event),
    tick: async () => ({ status: 'waiting' }), inspect: async () => 'pending' };
  const once = (budget = 4) => scheduleFleet(store, config, ports, { once: true, budget: () => budget });
  return { root, store, config, ports, events, once };
}

test('1000+ ready cases never exceed 25 lifecycle slots; worker count follows CPU, memory and provider cap', async t => {
  const { config, ports, once, events } = fixture(t, 1500);
  assert.equal(executionBudget(config, 8, 512 * 1024 ** 2 - 1), 0);
  assert.equal(executionBudget(config, 8, 1024 ** 3), 2);
  assert.equal(executionBudget(config, 2, 32 * 1024 ** 3), 2);
  assert.equal(executionBudget(config, 64, 32 * 1024 ** 3), 4);
  const seen = new Set<number>();
  let workers = 0, peak = 0;
  ports.tick = async entry => {
    seen.add(entry.issue);
    peak = Math.max(peak, ++workers);
    await new Promise(resolve => setImmediate(resolve));
    --workers;
    return { status: 'published', pull: { head: 'b'.repeat(40), number: entry.issue } };
  };
  assert.equal((await once(0)).active, 0);
  assert.equal((await once()).active, 25);
  assert.equal(peak, 4);
  assert.equal(seen.size, 25);
  assert.equal(seen.has(26), false);
  assert.equal((await once(64)).active, 25);
  assert.ok(events.every(e => Number(e.active) <= 25));
  await assert.rejects(scheduleFleet(fixture(t).store, { ...config, limit: 26 }, ports, { once: true }), /limit/);
});

test('same issue, cause, file, subtree and shared dependency are exclusive, not adjacent prefixes', () => {
  const a = item(1), b = item(2);
  for (const change of [{ issue: a.issue }, { cause: a.cause }, { paths: a.paths }, { paths: ['src/f1/index.js'] }, { resources: a.resources }]) {
    assert.ok(overlaps(a, { ...b, ...change }));
    assert.ok(overlaps({ ...b, ...change }, a));
  }
  assert.equal(overlaps(a, item(10)), false);
});

test('an unrelated case proceeds while another waits; a conflicting case starts only after release', async t => {
  const { config, store, ports } = fixture(t);
  const started: number[] = [];
  let unblock!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  ports.tick = async ({ issue }) => {
    started.push(issue);
    if (issue === 1) await blocked;
    if (issue === 3) unblock();
    return { status: issue === 1 ? 'no-repair' : 'waiting' };
  };
  const result = await scheduleFleet(store, { ...config, limit: 2, cases: [item(1), { ...item(2), paths: ['src/f1/x'] }, item(3)] }, ports, { once: true, budget: () => 2 });
  assert.deepEqual(started, [1, 3, 2]);
  assert.equal(result.active, 2);
});

test('open, conflicting and mergeable PRs survive coordinator restarts; only merge/close releases the slot', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const { config, ports, store, root } = fixture(t);
  const manifest = { ...config, limit: 1 };
  const run = (db: Store) => scheduleFleet(db, manifest, ports, { once: true, budget: () => 1 });
  const seen: number[] = [];
  ports.tick = async entry => { seen.push(entry.issue); return { status: 'published', pull: { number: 40 + entry.issue, head: 'c'.repeat(40) } }; };
  await run(store);
  const restart = new Store(root);
  try {
    for (const status of ['pending', 'conflict', 'mergeable', 'merged', 'closed'] as const) {
      t.mock.timers.tick(61_000);
      ports.inspect = async (entry, pull) => { assert.equal(pull.number, entry.issue + 40); return status; };
      const result = await run(restart);
      assert.equal(result.active, 1);
      assert.equal(result.cases.find(row => row.key === (status === 'closed' ? 'case-2' : 'case-1'))?.status, status);
      assert.deepEqual(seen, status === 'merged' ? [1, 2] : status === 'closed' ? [1, 2, 3] : [1]);
    }
  } finally { restart.close(); }
});

test('a merged overlapping case shares only its PR reference; a moved base requires independent reapproval', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const { store, ports, config } = fixture(t, 2);
  const first = item(1), other = { ...item(2), paths: ['src/f1/inner'] };
  const run = (cases: FleetCase[]) => scheduleFleet(store, { ...config, cases }, ports, { once: true, budget: () => 2 });
  const seen: unknown[] = [];
  ports.tick = async (entry, _guard, _bind, history) => {
    if (entry.issue === 1) return { status: 'published', pull: { number: 99, head: 'c'.repeat(40) } };
    seen.push(history);
    return { status: entry.base === first.base ? 'stale-base' : 'waiting' };
  };
  ports.inspect = async () => 'merged';
  assert.equal((await run([first, other])).cases.length, 1);
  t.mock.timers.tick(61000);
  assert.equal((await run([first, other])).cases.find(s => s.issue === 2)?.status, 'stale-base');
  const revised = { ...other, key: 'again', base: 'd'.repeat(40) };
  assert.equal((await run([revised])).active, 1);
  await scheduleFleet(store, { ...config, cases: [revised, item(3)] }, { ...ports, tick: async (entry, _g, _b, history) => {
    if (entry.issue === 3) assert.deepEqual(history, []);
    return { status: 'waiting' };
  } }, { once: true, budget: () => 2 });
  const reference = [{ issue: 1, number: 99, status: 'merged' }];
  assert.deepEqual(seen, [reference, reference]);
});

test('overlapping coordinators, changed scope and missing active records cannot displace a reservation', async t => {
  const { config, store, once, ports } = fixture(t, 1);
  const lock = store.claim('fleet-coordinator', 'other', 120000)!;
  await assert.rejects(once(), /coordinator/);
  lock.release();
  ports.tick = async () => { throw new Error('private provider detail'); };
  const first = await once();
  assert.equal(first.cases[0]?.status, 'retry');
  assert.doesNotMatch(JSON.stringify(first), /private provider/);
  for (const cases of [[], [{ ...item(1), paths: ['different'] }]]) {
    await assert.rejects(scheduleFleet(store, { ...config, cases }, ports, { once: true }), /omitted|changed scope/);
  }
  assert.equal(fleetReport(store).active, 1);
});

test('a superseded lease cannot save an outcome and a changed approval cannot resume the interrupted job', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const { store, ports, once } = fixture(t, 1);
  let continued = false;
  ports.tick = async (_entry, guard, bind) => {
    bind('approved');
    t.mock.timers.tick(121000);
    await guard();
    continued = true;
    return { status: 'no-repair' };
  };
  await assert.rejects(once(), /fence/);
  assert.equal(fleetReport(store).cases[0]?.status, 'reserved');
  ports.tick = async (_entry, _guard, bind) => {
    bind('different');
    continued = true;
    return { status: 'no-repair' };
  };
  assert.equal((await once()).cases[0]?.status, 'retry');
  assert.equal(continued, false);
});

test('a deadline that passes during a config check ends the shift normally without new work', async t => {
  const { store, config, ports } = fixture(t, 1);
  let now = 1000, checks = 0;
  t.mock.method(performance, 'now', () => now);
  ports.assertConfig = async () => { if (++checks === 2) now += 6 * 60 * 60_000; };
  ports.tick = async () => assert.fail('No dispatch after the deadline');
  assert.equal((await scheduleFleet(store, config, ports, { budget: () => 1 })).active, 0);
  assert.equal(checks, 2);
});

test('one provider outage does not shorten backoff or block independent work', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const { ports, once } = fixture(t);
  const calls: number[] = [];
  ports.tick = async entry => {
    calls.push(entry.issue);
    if (entry.issue === 1) throw new Error('unavailable');
    return { status: 'no-repair' };
  };
  assert.equal((await once(1)).active, 1);
  t.mock.timers.tick(61_000);
  await once();
  assert.deepEqual(calls, [1, 2, 3]);
  t.mock.timers.tick(60_000);
  await once();
  assert.deepEqual(calls, [1, 2, 3, 1]);
});

test('fleet commands cannot select a manifest or worker from CLI arguments', async () => {
  for (const command of ['fleet-shift', 'fleet-report']) await assert.rejects(main([command, '--config', 'elsewhere']), /no path arguments/);
});
