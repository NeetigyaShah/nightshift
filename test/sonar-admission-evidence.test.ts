import assert from 'node:assert/strict';
import test from 'node:test';
import { assessSonarIssueLink as assess, type AdmissionSnapshot, type CauseReview } from '../src/sonar-admission-evidence.ts';

const pinned: AdmissionSnapshot = { repository: 'demo/repo', base: 'a'.repeat(40), canonicalCase: 'case:1', generation: 1,
  issue: { id: 'issue:9', version: 'b'.repeat(64), open: true, order: 2 },
  finding: { id: 'finding:1', analysis: 'analysis-1', version: 'c'.repeat(64), state: 'open', order: 3 } };
const proof: CauseReview = { verdict: 'same-cause', snapshot: pinned,
  issueSourceRef: 'sha256:' + 'd'.repeat(64), findingSourceRef: 'sha256:' + 'e'.repeat(64), causeRef: 'sha256:' + 'f'.repeat(64) };
test('only same-cause evidence bound to the current exact snapshot is eligible to link', () => {
  const result = assess(pinned, pinned, { ...proof, markdown: 'do-not-retain' }, 'unclaimed');
  assert.deepEqual(result, { status: 'link-eligible', receipt: { expected: pinned,
    refs: [proof.issueSourceRef, proof.findingSourceRef, proof.causeRef] } });
  assert.equal(JSON.stringify(result).includes('do-not-retain'), false);
  assert.deepEqual(assess(pinned, pinned, proof, 'same-case'), result);
  assert.deepEqual(assess(pinned, pinned, proof, 'contested'), { status: 'hold', reason: 'case-contested' });
});
test('changed-away-and-back content, earlier observations and a changed analysis do not reuse a review', () => {
  for (const current of [{ ...pinned, issue: { ...pinned.issue, order: 4 } },
    { ...pinned, finding: { ...pinned.finding, analysis: 'analysis-2' } },
    { ...pinned, base: 'f'.repeat(40) }]) {
    assert.deepEqual(assess(pinned, current, proof, 'unclaimed'), { status: 'hold', reason: 'snapshot-changed' });
  }
  assert.deepEqual(assess(pinned, { ...pinned, finding: { ...pinned.finding, order: 2 } }, proof, 'unclaimed'),
    { status: 'hold', reason: 'stale-observation' });
  assert.deepEqual(assess(pinned, pinned, { ...proof, snapshot: { ...pinned, generation: 2 } }, 'unclaimed'),
    { status: 'hold', reason: 'snapshot-changed' });
});
test('unavailability defers; weak, unrelated and externally resolved signals do not link', () => {
  assert.deepEqual(assess(pinned, pinned, { ...proof, verdict: 'unavailable' }, 'unclaimed'),
    { status: 'retry', reason: 'evidence-unavailable' });
  assert.deepEqual(assess(pinned, pinned, { ...proof, verdict: 'different-cause' }, 'unclaimed'),
    { status: 'skip', reason: 'different-cause' });
  assert.deepEqual(assess(pinned, pinned, { ...proof, findingSourceRef: proof.issueSourceRef }, 'unclaimed'),
    { status: 'hold', reason: 'weak-evidence' });
  assert.deepEqual(assess(pinned, { ...pinned, finding: { ...pinned.finding, state: 'ineligible', order: 4 } }, proof, 'unclaimed'),
    { status: 'skip', reason: 'ineligible' });
});
