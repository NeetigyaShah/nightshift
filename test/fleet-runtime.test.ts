import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fleetPorts } from '../src/fleet-runtime.ts';
import type { PilotPublicationReceipt } from '../src/pilot-outcome.ts';
import type { FleetCase, FleetConfig } from '../src/fleet-config.ts';

const base = 'a'.repeat(40), candidate = 'b'.repeat(40);
const entry: FleetCase = { key: 'case-4', issue: 4, paths: ['src/bin.js'], resources: ['sonar:bin'], cause: 'sha256:' + 'c'.repeat(64), base };
const config: FleetConfig = { version: 1, repo: 'fixture/array', branch: 'main', workers: 2, limit: 4, memoryMiB: 512, cases: [entry] };
const receipt: PilotPublicationReceipt = { approval: 'd'.repeat(64), publisher: 'e'.repeat(64), status: 'published', pullRequest: 45, candidate, base };
const common = { repos: [{ slug: config.repo, path: '/source', sonarProject: 'array' }], stateDir: '/private/fixture' };
const plans = { fleet: true as const, triage: common, sonar: common, publisher: { ...common, publish: true },
  pilot: { ...common, pilot: { repo: config.repo, issue: 4 } } };

function fixture(previous: PilotPublicationReceipt | null | undefined, revision = base, accepted?: number) {
  const trace: string[] = [];
  const job = { plans, assertConfig: async () => { trace.push('approval'); }, fingerprint: 'f'.repeat(64) };
  const manifest = { config, assertConfig: async () => {}, prepare: async () => job };
  const github = { base: async () => { trace.push('base'); return revision; }, inspect: async () => 'merged' as const,
    recover: async () => { trace.push('lookup'); return accepted; } };
  const ports = fleetPorts(manifest, github, () => {}, async (_plans, check) => {
    await check(); trace.push('serial'); throw new Error('interrupted');
  }, () => previous);
  const tick = () => ports.tick(entry, async () => { trace.push('fence'); }, digest => { assert.equal(digest, job.fingerprint); trace.push('bind'); });
  return { trace, tick, ports };
}

test('restart after publication but before fleet acknowledgement tracks the same PR even if base moved', async () => {
  const f = fixture(receipt, '1'.repeat(40));
  const result = await f.tick();
  assert.deepEqual(result, { status: 'published', pull: { number: 45, head: candidate } });
  assert.deepEqual(f.trace, ['fence', 'bind']);
  assert.equal(result.status === 'published' && await f.ports.inspect(entry, result.pull), 'merged');
});

test('a stale base stops a new repair but retains an ambiguous earlier publication', async () => {
  const moved = '1'.repeat(40);
  assert.deepEqual(await fixture(undefined, moved).tick(), { status: 'stale-base' });
  assert.deepEqual(await fixture(null).tick(), { status: 'held' });
  const pending: PilotPublicationReceipt = { ...receipt, status: 'pending', pullRequest: undefined };
  assert.deepEqual(await fixture(pending, moved).tick(), { status: 'held' });
  const recovered = fixture(pending, moved, 45);
  assert.deepEqual(await recovered.tick(), { status: 'published', pull: { number: 45, head: candidate } });
  assert.deepEqual(recovered.trace, ['fence', 'bind', 'lookup']);
  const live = fixture(undefined);
  await assert.rejects(live.tick(), /interrupted/);
  assert.deepEqual(live.trace.slice(-3), ['approval', 'fence', 'serial']);
});
