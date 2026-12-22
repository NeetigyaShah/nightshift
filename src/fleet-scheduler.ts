import { availableParallelism, freemem } from 'node:os';
import { randomUUID } from 'node:crypto';
import { hashTriage } from './issue-triage-config.ts';
import type { FleetCase, FleetConfig } from './fleet-config.ts';
import { shiftMs, type RecordWork } from './fleet-evidence.ts';
import type { PrState } from './fleet-github.ts';
import { pilotCaseId, type Store } from './store.ts';

export type Pull = { number: number; head: string };
type Review = PrState;
export type Tick = { status: 'waiting' | 'held' | 'no-repair' | 'stale-base' | 'rejected' } |
  { status: 'published'; pull: Pull };
type Status = Review | Tick['status'] | 'reserved' | 'retry';
type Slot = { key: string; pin: string; status: Status; due: number; failures: number; fingerprint?: string; pull?: Pull;
  issue: number; base: string; caseId: string; updated: string; repo: string; cause: string; paths: string[]; resources: string[] };
export type RelatedPull = { issue: number; number: number; status: 'merged' | 'closed' };
export type FleetPorts = {
  assertConfig(): Promise<void>;
  record?: RecordWork;
  tick(entry: FleetCase, guard: () => Promise<void>, bind: (fingerprint: string) => void, history?: RelatedPull[]): Promise<Tick>;
  inspect(entry: FleetCase, pull: Pull): Promise<Review>;
  emit(event: Record<string, unknown>): void;
};
function finished(status: Status) {
  return status === 'merged' || status === 'closed' || status === 'no-repair' || status === 'rejected' || status === 'stale-base';
}
const period = 60_000;
const ttl = 120_000;
const ceiling = 25;

// A waiting PR keeps its lifecycle slot and scope but consumes no execution permit.
export function executionBudget(config: FleetConfig, cpus = availableParallelism(), free = freemem()) {
  return Math.max(0, Math.min(ceiling, config.limit, config.workers, cpus, Math.floor(free / (config.memoryMiB * 1024 ** 2))));
}

type Reach = Pick<FleetCase, 'issue' | 'cause' | 'paths' | 'resources'>;
export function overlaps(a: Reach, b: Reach) {
  return a.issue === b.issue || a.cause === b.cause || a.resources.some(key => b.resources.includes(key)) ||
    a.paths.some(left => b.paths.some(right => left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)));
}

function snapshot(store: Store) {
  store.db.exec('CREATE TABLE IF NOT EXISTS fleet_slots (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  return store.db.prepare('SELECT value FROM fleet_slots').all().map(row => JSON.parse(String(row.value)) as Slot);
}

export function fleetReport(store: Store) {
  const rows = snapshot(store);
  return { active: rows.filter(row => !finished(row.status)).length,
    cases: rows.map(({ key, caseId, issue, base, status, updated, due, failures, pull }) =>
      ({ key, caseId, issue, base, status, updated, due, failures, pull })) };
}

// Single coordinator per private state root. The lease fences all durable decisions;
// existing Omega journals and the per-case publication lease fence the external effects.
export async function scheduleFleet(store: Store, config: FleetConfig, ports: FleetPorts,
  options: { once?: boolean; budget?: () => number } = {}) {
  const lease = store.claim('fleet-coordinator', randomUUID(), ttl);
  if (!lease) throw new Error('Another fleet coordinator owns this state');
  const running = new Map<string, Promise<void>>();
  let stopped = false;
  const heartbeat = setInterval(() => { try { lease.renew(); } catch { stopped = true; } }, ttl / 3);
  const deadline = performance.now() + shiftMs;
  const guard = async () => {
    await ports.assertConfig();
    lease.assert();
    if (stopped || performance.now() >= deadline) throw new Error('Fleet dispatch expired');
  };
  try {
    await guard();
    if (!Number.isInteger(config.limit) || config.limit < 1 || config.limit > ceiling) throw new Error('Invalid fleet limit');
    const entries = new Map(config.cases.map(entry => [entry.key, entry]));
    const pins = new Map(config.cases.map(entry => [entry.key, hashTriage([config.repo, config.branch, entry])]));
    const active = new Map<string, Slot>();
    const known = new Set<string>();
    // Settled PRs are shared with exactly the cases that had to wait for them: same overlap rule, newest ten.
    const settled: Slot[] = [];
    function remember(slot: Slot) {
      if (slot.pull && slot.repo === config.repo) settled.push(slot);
    }
    function related(entry: FleetCase) {
      const found: RelatedPull[] = [];
      for (const { issue, pull, status, ...reach } of settled) {
        if ((status === 'merged' || status === 'closed') && overlaps({ ...reach, issue }, entry)) found.push({ issue, number: pull!.number, status });
      }
      return found.slice(-10);
    }
    for (const slot of snapshot(store).sort((a, b) => a.updated.localeCompare(b.updated))) {
      if (pins.has(slot.key) && pins.get(slot.key) !== slot.pin) throw new Error('Fleet key reused for changed scope');
      known.add(slot.key);
      if (finished(slot.status)) { remember(slot); continue; }
      if (!entries.has(slot.key)) throw new Error('Active case omitted from fleet manifest');
      active.set(slot.key, slot);
    }
    if (active.size > config.limit) throw new Error('Cannot discard active fleet slots');
    const queue = config.cases.filter(entry => !known.has(entry.key)).reverse();
    const deferred = new Map<string, FleetCase[]>();
    const attempted = new Set<string>();
    const save = store.db.prepare('INSERT INTO fleet_slots VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value');
    const persist = (slot: Slot) => {
      slot.updated = new Date().toISOString();
      store.db.exec('BEGIN IMMEDIATE');
      try {
        lease.assert();
        save.run(slot.key, JSON.stringify(slot));
        store.db.exec('COMMIT');
      } catch (error) { store.db.exec('ROLLBACK'); throw error; }
    };
    const event = (slot: Slot, elapsedMs: number) => {
      const detail = { key: slot.key, caseId: slot.caseId, base: slot.base, issue: slot.issue, status: slot.status, pull: slot.pull,
        elapsedMs, active: active.size, attemptsSinceSuccess: slot.failures };
      ports.record?.(slot, slot.status, slot.pull);
      store.log('fleet.case', detail, slot.key);
      ports.emit({ time: new Date().toISOString(), event: 'fleet.case', ...detail });
    };
    const next = () => {
      const now = Date.now();
      for (const slot of active.values()) {
        if (slot.due <= now && !running.has(slot.key) && (!options.once || !attempted.has(slot.key))) return slot;
      }
      if (active.size >= config.limit) return;
      while (queue.length) {
        const entry = queue.pop()!;
        const owner = [...active.keys()].find(key => overlaps(entries.get(key)!, entry));
        if (owner) {
          const waiting = deferred.get(owner) ?? [];
          waiting.push(entry);
          deferred.set(owner, waiting);
          continue;
        }
        const slot: Slot = { key: entry.key, pin: pins.get(entry.key)!, status: 'reserved', due: now, failures: 0,
          issue: entry.issue, base: entry.base, caseId: pilotCaseId(config.repo, entry.issue), updated: new Date(now).toISOString(),
          repo: config.repo, cause: entry.cause, paths: entry.paths, resources: entry.resources };
        persist(slot);
        active.set(entry.key, slot);
        event(slot, 0);
        return slot;
      }
    };
    async function advance(slot: Slot) {
      const start = performance.now(), entry = entries.get(slot.key)!;
      const bind = (fingerprint: string) => {
        if (slot.fingerprint && slot.fingerprint !== fingerprint) throw new Error('Fleet approval changed across restart');
        if (!slot.fingerprint) { slot.fingerprint = fingerprint; persist(slot); }
      };
      try {
        await guard();
        if (slot.pull) slot.status = await ports.inspect(entry, slot.pull);
        else {
          const result = await ports.tick(entry, guard, bind, related(entry));
          if (result.status === 'published') slot.pull = result.pull;
          slot.status = result.status;
        }
        slot.failures = 0;
      } catch {
        // Unknown outcomes (including a lost response) retain both slot and scope.
        slot.status = 'retry';
        slot.failures++;
      }
      slot.due = finished(slot.status) ? 0 : Date.now() + period * 2 ** Math.min(4, slot.failures);
      persist(slot);
      if (finished(slot.status)) {
        active.delete(slot.key);
        remember(slot);
        const waiting = deferred.get(slot.key);
        if (waiting) { queue.push(...waiting.reverse()); deferred.delete(slot.key); }
      }
      event(slot, Math.round(performance.now() - start));
    }
    store.log('fleet.start', { repo: config.repo, branch: config.branch, queued: queue.length, active: active.size, limit: config.limit });
    const started = performance.now();
    while (!stopped && performance.now() < deadline) {
      await ports.assertConfig();
      lease.assert();
      // Reaching the deadline during a check is a normal end of shift, not a failure.
      if (performance.now() >= deadline) break;
      const capacity = Math.min(config.limit, options.budget?.() ?? executionBudget(config));
      while (running.size < capacity) {
        const slot = next();
        if (!slot) break;
        if (options.once) attempted.add(slot.key);
        running.set(slot.key, advance(slot).catch(() => { stopped = true; }).finally(() => running.delete(slot.key)));
      }
      if (running.size) {
        // A slow worker must not prevent another slot from resuming when its retry falls due.
        let wake: ReturnType<typeof setTimeout> | undefined;
        const pending = [...running.values()];
        if (running.size < capacity) {
          const due = [...active.values()].filter(s => !running.has(s.key) && !attempted.has(s.key)).map(s => s.due - Date.now());
          if (due.length) pending.push(new Promise<void>(resolve => { wake = setTimeout(resolve, Math.max(1, Math.min(...due))); }));
        }
        try { await Promise.race(pending); } finally { clearTimeout(wake); }
      }
      else if (options.once || (!active.size && !queue.length)) break;
      else {
        const wait = capacity ? Math.min(period, ...[...active.values()].map(s => s.due - Date.now())) : 5_000;
        await new Promise(resolve => setTimeout(resolve, Math.min(Math.max(1, wait), deadline - performance.now())));
      }
    }
    await Promise.all(running.values());
    if (stopped) throw new Error('Fleet stopped after losing its coordinator fence or journal');
    store.log('fleet.end', { elapsedMs: Math.round(performance.now() - started), active: active.size });
    return fleetReport(store);
  } finally {
    stopped = true;
    await Promise.allSettled(running.values());
    clearInterval(heartbeat);
    lease.release();
  }
}
