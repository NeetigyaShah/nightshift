import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fixedAskArgs, limits, protocol } from '../src/issue-triage-tirion.ts';
import { createWorkerProtocol, type Runner } from '../src/triage-worker-protocol.ts';
import { createIssueSupervisor } from '../src/issue-triage-supervisor.ts';

const token = 'fixture-token-for-worker';
const auth = `Bearer ${token}`;
const providerRoute = 'test-route';
const receipt = { code: 0, stdout: JSON.stringify({ outcome: { status: 'completed' }, exit_classification: 'success',
  session_id: 'sess_fixture', structured_output: { classification: { value: 'undetermined', citations: [] }, labels: [], answers: [] } }) };
const fixture = (run: Runner = async () => receipt) => {
  let time = Date.parse('2026-01-01T00:00:00Z');
  let calls = 0;
  const worker = createWorkerProtocol({ route: providerRoute, token, now: () => time, runner: (...args) => {
    calls++;
    return run(...args);
  } });
  const preflight = () => worker.handle('/v1/preflight', auth, { protocol, nonce: randomUUID(), providerRoute });
  const reserve = (nonce: string) => worker.handle('/v1/leases', auth, { protocol, nonce, providerRoute, limits, role: 'detective' });
  const lease = async () => {
    const nonce = randomUUID();
    const reply = await reserve(nonce);
    assert.equal(reply.status, 200);
    assert.ok('leaseId' in reply.body);
    const path = `/v1/leases/${reply.body.leaseId}`;
    return { nonce, run: (changes: object = {}) => worker.handle(`${path}/run`, auth, {
      nonce, args: fixedAskArgs(), stdin: 'ISSUE', ...changes,
    }), release: () => worker.handle(`${path}/release`, auth, { nonce }) };
  };
  return { worker, preflight, reserve, lease, advance: (ms: number) => { time += ms; worker.sweep(); }, calls: () => calls };
};

test('long-running supervisor renews readiness once across concurrent callers', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const f = fixture();
  const client = createIssueSupervisor({ origin: 'https://worker.example', route: providerRoute }, token, async (url, init) => {
    const result = await f.worker.handle(new URL(String(url)).pathname, new Headers(init?.headers).get('authorization') ?? undefined,
      JSON.parse(String(init?.body)));
    return Response.json(result.body, { status: result.status });
  });
  await client.preflight();
  t.mock.timers.tick(301_000);
  f.advance(301_000);
  assert.equal((await f.reserve(randomUUID())).status, 503);
  await Promise.all([client.preflight(), client.preflight()]);
  assert.equal(f.calls(), 2);
  assert.equal((await f.reserve(randomUUID())).status, 200);
});
test('worker rejects bad authentication and cannot lease without a successful structured preflight', async () => {
  const f = fixture(async () => ({ ...receipt, stdout: '{"structured_output":{"unexpected":true}}' }));
  assert.equal((await f.worker.handle('/v1/preflight', 'Bearer incorrect', {})).status, 401);
  assert.equal(f.calls(), 0);
  assert.equal((await f.reserve(randomUUID())).status, 503);
  assert.equal((await f.preflight()).status, 503);
  assert.equal((await f.reserve(randomUUID())).status, 503);
});

test('worker binds nonce and exact argv, then rejects reuse and permits retrying release', async () => {
  const f = fixture();
  assert.equal((await f.preflight()).status, 200);
  const lease = await f.lease();
  assert.equal((await lease.run({ nonce: randomUUID() })).status, 409);
  assert.equal((await lease.run({ args: [...fixedAskArgs(), '--resume', 'sess_other'] })).status, 400);
  assert.equal((await lease.run({ args: ['--mode', 'build'] })).status, 400);
  assert.equal((await lease.run({ stdin: 'x'.repeat(limits.stdoutBytes + 1) })).status, 400);
  assert.equal(f.calls(), 1);
  assert.equal((await f.reserve(lease.nonce)).status, 409);
  assert.deepEqual((await lease.run()).body, { nonce: lease.nonce, providerRoute, treeStopped: true, ...receipt });
  assert.equal((await lease.run()).status, 409);
  assert.deepEqual((await lease.release()).body, { released: true, treeStopped: true });
  assert.deepEqual((await lease.release()).body, { released: true, treeStopped: true });
});

test('expiry bounds capacity and release waits for cancellation cleanup', async () => {
  let cleaned = false;
  let finishCleanup!: () => void;
  const cleanup = new Promise<void>(resolve => { finishCleanup = resolve; });
  const f = fixture(async (stdin, _deadline, signal) => {
    if (stdin !== 'ISSUE') return receipt;
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    await cleanup;
    cleaned = true;
    return receipt;
  });
  await f.preflight();
  const running = await f.lease();
  const abandoned = await f.lease();
  await f.lease(); await f.lease();
  assert.equal((await f.reserve(randomUUID())).status, 503);
  const result = running.run();
  f.advance(90_001);
  assert.equal((await abandoned.run()).status, 409);
  let released = false;
  const release = running.release().then(reply => { assert.equal(cleaned, true); released = true; return reply; });
  assert.equal(released, false);
  finishCleanup();
  assert.deepEqual((await release).body, { released: true, treeStopped: true });
  assert.deepEqual((await result).body, { nonce: running.nonce, providerRoute, treeStopped: true, code: 1, stdout: '' });
  assert.equal((await f.reserve(randomUUID())).status, 200);
});

test('terminal failure withholds stdout; unverified teardown blocks release and further work', async () => {
  const f = fixture(async stdin => stdin === 'ISSUE' ? { code: 4, stdout: 'private failure' } : receipt);
  await f.preflight();
  const failed = await f.lease();
  assert.deepEqual((await failed.run()).body, { nonce: failed.nonce, providerRoute, treeStopped: true, code: 1, stdout: '' });
  assert.equal((await failed.release()).status, 200);
  const broken = fixture(async stdin => { if (stdin === 'ISSUE') throw new Error('cleanup uncertain'); return receipt; });
  await broken.preflight();
  const lease = await broken.lease();
  assert.equal((await lease.run()).status, 503);
  assert.equal((await lease.release()).status, 503);
  assert.equal((await broken.preflight()).status, 503);
});
