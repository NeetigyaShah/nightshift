import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readiness } from '../scripts/review-pr.ts';

test('a conflict-free PR alone is not approval to merge', () => {
  const head = 'b'.repeat(40);
  const run = (slug: string, conclusion = 'SUCCESS') => ({ conclusion, checkSuite: { app: { slug } } });
  const checked = (state: string, ...nodes: ReturnType<typeof run>[]) =>
    ({ commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state, contexts: { nodes } } } }] } });
  const pr = { state: 'OPEN', headRefOid: head, baseRefOid: 'a'.repeat(40), baseRefName: 'main', isDraft: false,
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ isResolved: true }] },
    ...checked('SUCCESS', run('gitguardian'), run('sonarqubecloud')) };
  assert.equal(readiness(pr, head).ready, true);
  for (const change of [{ headRefOid: 'c'.repeat(40) }, { reviewDecision: null }, { mergeable: 'CONFLICTING' },
    { reviewThreads: { ...pr.reviewThreads, nodes: [{ isResolved: false }] } }, { commits: { nodes: [] } },
    checked('PENDING', run('sonarqubecloud')), checked('SUCCESS', run('gitguardian')),
    checked('FAILURE', run('sonarqubecloud', 'FAILURE'))]) {
    assert.equal(readiness({ ...pr, ...change }, head).ready, false);
  }
});
