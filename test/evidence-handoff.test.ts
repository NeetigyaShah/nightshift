import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { base, digest, fixture, head, path, ref, rule, sha } from './sonar-evidence-fixture.ts';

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
