import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pilotDisposition, pilotEvidenceRef, pilotEvidenceText, pilotVerificationEvidence } from '../src/pilot.ts';
import { regressionTestScope } from '../src/repair.ts';
import type { Assessment } from '../src/types.ts';

const assessment = (extra: Partial<Assessment>): Assessment => ({ disposition: 'repair', reason: 'r', rootCause: 'c', evidence: ['e'], ...extra }) as Assessment;

test('every HTTP(S) userinfo form is removed, including token-only and password-containing @ signs', () => {
  for (const url of ['https://opaque-example@host.test/path', 'https://user:p@ss@host.test/x', 'http://ghp_abc123@host.test', 'https://a:b@host.test?next=https://c@d.test']) {
    const clean = pilotEvidenceText(`failed at ${url} twice`);
    assert.doesNotMatch(clean, /opaque-example|p@ss|ghp_abc123|user:p|a:b@/);
    assert.match(clean, /host\.test/);
  }
  assert.equal(pilotEvidenceText('see https://host.test/a@b for notes'), 'see https://host.test/a@b for notes');
});

test('a long evidence list keeps the opening rationale and the final rejection, redacted', () => {
  const values = Array.from({ length: 40 }, (_, i) => i === 39 ? 'REJECTED token=secret-value' : `line ${i}`);
  const kept = pilotVerificationEvidence(values);
  assert.equal(kept.length, 24);
  assert.equal(kept[0], 'line 0');
  assert.equal(kept.at(-1), 'REJECTED token=[redacted]');
});

test('duplicate and already-fixed dispositions keep distinct validated references', () => {
  const sha = 'a'.repeat(40);
  assert.deepEqual(pilotDisposition(assessment({ disposition: 'duplicate', canonicalIssue: 7 })), { disposition: 'duplicate', canonicalIssue: 7, fixRef: undefined });
  assert.deepEqual(pilotDisposition(assessment({ disposition: 'already-fixed', fixRef: sha })), { disposition: 'already-fixed', canonicalIssue: undefined, fixRef: sha });
  assert.throws(() => pilotDisposition(assessment({ disposition: 'already-fixed', canonicalIssue: 7 })));
  assert.throws(() => pilotDisposition(assessment({ disposition: 'duplicate', fixRef: sha })));
  assert.throws(() => pilotDisposition(assessment({ disposition: 'duplicate', canonicalIssue: -1 })));
});

test('Vortex evidence references are exact sha256 digests', () => {
  assert.equal(pilotEvidenceRef('sha256:' + 'a'.repeat(64)), true);
  for (const bad of ['', 'sha256:' + 'a'.repeat(63), 'sha256:' + 'A'.repeat(64), 'sha256:' + 'a'.repeat(64) + '\n', 7, undefined]) assert.equal(pilotEvidenceRef(bad), false);
});

test('regression test paths must be a proper subset of the repair scope when a worker is configured', () => {
  const scope = ['src/a.ts', 'test/a.test.ts'];
  assert.deepEqual(regressionTestScope(['test/a.test.ts'], scope, true), ['test/a.test.ts']);
  assert.deepEqual(regressionTestScope(undefined, scope, false), []);
  for (const bad of [undefined, [], scope, ['test/other.test.ts'], ['test/a.test.ts', 'test/a.test.ts'], ['../x']]) {
    assert.throws(() => regressionTestScope(bad, scope, true));
  }
});
