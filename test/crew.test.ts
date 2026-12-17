import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWorkQueue, createWorkQueueSqliteEventStore } from '@future-agi/omega-core';
import { run, type Services } from '../src/crew.ts';
import { Store, signalKey } from '../src/store.ts';
import type { Assessment, Config, Repair, Signal } from '../src/types.ts';

const repairAssessment: Assessment = {
  disposition: 'repair', reason: 'Reproduced locally', allowedPaths: ['fixture.ts'], evidence: ['fixture repro'],
};
function signal(id: string, kind: Signal['kind'] = 'issue'): Signal {
  return { id, kind, repo: 'fixture/local', title: id, detail: `local ${id}`, evidence: ['fixture intake'] };
}
async function fixture(signals: Signal[]) {
  const root = await mkdtemp(join(tmpdir(), 'nightcrew-crew-'));
  const config: Config = {
    stateDir: join(root, 'state'), publish: false, concurrency: 2,
    repos: [{ slug: 'fixture/local', path: root, allowedPaths: ['fixture.ts'] }],
  };
  let store = new Store(config.stateDir);
  let events = createWorkQueueSqliteEventStore({ databasePath: join(config.stateDir, 'queue.sqlite') });
  let queue = createWorkQueue({ eventStore: events });
  const calls = { history: [] as string[], assess: [] as string[], repair: [] as string[], verify: [] as string[] };
  const publications: { signal: Signal; assessment: Assessment; candidate?: Repair }[] = [];
  const effects: string[] = [];
  const services: Services = {
    discover: async () => ({ signals, errors: [] }),
    history: async (_config, _repo, s) => {
      calls.history.push(s.id);
      return { related: [], merges: [], priorFixes: [] };
    },
    assess: async (_config, _repo, s) => {
      calls.assess.push(s.id);
      return repairAssessment;
    },
    repair: async (_config, repo, s) => {
      calls.repair.push(s.id);
      return { base: 'a'.repeat(40), sha: 'b'.repeat(40), worktree: join(repo.path, s.id) };
    },
    verify: async (_config, _repo, s) => {
      calls.verify.push(s.id);
      return { passed: true, reason: 'Fixture checks passed', evidence: ['browser and Git fixture checks'] };
    },
    // A local capability port: routing here is observable, but never invokes git, gh or HTTP.
    publish: async (_config, _repo, s, a, _id, assertOwned, candidate) => {
      assertOwned();
      publications.push({ signal: s, assessment: a, candidate });
      return { status: 'recorded', reason: 'Local report-only fixture' };
    },
  };
  return {
    config, services, calls, publications, effects,
    get store() { return store; },
    once: () => run(config, { once: true, services, store, queue }),
    restart() {
      store.close();
      events.close?.();
      store = new Store(config.stateDir);
      events = createWorkQueueSqliteEventStore({ databasePath: join(config.stateDir, 'queue.sqlite') });
      queue = createWorkQueue({ eventStore: events });
    },
    async cleanup() {
      store.close();
      events.close?.();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('mixed intake overlaps independent cases, deduplicates replay and routes non-repairs', { timeout: 15_000 }, async () => {
  const issue = { ...signal('issue'), issue: 10 };
  const independent = signal('sonar-finding', 'sonar');
  const duplicate = { ...signal('duplicate'), issue: 11 };
  const config = signal('configuration', 'config');
  const f = await fixture([issue, independent, issue, duplicate, config]);
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let entered = 0;
  let overlapping = false;
  const history = f.services.history;
  f.services.history = async (...args) => {
    if (args[2].id === issue.id || args[2].id === independent.id) {
      entered++;
      if (entered === 2) { overlapping = true; release(); }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([barrier, new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Independent cases did not overlap')), 2_000);
        })]);
      } finally { clearTimeout(timer); }
    }
    return history(...args);
  };
  const assess = f.services.assess;
  f.services.assess = async (...args) => {
    const result = await assess(...args);
    if (args[2].id === duplicate.id) return { ...result, disposition: 'duplicate', canonicalIssue: 99 };
    if (args[2].kind === 'config') return { ...result, disposition: 'report-only' };
    return result;
  };
  try {
    await f.once();
    assert.equal(overlapping, true, 'both histories must enter before either can finish');
    assert.deepEqual([...f.calls.repair].sort(), ['issue', 'sonar-finding']);
    assert.deepEqual([...f.calls.verify].sort(), ['issue', 'sonar-finding']);
    assert.equal(f.publications.length, 4);
    const linked = f.publications.find(item => item.signal.id === duplicate.id)!;
    assert.equal(linked.assessment.disposition, 'duplicate');
    assert.equal(linked.assessment.canonicalIssue, 99);
    assert.equal(linked.candidate, undefined);
    const report = f.publications.find(item => item.signal.id === config.id)!;
    assert.equal(report.assessment.disposition, 'report-only');
    assert.equal(report.candidate, undefined);
    const before = structuredClone(f.calls);
    await f.once();
    assert.deepEqual(f.calls, before, 'exact replay must not repeat any completed stage');
    assert.equal(f.publications.length, 4, 'replay must not repeat publication routing');
    for (const s of [issue, independent, duplicate, config]) {
      assert.equal(f.store.state(signalKey(s))?.status, 'done');
      assert.equal(f.store.output<{ status: string }>(signalKey(s), 'publication')?.status, 'recorded');
    }
  } finally { release(); await f.cleanup(); }
});

test('fresh runners retain completed stages while the same Sonar candidate waits for green', { timeout: 15_000 }, async () => {
  const s = signal('sonar-candidate', 'sonar');
  const f = await fixture([s]);
  const candidates: Repair[] = [];
  let green = false;
  f.services.publish = async (_config, _repo, routed, a, _id, assertOwned, candidate, verification) => {
    assertOwned();
    assert.equal(routed.id, s.id);
    assert.equal(a.disposition, 'repair');
    assert.equal(verification?.passed, true);
    assert.ok(candidate);
    candidates.push(candidate);
    if (!green) return { status: 'waiting', reason: 'Sonar analysis pending for candidate SHA' };
    f.effects.push(candidate.sha);
    return { status: 'published', reason: 'Local Sonar gate green' };
  };
  const id = signalKey(s);
  try {
    await f.once();
    assert.equal(f.store.state(id)?.status, 'waiting');
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.calls, { history: [s.id], assess: [s.id], repair: [s.id], verify: [s.id] });
    const completed = structuredClone(f.calls);
    // Reopen both SQLite handles and rebuild the real queue, not an in-memory runner replay.
    f.restart();
    await f.once();
    assert.equal(candidates.length, 1, 'waiting due time must suppress early gate polling');
    // Advance only application scheduling, without sleeps or changing the candidate outputs.
    f.store.db.prepare('UPDATE cases SET due=0 WHERE id=?').run(id);
    await f.once();
    assert.equal(candidates.length, 2);
    assert.deepEqual(f.effects, [], 'pending Sonar may not reach the publishing capability');
    assert.equal(f.store.state(id)?.status, 'waiting');
    green = true;
    f.restart();
    f.store.db.prepare('UPDATE cases SET due=0 WHERE id=?').run(id);
    await f.once();
    assert.equal(candidates.length, 3);
    assert.deepEqual(candidates, [candidates[0], candidates[0], candidates[0]], 'gate retries must retain base, SHA and worktree');
    assert.deepEqual(f.calls, completed, 'restart must not reassess, repair or reverify completed stages');
    assert.deepEqual(f.effects, [candidates[0]!.sha]);
    assert.equal(f.store.state(id)?.status, 'done');
    assert.equal(f.store.output<{ status: string }>(id, 'publication')?.status, 'published');
    await f.once();
    assert.equal(f.effects.length, 1, 'completed candidate must not publish twice');
  } finally { await f.cleanup(); }
});

test('failed browser or Git verification never routes to the publisher', { timeout: 15_000 }, async () => {
  const browser = signal('browser-failure');
  const git = signal('git-failure', 'dependency');
  const f = await fixture([browser, git]);
  f.services.verify = async (_config, _repo, s) => {
    f.calls.verify.push(s.id);
    return {
      passed: false,
      reason: s.id === browser.id ? 'Browser acceptance route failed' : 'Git changed paths exceed allowlist',
      evidence: [s.id === browser.id ? 'fixture screenshot mismatch' : 'fixture unauthorized path'],
    };
  };
  let publisherCalls = 0;
  f.services.publish = async () => {
    publisherCalls++;
    assert.fail('failed verification must not invoke even a local publisher capability');
  };
  try {
    await f.once();
    assert.deepEqual([...f.calls.repair].sort(), [browser.id, git.id].sort());
    assert.deepEqual([...f.calls.verify].sort(), [browser.id, git.id].sort());
    assert.equal(publisherCalls, 0);
    for (const s of [browser, git]) {
      const result = f.store.output<{ status: string; reason: string }>(signalKey(s), 'publication');
      assert.equal(result?.status, 'blocked');
      assert.match(result!.reason, s === browser ? /Browser acceptance/ : /Git changed paths/);
      assert.equal(f.store.state(signalKey(s))?.status, 'done');
    }
    await f.once();
    assert.equal(publisherCalls, 0);
    assert.equal(f.calls.verify.length, 2, 'blocked completed cases must not retry verification');
  } finally { await f.cleanup(); }
});
