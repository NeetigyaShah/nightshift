import { pathToFileURL } from 'node:url';
import { requestJson } from '../src/issue-triage-http.ts';

// One read-only pass per revision. No checkout, execution of PR contents, approvals or merges.
type Check = { conclusion?: string | null; checkSuite?: { app: { slug: string } | null } };
type PullRequest = {
  headRefOid: string; baseRefOid: string; state: string; baseRefName: string; isDraft: boolean;
  mergeable: string; mergeStateStatus: string; reviewDecision: string | null;
  reviewThreads: { pageInfo: { hasNextPage: boolean }; nodes: { isResolved: boolean }[] };
  commits: { nodes: { commit: { oid: string; statusCheckRollup: { state: string; contexts: { nodes: Check[] } } | null } }[] };
};
export function readiness(pr: PullRequest, expected: string) {
  const reasons = [];
  if (!/^[0-9a-f]{40}$/.test(expected) || pr.headRefOid !== expected) reasons.push('head changed');
  if (pr.state !== 'OPEN' || pr.baseRefName !== 'main' || pr.isDraft !== false) reasons.push('not an open main PR');
  if (pr.mergeable !== 'MERGEABLE' || pr.mergeStateStatus !== 'CLEAN') reasons.push('merge gate not clean');
  if (pr.reviewDecision !== 'APPROVED') reasons.push('approval not confirmed');
  if (pr.reviewThreads.pageInfo.hasNextPage || pr.reviewThreads.nodes.some(t => !t.isResolved)) reasons.push('review threads outstanding');
  const commit = pr.commits.nodes[0]?.commit;
  const checks = commit?.statusCheckRollup;
  if (commit?.oid !== expected || checks?.state !== 'SUCCESS') reasons.push('checks missing or not green');
  // Sonar reports minutes after faster checks, so an overall SUCCESS can predate its gate.
  if (!checks?.contexts.nodes.some(c => c.checkSuite?.app?.slug === 'sonarqubecloud' && c.conclusion === 'SUCCESS')) reasons.push('Sonar gate not reported green');
  return { head: pr.headRefOid, base: pr.baseRefOid, mergeable: pr.mergeable, review: pr.reviewDecision,
    checks: checks?.state, ready: !reasons.length, reasons };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , number, expected] = process.argv;
  if (!/^[1-9]\d{0,8}$/.test(number) || !/^[a-f0-9]{40}$/.test(expected)) throw new Error('Usage: node scripts/review-pr.ts NUMBER EXPECTED_HEAD_SHA');
  const query = `query($number:Int!){repository(owner:"NeetigyaShah",name:"nightshift"){pullRequest(number:$number){
    headRefOid baseRefOid baseRefName state isDraft mergeable mergeStateStatus reviewDecision
    reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}}
    commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:100){nodes{... on CheckRun{conclusion checkSuite{app{slug}}}}}}}}}
  }}}`;
  if (!process.env.GH_TOKEN) throw new Error('GH_TOKEN with read access is required');
  const result = await requestJson(fetch, 'https://api.github.com', '/graphql', process.env.GH_TOKEN,
    { method: 'POST', input: { query, variables: { number: Number(number) } }, github: true, timeout: 30_000 }) as
    { data: { repository: { pullRequest: PullRequest } } };
  const report = readiness(result.data.repository.pullRequest, expected);
  console.log(JSON.stringify(report));
  if (!report.ready) process.exitCode = 1;
}
