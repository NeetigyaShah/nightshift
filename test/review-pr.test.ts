import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readiness } from '../scripts/review-pr.ts';

test('a conflict-free PR alone is not approval to merge', () => {
  const head = 'b'.repeat(40);
  const pr = { state: 'OPEN', headRefOid: head, baseRefOid: 'a'.repeat(40), baseRefName: 'main', isDraft: false,
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ isResolved: true }] },
    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'SUCCESS', contexts: { totalCount: 1 } } } }] } };
  assert.equal(readiness(pr, head).ready, true);
  for (const change of [{ headRefOid: 'c'.repeat(40) }, { reviewDecision: null }, { mergeable: 'CONFLICTING' },
    { reviewThreads: { ...pr.reviewThreads, nodes: [{ isResolved: false }] } }, { commits: { nodes: [] } },
    { commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'PENDING', contexts: { totalCount: 2 } } } }] } }]) {
    assert.equal(readiness({ ...pr, ...change }, head).ready, false);
  }
});
