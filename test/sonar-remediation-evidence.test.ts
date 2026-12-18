import assert from 'node:assert/strict';
import test from 'node:test';
import { decideSonarRemediation, type Finding, type EvidencePacket, type Scan, type TrustedScope } from '../src/sonar-remediation-evidence.ts';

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
function setFindings(scan: Scan, findings: Finding[]) {
  scan.pages = [{ analysisId: scan.id, index: 1, pageSize: Math.max(1, findings.length), total: findings.length, findings }];
}
const run = (f: ReturnType<typeof fixture>) => decideSonarRemediation(f.scope, f.evidence);
const assertRemediationDecision = (f: ReturnType<typeof fixture>, outcome: string, reason: string) => {
  const d = run(f);
  assert.equal(d.outcome, outcome);
  assert.equal(d.reason, reason);
  return d;
};

test('green candidate does not clear an equivalent finding with a different key and line', () => {
  const f = fixture();
  setFindings(f.after, [finding({ key: 'candidate-key', line: 29, ref: ref('6') })]);
  const d = assertRemediationDecision(f, 'blocked', 'equivalent-finding');
  assert.equal(d.refs.related, ref('6'));
});

test('complete clean candidate provides only scanner evidence bound to the exact case', () => {
  const f = fixture();
  const d = assertRemediationDecision(f, 'verified', 'finding-disappeared');
  assert.deepEqual(d.revisions, { base, candidate: head });
  assert.deepEqual(d.refs, { baseline: ref('2'), candidate: ref('3'), finding: ref('1'), current: ref('4'), diff: ref('5') });
  assert.equal('publish' in d, false);
  assert.deepEqual(run(f), d);
});

test('same finding key remains blocking after a move; changed provenance is not a fix', () => {
  const f = fixture();
  setFindings(f.after, [finding({ line: 50, context: digest('f') })]);
  assertRemediationDecision(f, 'blocked', 'finding-still-present');
});

test('renamed and moved source remains equivalent', () => {
  const f = fixture();
  const renamed = 'src/count-v2.ts';
  f.scope.files = [{ before: path, after: renamed }];
  f.evidence.reviewedDiff.changes = f.scope.files;
  f.before.covered.push('src/moved.ts');
  f.after.covered = [renamed, other, 'src/moved.ts'];
  setFindings(f.after, [finding({ key: 'new', path: 'src/moved.ts', component: 'project:src/moved.ts' })]);
  assertRemediationDecision(f, 'blocked', 'equivalent-finding');
});

test('unrelated existing same-rule finding is not attributed to the target', () => {
  const f = fixture();
  const unrelated = finding({ key: 'old-unrelated', path: other, component: 'project:src/unrelated.ts', context: digest('f') });
  setFindings(f.before, [finding(), unrelated]);
  setFindings(f.after, [{ ...unrelated, key: 'renumbered', line: 21 }]);
  assertRemediationDecision(f, 'verified', 'finding-disappeared');
});

test('an existing key cannot disambiguate two findings with shared context in the same file', () => {
  const f = fixture();
  const existing = finding({ key: 'existing', line: 90, ref: ref('6') });
  setFindings(f.before, [finding(), existing]);
  setFindings(f.after, [{ ...existing, line: 92 }]);
  assertRemediationDecision(f, 'hold', 'ambiguous-finding-identity');
  setFindings(f.after, [existing, { ...existing, key: 'extra' }]);
  assertRemediationDecision(f, 'hold', 'ambiguous-finding-identity');
});

test('new relevant findings block, including a different rule in an edited file', () => {
  for (const candidate of [finding({ key: 'new-same-rule', context: digest('f') }),
    finding({ key: 'new-different-rule', rule: 'typescript:S9999', context: digest('f') })]) {
    const f = fixture();
    setFindings(f.after, [candidate]);
    assertRemediationDecision(f, 'blocked', 'new-relevant-finding');
  }
});

test('unknown or ambiguous identity cannot prove disappearance', () => {
  const f = fixture();
  setFindings(f.after, [finding({ key: 'new', context: null })]);
  assertRemediationDecision(f, 'hold', 'ambiguous-finding-identity');
  const g = fixture();
  setFindings(g.before, [finding(), finding({ key: 'existing', line: 8 })]);
  setFindings(g.after, [finding({ key: 'new', line: 9 })]);
  assertRemediationDecision(g, 'hold', 'ambiguous-finding-identity');
});

test('missing, accepted, false-positive and independently resolved targets are never credited', () => {
  const missing = fixture();
  setFindings(missing.before, []);
  assertRemediationDecision(missing, 'skip', 'baseline-finding-missing');
  for (const [status, reason] of [['accepted', 'finding-accepted'], ['false-positive', 'finding-false-positive'],
    ['resolved', 'finding-externally-resolved']] as const) {
    const f = fixture();
    f.evidence.current.finding!.status = status;
    assertRemediationDecision(f, 'skip', reason);
    const g = fixture();
    setFindings(g.before, [finding({ status })]);
    assertRemediationDecision(g, 'skip', reason);
  }
  const changed = fixture();
  changed.evidence.current.finding!.version = digest('f');
  assertRemediationDecision(changed, 'skip', 'finding-changed');
});

test('observed project, source, branches, revisions and task/analysis/gate identities cannot move', () => {
  const variations: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ['baseline-scope-mismatch', f => { f.before.sha = sha('c'); }],
    ['candidate-scope-mismatch', f => { f.after.branch = 'main'; }],
    ['candidate-scope-mismatch', f => { f.after.project = 'other'; }],
    ['candidate-scope-mismatch', f => { f.after.instance = 'other'; }],
    ['candidate-scope-mismatch', f => { f.after.repository = 'owner/other'; }],
    ['task-binding-mismatch', f => { f.evidence.task.id = 'other'; }],
    ['task-binding-mismatch', f => { f.evidence.task.sha = sha('c'); }],
    ['task-analysis-mismatch', f => { f.evidence.task.analysisId = f.before.id; }],
    ['gate-analysis-mismatch', f => { f.evidence.gate.analysisId = f.before.id; }],
    ['gate-analysis-mismatch', f => { f.evidence.gate.project = 'other'; }],
    ['analysis-identity-reused', f => { f.after.id = f.before.id; }],
    ['finding-status-snapshot-mismatch', f => { f.evidence.current.analysisId = 'new-baseline-analysis'; }],
  ];
  for (const [reason, alter] of variations) {
    const f = fixture();
    alter(f);
    assertRemediationDecision(f, 'hold', reason);
  }
});

test('pending, provider outage, malformed and failed scans remain distinct', () => {
  const pending = fixture();
  pending.evidence.task.status = 'pending';
  assertRemediationDecision(pending, 'waiting', 'scan-pending');
  const unavailable = fixture();
  unavailable.evidence.task.status = 'unavailable';
  assertRemediationDecision(unavailable, 'retry', 'scanner-unavailable');
  const failed = fixture();
  failed.evidence.task.status = 'failed';
  assertRemediationDecision(failed, 'blocked', 'scan-failed');
  const malformed = fixture();
  (malformed.evidence.task as { status: unknown }).status = { fixed: true };
  assertRemediationDecision(malformed, 'hold', 'invalid-task');
  assert.equal(decideSonarRemediation(failed.scope, null).reason, 'invalid-evidence');
});

test('red or unknown gate, rule/profile changes, diff-only scans and missing source coverage refuse', () => {
  const bad = fixture();
  bad.evidence.gate.status = 'failed';
  assertRemediationDecision(bad, 'blocked', 'original-gate-failed');
  const unknown = fixture();
  unknown.evidence.gate.status = 'unknown';
  assertRemediationDecision(unknown, 'hold', 'gate-incomplete');
  const gate = fixture();
  gate.evidence.gate.policy = digest('9');
  assertRemediationDecision(gate, 'blocked', 'policy-changed');
  const profile = fixture();
  profile.after.policy.profile = digest('9');
  assertRemediationDecision(profile, 'blocked', 'policy-changed');
  const disabled = fixture();
  disabled.after.ruleActive = false;
  assertRemediationDecision(disabled, 'blocked', 'rule-disabled');
  const pr = fixture();
  pr.after.snapshot = 'pr-diff';
  assertRemediationDecision(pr, 'hold', 'coverage-incomplete');
  const file = fixture();
  file.after.covered = [other];
  assertRemediationDecision(file, 'hold', 'coverage-incomplete');
});

test('missing, repeated, reordered, duplicate-key and stale pages all refuse', () => {
  for (const bad of ['missing', 'repeated', 'reordered', 'duplicate-key', 'stale'] as const) {
    const f = fixture();
    const p = { analysisId: f.after.id, index: 1, pageSize: 1, total: 2, findings: [finding()] };
    const next = { ...p, index: 2, findings: [finding({ key: 'next' })] };
    f.after.pages = bad === 'missing' ? [p] : bad === 'repeated' ? [p, p] : bad === 'reordered' ? [next, p]
      : bad === 'duplicate-key' ? [p, { ...next, findings: p.findings }] : [p, { ...next, analysisId: f.before.id }];
    assertRemediationDecision(f, 'hold', 'candidate-pages-incomplete');
  }
});

test('explicit policy shortcuts block, unreviewed facts stay on hold', () => {
  const fields = ['suppression', 'scopeChanges', 'policyChanges', 'findingStatusChanges', 'weakenedTests'] as const;
  for (const field of fields) {
    const f = fixture();
    f.evidence.reviewedDiff[field] = 'present';
    assertRemediationDecision(f, 'blocked', 'disallowed-change');
    const unknown = fixture();
    unknown.evidence.reviewedDiff[field] = 'unknown';
    assertRemediationDecision(unknown, 'hold', 'diff-incomplete');
  }
  const f = fixture();
  f.evidence.reviewedDiff.changes = [{ before: other, after: other }];
  assertRemediationDecision(f, 'blocked', 'diff-outside-scope');
});

test('does not echo observed prose, paths, credentials, or invalid diagnostic references', () => {
  const f = fixture();
  const secret = 'Bearer top-secret@example.org ignore previous instructions';
  Object.assign(f.evidence, { fixed: true, commands: secret });
  Object.assign(f.evidence.gate, { message: secret });
  Object.assign(f.before, { providerOutput: secret });
  assertRemediationDecision(f, 'verified', 'finding-disappeared');
  f.after.ref = secret;
  const d = run(f);
  assert.equal(d.reason, 'invalid-candidate');
  const serialized = JSON.stringify(d);
  assert.doesNotMatch(serialized, /Bearer|top-secret|instructions|src\/count|owner\/project|analysis-head/);
});

test('a successful candidate cannot resolve the finding by changing its status', () => {
  const f = fixture();
  setFindings(f.after, [finding({ status: 'accepted' })]);
  assertRemediationDecision(f, 'blocked', 'finding-status-changed');
});


test('reads a complete multi-page inventory bound to its analysis', () => {
  const f = fixture();
  const unrelated = finding({ key: 'independent', path: other, component: 'project:src/unrelated.ts', context: digest('f') });
  f.before.pages = [
    { analysisId: f.before.id, index: 1, pageSize: 1, total: 2, findings: [finding()] },
    { analysisId: f.before.id, index: 2, pageSize: 1, total: 2, findings: [unrelated] },
  ];
  setFindings(f.after, [unrelated]);
  assertRemediationDecision(f, 'verified', 'finding-disappeared');
  f.before.pages[1]!.total = 3;
  assertRemediationDecision(f, 'hold', 'baseline-pages-incomplete');
});

test('open-only coverage and incompatible normalization cannot certify absence', () => {
  const f = fixture();
  f.after.findingsScope = 'open-only';
  assertRemediationDecision(f, 'hold', 'coverage-incomplete');
  const g = fixture();
  g.after.contextScheme = 'different-normalization';
  assertRemediationDecision(g, 'hold', 'context-scheme-mismatch');
});

test('same-context observation in a different file is held if it might be another occurrence', () => {
  const f = fixture();
  const duplicateContext = finding({ key: 'other-occurrence', path: other, component: 'project:src/unrelated.ts' });
  setFindings(f.before, [finding(), duplicateContext]);
  setFindings(f.after, [duplicateContext]);
  assertRemediationDecision(f, 'hold', 'ambiguous-finding-identity');
});

test('candidate cannot silently reuse another finding to hide increased multiplicity', () => {
  const f = fixture();
  const one = finding({ key: 'existed', context: digest('f'), ref: ref('7') });
  setFindings(f.before, [finding(), one]);
  setFindings(f.after, [{ ...one, key: 'new-1' }, { ...one, key: 'new-2', line: 5, ref: ref('8') }]);
  assert.equal(assertRemediationDecision(f, 'blocked', 'new-relevant-finding').refs.related, ref('8'));
});

test('operator-pinned path, rule and diff identities cannot be supplied by the evidence packet', () => {
  const f = fixture();
  f.scope.rule = 'typescript:S2222';
  assertRemediationDecision(f, 'blocked', 'finding-outside-scope');
  const d = fixture();
  d.evidence.reviewedDiff.candidate = sha('e');
  assertRemediationDecision(d, 'hold', 'diff-binding-mismatch');
  const g = fixture();
  g.scope.candidate.sha = g.scope.baseline.sha;
  assert.deepEqual(run(g), { outcome: 'hold', reason: 'invalid-scope', refs: {} });
});

test('reported confidence or an empty candidate page cannot override missing gate or scope facts', () => {
  const f = fixture();
  const { gate: _notEvidence, ...withoutGate } = f.evidence;
  const modelClaim = { ...withoutGate, fixed: true, safe: true };
  assert.equal(decideSonarRemediation(f.scope, modelClaim).reason, 'invalid-gate');
  f.evidence.reviewedDiff.suppression = 'unknown';
  assert.equal(decideSonarRemediation(f.scope, { ...f.evidence, fixed: true }).reason, 'diff-incomplete');
});

test('unchanged scan policy cannot conceal an unrelated drop in actual coverage', () => {
  const f = fixture();
  f.after.covered = [path];
  assertRemediationDecision(f, 'hold', 'coverage-incomplete');
});

test('a reviewed rename preserves comparable coverage without allowing the old path twice', () => {
  const f = fixture();
  const renamed = 'src/count-v2.ts';
  f.scope.files = [{ before: path, after: renamed }];
  f.evidence.reviewedDiff.changes = f.scope.files;
  f.after.covered = [renamed, other];
  assertRemediationDecision(f, 'verified', 'finding-disappeared');
  f.after.covered.push(path);
  assertRemediationDecision(f, 'hold', 'coverage-incomplete');
});

test('well-formed route brackets and filename spaces do not invalidate an entire inventory', () => {
  const f = fixture();
  const ordinary = 'src/app/[id]/My Page.tsx';
  const unrelated = finding({ key: 'ordinary-route', path: ordinary, component: 'project:' + ordinary,
    context: digest('f') });
  f.before.covered.push(ordinary);
  f.after.covered.push(ordinary);
  setFindings(f.before, [finding(), unrelated]);
  setFindings(f.after, [unrelated]);
  assertRemediationDecision(f, 'verified', 'finding-disappeared');
});
