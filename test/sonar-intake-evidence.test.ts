import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceSonarInventory as advance, beginSonarInventory as begin, completedSonarInventory as completed,
  restoreSonarInventory as restore, selectSonarFinding, type IntakeState } from '../src/sonar-intake-evidence.ts';

const anchor = { repository: 'demo/repo', instance: 'sonar', project: 'demo', branch: 'work/repair-DOT',
  sha: 'a'.repeat(40), analysisId: 'analysis-1' };
const changed = { ...anchor, analysisId: 'analysis-2' };
const row = (key: string) => ({ key, rule: 'ts:S1', impact: 'LOW', component: 'demo:src/demo.ts',
  path: 'src/demo.ts', line: 1, context: 'b'.repeat(64), status: 'open', version: 'c'.repeat(64),
  ref: 'sha256:' + 'd'.repeat(64), message: 'do-not-retain-original-message' });
const page = (index: number, key = String(index), total = 2) => ({
  analysisId: anchor.analysisId, index, pageSize: 1, total, findings: total ? [row(key)] : [],
});
const receive = (state: IntakeState, p: unknown, before = anchor, after = anchor) =>
  advance(state, { kind: 'page', before, after, page: p }, 10);
const confirm = (state: IntakeState) => advance(state, { kind: 'confirm', current: anchor }, 10);
const first = () => receive(begin(anchor), page(1));

test('restart resumes at the next page; completed checkpoints require a fresh confirmation', () => {
  const resumed = restore(anchor, JSON.stringify(first()));
  assert.equal(resumed.nextPage, 2);
  const full = receive(resumed, page(2));
  assert.equal(full.status, 'confirming');
  assert.equal(completed(full), undefined);
  const done = confirm(full);
  assert.equal(completed(done)?.length, 2);
  assert.equal(JSON.stringify(completed(done)).includes('do-not-retain-original-message'), false);
  const restarted = restore(anchor, JSON.stringify(done));
  assert.equal(completed(restarted), undefined);
  assert.deepEqual(completed(confirm(restarted)), completed(done));
});
test('a real empty page is not a verified empty inventory until confirmed', () => {
  const empty = receive(begin(anchor), page(1, '', 0));
  assert.equal(completed(empty), undefined);
  assert.deepEqual(completed(confirm(empty))?.[0]?.findings, []);
});
test('exact replay is a no-op but conflicting replay, gap, shape and duplicate key hold', () => {
  const one = first();
  assert.equal(receive(one, page(1)), one);
  assert.equal(receive(one, page(1, 'other')).reason, 'conflicting-replay');
  assert.equal(receive(begin(anchor), page(2)).reason, 'page-gap');
  assert.equal(receive(one, page(2, '2', 3)).reason, 'inventory-shape-changed');
  assert.equal(receive(one, page(2, '1')).reason, 'duplicate-finding');
  assert.equal(confirm(one).reason, 'final-check-too-early');
});
test('identity drift before or after a page and after completion revokes the result', () => {
  assert.equal(receive(first(), page(2), changed).reason, 'snapshot-changed');
  assert.equal(receive(first(), page(2), anchor, changed).reason, 'snapshot-changed');
  const done = confirm(receive(first(), page(2)));
  const stale = advance(done, { kind: 'confirm', current: changed }, 11);
  assert.equal(stale.reason, 'snapshot-changed');
  assert.equal(completed(stale), undefined);
});
test('backoff survives restart, respects retry time, and stops rather than running forever', () => {
  const failure = { kind: 'provider-error', status: 429, retryAfterMs: 10_000 } as const;
  let state = restore(anchor, JSON.stringify(advance(first(), failure, 5)));
  assert.equal(state.retryAt, 10005);
  assert.equal(receive(state, page(2)), state);
  for (let i = 0; i < 5; i++) state = advance(state, { kind: 'provider-error', status: 503 }, state.retryAt ?? 0);
  assert.equal(state.reason, 'retry-exhausted');
  assert.equal(completed(state), undefined);
  assert.equal(advance(first(), { kind: 'provider-error', status: 403 }, 1).reason, 'provider-refused');
});
test('tampered or stale checkpoints cannot authorize completion', () => {
  const one = first();
  for (const raw of ['{', JSON.stringify({ ...one, status: 'complete' }),
    JSON.stringify({ ...one, nextPage: null }),
    JSON.stringify({ ...one, pages: [page(2)] }),
    JSON.stringify({ ...one, status: 'held' })]) {
    assert.equal(restore(anchor, raw).reason, 'invalid-checkpoint');
  }
  assert.equal(restore(changed, JSON.stringify(one)).reason, 'invalid-checkpoint');
  assert.equal(begin({ ...anchor, repository: 'bad' }).reason, 'invalid-scope');
});

test('eligibility uses explicit operator scope, ranks deterministically and never infers a safe rule', () => {
  const policy = { rules: ['ts:S1', 'ts:S2'], impacts: ['LOW'], paths: ['src/demo.ts'] };
  const findings = [row('z'), { ...row('a'), rule: 'ts:S2' }, row('b'),
    { ...row('no-rule'), rule: 'ts:S9' }, { ...row('no-live'), status: 'accepted' },
    { ...row('no-path'), path: 'src/other.ts' }, { ...row('no-context'), context: null },
    { ...row('no-impact'), impact: 'CRITICAL' }];
  const full = receive(begin(anchor), { analysisId: anchor.analysisId, index: 1, pageSize: 10,
    total: findings.length, findings });
  assert.deepEqual(selectSonarFinding(full, anchor, policy), { status: 'held', reason: 'inventory-unproven' });
  const done = confirm(full);
  assert.deepEqual(selectSonarFinding(done, changed, policy), { status: 'held', reason: 'snapshot-changed' });
  assert.deepEqual(selectSonarFinding(done, anchor, { ...policy, rules: [] }), { status: 'held', reason: 'invalid-selection-policy' });
  const result = selectSonarFinding(done, anchor, policy);
  assert.equal(result.status, 'ready');
  if (result.status === 'ready') {
    assert.equal(result.selected?.key, 'b');
    assert.deepEqual(result.excluded.map(e => e.reason), ['rule-not-approved', 'not-open', 'path-not-approved', 'missing-source-context', 'impact-not-approved']);
  }
});

test('a contradictory replay after completion revokes eligibility, but an identical replay does not', () => {
  const done = confirm(receive(first(), page(2)));
  assert.equal(receive(done, page(1)), done);
  const corrected = { ...page(1), findings: [{ ...row('1'), status: 'resolved' }] };
  const disputed = receive(done, corrected);
  assert.equal(disputed.reason, 'conflicting-replay');
  assert.equal(completed(disputed), undefined);
  assert.deepEqual(selectSonarFinding(disputed, anchor, {
    rules: ['ts:S1'], impacts: ['LOW'], paths: ['src/demo.ts'],
  }), { status: 'held', reason: 'inventory-unproven' });
  assert.equal(receive(done, page(1), anchor, changed).reason, 'snapshot-changed');
  assert.equal(receive(done, {}).reason, 'invalid-page');
});

test('backoff defers new pages but does not hide a contradiction in a saved page', () => {
  const waiting = advance(first(), { kind: 'provider-error', status: 503 }, 5);
  assert.equal(receive(waiting, page(1)), waiting);
  assert.equal(receive(waiting, page(2)), waiting);
  const contradicted = receive(waiting, { ...page(1), findings: [{ ...row('1'), status: 'resolved' }] });
  assert.equal(contradicted.reason, 'conflicting-replay');
  assert.equal(completed(advance(contradicted, { kind: 'confirm', current: anchor }, 1006)), undefined);
});

test('a large accepted inventory can still restore from its own bounded checkpoint', () => {
  let state = begin(anchor);
  for (let index = 1; index <= 20; index++) {
    const findings = Array.from({ length: 500 }, (_, i) => {
      const key = String(index * 500 + i).padEnd(160, 'x');
      return { ...row(key), rule: 'r'.repeat(160), impact: 'i'.repeat(160),
        component: 'c'.repeat(320), path: 'p'.repeat(239) + '.',
        line: Number.MAX_SAFE_INTEGER };
    });
    state = receive(state, { analysisId: anchor.analysisId, index, pageSize: 500, total: 10_000, findings });
  }
  assert.equal(state.status, 'confirming');
  const checkpoint = JSON.stringify(state);
  assert.ok(checkpoint.length > 12_000_000);
  const recovered = restore(anchor, checkpoint);
  assert.equal(recovered.status, 'confirming');
  assert.equal(completed(confirm(recovered))?.reduce((sum, p) => sum + p.findings.length, 0), 10_000);
});
