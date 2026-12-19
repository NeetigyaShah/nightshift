import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { type Finding, type EvidencePacket, type Scan, type TrustedScope } from '../src/sonar-remediation-evidence.ts';

const sha = (c: string) => c.repeat(40);
const digest = (c: string) => c.repeat(64);
const ref = (c: string) => `sha256:${digest(c)}`;
const base = sha('a'), head = sha('b');
const path = 'src/count.ts', other = 'src/unrelated.ts';
const rule = 'typescript:S1234';
function finding(changes: Partial<Finding> = {}): Finding {
  return { key: 'finding-1', rule, impact: 'medium', component: 'project:src/count.ts', path, line: 4,
    context: digest('a'), status: 'open', version: digest('c'), ref: ref('1'), ...changes };
}
function fixture() {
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

function packet() {
  const { scope, evidence, before } = fixture();
  const selected = before.pages[0]!.findings[0]!;
  const pinned = { repository: scope.repository, canonicalCase: 'case-1', generation: 1, base,
    issue: { id: 'issue-17', version: digest('5'), order: 1, open: true },
    finding: { id: selected.key, version: selected.version, order: 1, state: 'open', analysis: before.id },
  };
  const common = { repository: pinned.repository, canonicalCase: pinned.canonicalCase, generation: 1, base,
    issueId: pinned.issue.id, issueVersion: pinned.issue.version, issueOrder: 1 };
  const anchor = { repository: before.repository, instance: before.instance, project: before.project,
    branch: before.branch, sha: before.sha, analysisId: before.id };
  return { version: 'nightcrew-evidence-handoff-v1', pinned, observed: structuredClone(pinned),
    triage: { ...common, classification: 'bug', evidenceRef: ref('6') },
    history: { ...common, disposition: 'confirmed-canonical', evidenceRef: ref('7') },
    approval: { ...common, scope: 'ordinary-functional', candidate: head, evidenceRef: ref('8') },
    repair: { ...common, candidate: head, outcome: 'local-inspection-recorded', approvalRef: ref('8'), inspectionRef: ref('9') },
    sonar: { scope, evidence, currentAnchor: anchor, eligibility: { rules: [rule], impacts: ['medium'], paths: [path] },
      events: [{ kind: 'page', before: anchor, after: anchor, page: before.pages[0] }, { kind: 'confirm', current: anchor }],
      causeReview: { verdict: 'same-cause', snapshot: pinned, issueSourceRef: ref('6'), findingSourceRef: selected.ref, causeRef: ref('f') },
    },
  };
}

function invoke(value: unknown) {
  return spawnSync(process.execPath, ['src/evidence-handoff.ts'], { encoding: 'utf8', input: JSON.stringify(value) });
}
function review(value: unknown) {
  const result = invoke(value);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('Omega reviews operator-reviewed ordinary-maintenance records in sequence without claiming live proof', () => {
  const input = packet();
  const result = review(input);
  assert.deepEqual(result, {
    version: 'nightcrew-evidence-review-v1', source: 'operator-supplied-unverified', authority: 'none', outcome: 'records-consistent',
    stages: [
      { stage: 'triage', result: 'matching-bug-receipt' },
      { stage: 'history', result: 'matching-history-receipt' },
      { stage: 'sonar-intake', result: 'matching-finding-receipt' },
      { stage: 'repair-receipt', result: 'matching-inspection-receipt' },
      { stage: 'sonar-compare', result: 'finding-disappeared' },
    ],
  });
  assert.equal('publish' in result, false);
});

test('Omega branches to the report without executing later stages after recency or approval drift', () => {
  const input = packet();
  assert.deepEqual(review({ ...input, triage: { ...input.triage, issueOrder: 2 } }).stages,
    [{ stage: 'triage', result: 'missing-or-stale-triage' }]);
  assert.equal(review({ ...input, history: { ...input.history, canonicalCase: 'other-case' } }).stages.length, 2);
  for (const stale of [
    { ...input, approval: { ...input.approval, scope: 'security' } },
    { ...input, repair: { ...input.repair, candidate: sha('e') } },
  ]) {
    const report = review(stale);
    assert.equal(report.outcome, 'held');
    assert.deepEqual(report.stages.at(-1), { stage: 'repair-receipt', result: 'missing-or-stale-repair' });
  }
});

test('Changed analysis or failed scanner gate cannot yield records-consistent', () => {
  const input = packet();
  input.observed.issue.order++;
  const held = review(input);
  assert.deepEqual(held.stages.at(-1), { stage: 'sonar-intake', result: 'observation-not-matched' });
  const badGate = packet();
  badGate.sonar.evidence.gate.status = 'failed';
  const failure = review(badGate);
  assert.equal(failure.outcome, 'held');
  assert.deepEqual(failure.stages.at(-1), { stage: 'sonar-compare', result: 'original-gate-failed' });
});

test('The review command never echoes supplied fields and rejects filenames as arguments', () => {
  const input = { ...packet(), ignored: 'private-marker-should-not-print' };
  const result = invoke(input);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes(input.ignored), false);
  const failure = spawnSync(process.execPath, ['src/evidence-handoff.ts', '/unrequested/path'], { input: '', encoding: 'utf8' });
  assert.notEqual(failure.status, 0);
  assert.match(failure.stderr, /Usage: node src\/evidence-handoff/);
});
