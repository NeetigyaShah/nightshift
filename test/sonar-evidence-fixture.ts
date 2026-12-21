import type { Finding, EvidencePacket, Scan, TrustedScope } from '../src/sonar-remediation-evidence.ts';

export const sha = (c: string) => c.repeat(40);
export const digest = (c: string) => c.repeat(64);
export const ref = (c: string) => `sha256:${digest(c)}`;
export const base = sha('a'), head = sha('b');
export const path = 'src/count.ts', other = 'src/unrelated.ts';
export const rule = 'typescript:S1234';
export function finding(changes: Partial<Finding> = {}): Finding {
  return { key: 'finding-1', rule, impact: 'medium', component: 'project:src/count.ts', path, line: 4,
    context: digest('a'), status: 'open', version: digest('c'), ref: ref('1'), ...changes };
}
export function fixture() {
  const scope: TrustedScope = {
    repository: 'owner/project', instance: 'sonar-approved', project: 'project', rule, findingKey: 'finding-1', contextScheme: 'normalized-span-v1',
    baseline: { branch: 'main', sha: base }, candidate: { branch: 'bot/case-1', sha: head },
    policy: { gate: digest('1'), profile: digest('2'), rules: digest('3'), coverage: digest('4') },
    files: [{ before: path, after: path }],
  };
  const makeScan = (side: 'baseline' | 'candidate'): Scan => {
    const isBase = side === 'baseline';
    const identity = { repository: scope.repository, instance: scope.instance, project: scope.project, ...scope[side] };
    const id = isBase ? 'analysis-base' : 'analysis-head';
    const taskId = isBase ? 'task-base' : 'task-head';
    return { ...identity, id, taskId, ref: ref(isBase ? '2' : '3'), policy: { ...scope.policy },
      ruleActive: true, snapshot: 'full-branch', findingsScope: 'all-statuses', contextScheme: scope.contextScheme, covered: [path, other], pages: [{
        analysisId: id, index: 1, pageSize: 2, total: isBase ? 1 : 0, findings: isBase ? [finding()] : [],
      }] };
  };
  const before = makeScan('baseline'), after = makeScan('candidate');
  const evidence: EvidencePacket = {
    before, after,
    task: { repository: scope.repository, instance: scope.instance, project: scope.project,
      ...scope.candidate, id: after.taskId, analysisId: after.id, status: 'completed' },
    gate: { repository: scope.repository, instance: scope.instance, project: scope.project,
      ...scope.candidate, analysisId: after.id, policy: scope.policy.gate, status: 'passed' },
    current: { repository: scope.repository, instance: scope.instance, project: scope.project, ...scope.baseline,
      analysisId: before.id, finding: finding(), ref: ref('4') },
    reviewedDiff: { repository: scope.repository, base, candidate: head, ref: ref('5'),
      changes: [{ before: path, after: path }], suppression: 'absent', scopeChanges: 'absent',
      policyChanges: 'absent', findingStatusChanges: 'absent', weakenedTests: 'absent' },
  };
  return { scope, evidence, before, after };
}
