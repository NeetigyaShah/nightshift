import assert, { AssertionError } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createWorkQueue, createWorkQueueSqliteEventStore } from '@future-agi/omega-core';
import { run, type Services } from '../src/crew.ts';
import { readPilotOutcome } from '../src/pilot-outcome.ts';
import { linkedPilotInspection } from '../src/sonar-pilot-inspection.ts';
import { readPilotScenarioReceipt, requireApprovedScenario } from '../src/repair.ts';
import { Store, signalKey } from '../src/store.ts';
import { pilotEvidenceText, pilotRejectionFeedback, pilotVersion, type PilotScenario, type PilotVerification, type ScenarioObservation } from '../src/pilot.ts';
import type { Assessment, Config, Repair, RepairAttempt, Signal } from '../src/types.ts';

// The hard-kill test can launch this file as the fixture worker without registering tests.
const workerMode = process.argv[2] === '--pilot-fixture-worker';
const recoveryPrefix = 'nightcrew-pilot-recovery-';
const test = (workerMode ? () => {} : nodeTest) as typeof nodeTest;

const repairAssessment: Assessment = {
  disposition: 'repair', reason: 'Reproduced locally', allowedPaths: ['fixture.ts'], evidence: ['fixture repro'],
};
function signal(id: string, kind: Signal['kind'] = 'issue'): Signal {
  return { id, kind, repo: 'fixture/local', title: id, detail: `local ${id}`, evidence: ['fixture intake'] };
}
async function fixture(signals: Signal[], existingRoot?: string, now?: () => number) {
  const root = existingRoot ?? await mkdtemp(join(tmpdir(), 'nightcrew-crew-'));
  const config: Config = {
    stateDir: join(root, 'state'), publish: false, concurrency: 2,
    repos: [{ slug: 'fixture/local', path: root, allowedPaths: ['fixture.ts'] }],
  };
  let store = new Store(config.stateDir);
  let events = createWorkQueueSqliteEventStore({ databasePath: join(config.stateDir, 'queue.sqlite') });
  let queue = createWorkQueue({ eventStore: events, now });
  const calls = { history: [] as string[], assess: [] as string[], repair: [] as string[], verify: [] as string[] };
  const publications: { signal: Signal; assessment: Assessment; candidate?: Repair }[] = [];
  const effects: string[] = [];
  const services: Services = {
    preflightPilot: async () => { assert.fail('Legacy fixture unexpectedly ran pilot preflight'); },
    discover: async () => ({ signals, errors: [] }),
    history: async (_config, _repo, s) => {
      calls.history.push(s.id);
      return { related: [], merges: [], priorFixes: [] };
    },
    assess: async (_config, _repo, s) => {
      calls.assess.push(s.id);
      return repairAssessment;
    },
    repair: async (_config, repo, s) => {
      calls.repair.push(s.id);
      return { base: 'a'.repeat(40), sha: 'b'.repeat(40), worktree: join(repo.path, s.id) };
    },
    verify: async (_config, _repo, s) => {
      calls.verify.push(s.id);
      return { passed: true, reason: 'Fixture checks passed', evidence: ['browser and Git fixture checks'] };
    },
    // A local capability port: routing here is observable, but never invokes git, gh or HTTP.
    publish: async (_config, _repo, s, a, _id, assertOwned, candidate) => {
      assertOwned();
      publications.push({ signal: s, assessment: a, candidate });
      return { status: 'recorded', reason: 'Local report-only fixture' };
    },
  };
  return {
    config, services, calls, publications, effects,
    get store() { return store; },
    once: () => run(config, { once: true, services, store, queue }),
    restart() {
      store.close();
      events.close?.();
      store = new Store(config.stateDir);
      events = createWorkQueueSqliteEventStore({ databasePath: join(config.stateDir, 'queue.sqlite') });
      queue = createWorkQueue({ eventStore: events, now });
    },
    close() { store.close(); events.close?.(); },
    async cleanup() {
      store.close();
      events.close?.();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('mixed intake overlaps independent cases, deduplicates replay and routes non-repairs', { timeout: 15_000 }, async () => {
  const issue = { ...signal('issue'), issue: 10 };
  const independent = signal('sonar-finding', 'sonar');
  const duplicate = { ...signal('duplicate'), issue: 11 };
  const config = signal('configuration', 'config');
  const f = await fixture([issue, independent, issue, duplicate, config]);
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let entered = 0;
  let overlapping = false;
  const history = f.services.history;
  f.services.history = async (...args) => {
    if (args[2].id === issue.id || args[2].id === independent.id) {
      entered++;
      if (entered === 2) { overlapping = true; release(); }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([barrier, new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Independent cases did not overlap')), 2_000);
        })]);
      } finally { clearTimeout(timer); }
    }
    return history(...args);
  };
  const assess = f.services.assess;
  f.services.assess = async (...args) => {
    const result = await assess(...args);
    if (args[2].id === duplicate.id) return { ...result, disposition: 'duplicate', canonicalIssue: 99 };
    if (args[2].kind === 'config') return { ...result, disposition: 'report-only' };
    return result;
  };
  try {
    await f.once();
    assert.equal(overlapping, true, 'both histories must enter before either can finish');
    assert.deepEqual([...f.calls.repair].sort(), ['issue', 'sonar-finding']);
    assert.deepEqual([...f.calls.verify].sort(), ['issue', 'sonar-finding']);
    assert.equal(f.publications.length, 4);
    const linked = f.publications.find(item => item.signal.id === duplicate.id)!;
    assert.equal(linked.assessment.disposition, 'duplicate');
    assert.equal(linked.assessment.canonicalIssue, 99);
    assert.equal(linked.candidate, undefined);
    const report = f.publications.find(item => item.signal.id === config.id)!;
    assert.equal(report.assessment.disposition, 'report-only');
    assert.equal(report.candidate, undefined);
    const before = structuredClone(f.calls);
    await f.once();
    assert.deepEqual(f.calls, before, 'exact replay must not repeat any completed stage');
    assert.equal(f.publications.length, 4, 'replay must not repeat publication routing');
    for (const s of [issue, independent, duplicate, config]) {
      assert.equal(f.store.state(signalKey(s))?.status, 'done');
      assert.equal(f.store.output<{ status: string }>(signalKey(s), 'publication')?.status, 'recorded');
    }
  } finally { release(); await f.cleanup(); }
});

test('fresh runners retain completed stages while the same Sonar candidate waits for green', { timeout: 15_000 }, async () => {
  const s = signal('sonar-candidate', 'sonar');
  const f = await fixture([s]);
  const candidates: Repair[] = [];
  let green = false;
  f.services.publish = async (_config, _repo, routed, a, _id, assertOwned, candidate, verification) => {
    assertOwned();
    assert.equal(routed.id, s.id);
    assert.equal(a.disposition, 'repair');
    assert.equal(verification?.passed, true);
    assert.ok(candidate);
    candidates.push(candidate);
    if (!green) return { status: 'waiting', reason: 'Sonar analysis pending for candidate SHA' };
    f.effects.push(candidate.sha);
    return { status: 'published', reason: 'Local Sonar gate green' };
  };
  const id = signalKey(s);
  try {
    await f.once();
    assert.equal(f.store.state(id)?.status, 'waiting');
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.calls, { history: [s.id], assess: [s.id], repair: [s.id], verify: [s.id] });
    const completed = structuredClone(f.calls);
    // Reopen both SQLite handles and rebuild the real queue, not an in-memory runner replay.
    f.restart();
    await f.once();
    assert.equal(candidates.length, 1, 'waiting due time must suppress early gate polling');
    // Advance only application scheduling, without sleeps or changing the candidate outputs.
    f.store.db.prepare('UPDATE cases SET due=0 WHERE id=?').run(id);
    await f.once();
    assert.equal(candidates.length, 2);
    assert.deepEqual(f.effects, [], 'pending Sonar may not reach the publishing capability');
    assert.equal(f.store.state(id)?.status, 'waiting');
    green = true;
    f.restart();
    f.store.db.prepare('UPDATE cases SET due=0 WHERE id=?').run(id);
    await f.once();
    assert.equal(candidates.length, 3);
    assert.deepEqual(candidates, [candidates[0], candidates[0], candidates[0]], 'gate retries must retain base, SHA and worktree');
    assert.deepEqual(f.calls, completed, 'restart must not reassess, repair or reverify completed stages');
    assert.deepEqual(f.effects, [candidates[0]!.sha]);
    assert.equal(f.store.state(id)?.status, 'done');
    assert.equal(f.store.output<{ status: string }>(id, 'publication')?.status, 'published');
    await f.once();
    assert.equal(f.effects.length, 1, 'completed candidate must not publish twice');
  } finally { await f.cleanup(); }
});

test('failed browser or Git verification never routes to the publisher', { timeout: 15_000 }, async () => {
  const browser = signal('browser-failure');
  const git = signal('git-failure', 'dependency');
  const f = await fixture([browser, git]);
  f.services.verify = async (_config, _repo, s) => {
    f.calls.verify.push(s.id);
    return {
      passed: false,
      reason: s.id === browser.id ? 'Browser acceptance route failed' : 'Git changed paths exceed allowlist',
      evidence: [s.id === browser.id ? 'fixture screenshot mismatch' : 'fixture unauthorized path'],
    };
  };
  let publisherCalls = 0;
  f.services.publish = async () => {
    publisherCalls++;
    assert.fail('failed verification must not invoke even a local publisher capability');
  };
  try {
    await f.once();
    assert.deepEqual([...f.calls.repair].sort(), [browser.id, git.id].sort());
    assert.deepEqual([...f.calls.verify].sort(), [browser.id, git.id].sort());
    assert.equal(publisherCalls, 0);
    for (const s of [browser, git]) {
      const result = f.store.output<{ status: string; reason: string }>(signalKey(s), 'publication');
      assert.equal(result?.status, 'blocked');
      assert.match(result!.reason, s === browser ? /Browser acceptance/ : /Git changed paths/);
      assert.equal(f.store.state(signalKey(s))?.status, 'done');
    }
    await f.once();
    assert.equal(publisherCalls, 0);
    assert.equal(f.calls.verify.length, 2, 'blocked completed cases must not retry verification');
  } finally { await f.cleanup(); }
});

// The live broker is not invoked here. These ports exercise the real Omega graph and SQLite stores only.
const seatsScenario: PilotScenario = { base: 'a'.repeat(40), binding: 'd'.repeat(64), id: 'count-open-seats', expected: '2' };
const privateRunnerOutput = 'fixture raw output must not be saved';
const browserNotApplicable = 'Browser not applicable: this scenario exercises a non-UI seat-count API.';

// The fixed operator assertion exercises the same local API on two trusted
// implementations; only the target behavior changes. No subprocess, Git, or
// real broker/Vortex capability is simulated as available outside this test port.
const oldSeats = (reserved: boolean[]) => reserved.length;
const fixedSeats = (reserved: boolean[]) => reserved.filter(seat => !seat).length;
function seatsReceipt(sha: string, countOpen: typeof oldSeats) {
  const observed = String(countOpen([false, true, false]));
  const { id: scenario, expected } = seatsScenario;
  let code = 0;
  try { assert.equal(observed, expected); }
  catch (error) { if (!(error instanceof AssertionError)) throw error; code = 1; }
  const evidence = 'sha256:' + createHash('sha256').update(JSON.stringify({ sha, scenario, expected, observed })).digest('hex');
  return { protocol: 'nightcrew-v1', isolated: true, network: 'denied', secrets: 'none', production: 'denied', treeStopped: true,
    code, stdout: privateRunnerOutput, stderr: privateRunnerOutput,
    result: { sha, scenario, expected, observed, evidence, passed: code === 0, ...(code ? { failureKind: 'assertion' } : {}) } };
}
function seatsObservation(sha: string, implementation: typeof oldSeats) {
  return readPilotScenarioReceipt(seatsReceipt(sha, implementation), seatsScenario, sha);
}

test('pilot requires the approved harness fingerprint, base and assertion together', () => {
  requireApprovedScenario(seatsScenario, { ...seatsScenario });
  requireApprovedScenario(undefined, undefined);
  for (const changed of [undefined, { ...seatsScenario, binding: '0'.repeat(64) }, { ...seatsScenario, base: 'e'.repeat(40) },
    { ...seatsScenario, id: 'different-scenario' }, { ...seatsScenario, expected: '4' }]) {
    assert.throws(() => requireApprovedScenario(changed, seatsScenario), /does not match pilot preflight/);
  }
  assert.throws(() => requireApprovedScenario(seatsScenario, undefined), /does not match pilot preflight/);
});

test('pilot evidence redacts credentials and retains ordinary URLs, headers and malformed diagnostics', () => {
  assert.equal(pilotEvidenceText('GET HTTP://fixture-user:fixture-pass@api.local:8080/seats failed; see https://api.local:8080/status'),
    'GET HTTP://[redacted]@api.local:8080/seats failed; see https://api.local:8080/status');
  assert.equal(pilotEvidenceText('Bearer sample-value; Basic Zml4dHVyZQ==\npassword=sample-value'), 'Bearer [redacted] Basic [redacted] password=[redacted]');
  assert.equal(pilotEvidenceText('https://malformedhttps://sample:private@api.local'), 'https://malformedhttps://[redacted]@api.local');
  const credentials = 'HTTP://fixture-token@api.local https://:fixture-pass@api.local https://fixture-user:@api.local https://@api.local https://fixture@fixture@api.local';
  assert.equal(pilotEvidenceText(credentials), 'HTTP://[redacted]@api.local ' + 'https://[redacted]@api.local '.repeat(4).trimEnd());
  const ordinary = 'https://api.local/u@local http://api.local:8080?email=u@local https://api.local#u@local';
  assert.equal(pilotEvidenceText(ordinary), ordinary);
  const malformed = 'seat count mismatch; http://fixture:' + ':value'.repeat(50_000);
  assert.equal(pilotEvidenceText(malformed), malformed.slice(0, 1500));
  const repeated = 'http://fixture:unfinished/'.repeat(50_000);
  assert.equal(pilotEvidenceText(repeated), repeated.slice(0, 1500));
});

test('rejected candidate feedback admits only a retryable, exact scenario observation', () => {
  const candidate = 'b'.repeat(40);
  const regression = seatsObservation(candidate, oldSeats);
  const verification: PilotVerification = { passed: false, retryable: true, reason: 'Mismatch', evidence: [browserNotApplicable, 'Bearer local-fixture'], regression };
  assert.deepEqual(pilotRejectionFeedback(verification, seatsScenario, candidate), {
    reason: 'Mismatch', evidence: [browserNotApplicable, 'Bearer [redacted]'], regression,
  });
  for (const invalid of [undefined, { ...regression, sha: seatsScenario.base }, { ...regression, expected: '4' },
    { ...regression, evidenceRef: '/private/raw.txt' }]) {
    const wrong: PilotVerification = { ...verification, regression: invalid };
    assert.throws(() => pilotRejectionFeedback(wrong, seatsScenario, candidate), /scenario evidence/);
  }
  const passedRegression = seatsObservation(candidate, fixedSeats);
  const laterCheckFailed: PilotVerification = { ...verification, regression: passedRegression };
  assert.deepEqual(pilotRejectionFeedback(laterCheckFailed, seatsScenario, candidate).regression, passedRegression);
  assert.throws(() => pilotRejectionFeedback({ ...verification, retryable: undefined }, seatsScenario, candidate), /not authorized/);
});

async function pilotFixture(root?: string, now?: () => number) {
  const selected = { ...signal('selected'), issue: 10 };
  const other = { ...signal('other'), issue: 11 };
  const f = await fixture([selected, other, { ...selected, repo: 'foreign/local' }], root, now);
  f.config.pilot = { repo: selected.repo, issue: selected.issue };
  f.config.repos[0]!.sonarProject = 'fixture';
  f.services.preflightPilot = async () => seatsScenario;
  f.services.assess = async (...args) => {
    f.calls.assess.push(args[2].id);
    assert.deepEqual(args[4], seatsScenario);
    const baseline = seatsObservation(seatsScenario.base, oldSeats);
    return { ...repairAssessment, rootCause: 'Reserved seats included in count', baseline, acceptance: {
      base: baseline.sha, scenario: baseline.id, expected: baseline.expected, observed: baseline.observed,
    } };
  };
  const attempts: RepairAttempt[] = [];
  const candidates: Repair[] = [];
  f.services.repair = async (_config, repo, _signal, _history, _assessment, _id, attempt, approved) => {
    assert.ok(attempt);
    assert.deepEqual(approved, seatsScenario);
    attempts.push(attempt);
    const sha = 'b'.repeat(39) + attempt.number;
    const candidate = { base: 'a'.repeat(40), sha, worktree: join(repo.path, String(attempt.number)),
      vortex: { project: 'fixture', candidate: sha, diffSha256: 'c'.repeat(64), status: 'passed' as const,
        evidenceRef: 'sha256:' + createHash('sha256').update(sha).digest('hex') } };
    candidates.push(candidate);
    return candidate;
  };
  f.services.publish = async () => assert.fail('Pilot invoked the publisher');
  function id(): string {
    const rows = f.store.db.prepare("SELECT id FROM cases WHERE id LIKE 'pilot-%'").all();
    assert.equal(rows.length, 1);
    return String(rows[0]!.id);
  }
  return { f, selected, id, attempts, candidates };
}

test('pilot limits intake to one issue and passes independent rejection to the next repair', async () => {
  const { f, selected, id, attempts, candidates } = await pilotFixture();
  const inspected: string[] = [];
  const retryReason = 'Fixture assertion failed at HTTP://retry-reason-sample@api.local';
  const rationale = 'Reserved seat still counted at https://:retry-rationale-sample@api.local';
  const failure = 'Actual failure at https://retry-failure-sample:@api.local';
  const intermediate = Array.from({ length: 30 }, (_, i) => `fixture check ${i}`);
  const expectedEvidence = [browserNotApplicable, 'Reserved seat still counted at https://[redacted]@api.local',
    ...intermediate.slice(0, 10), ...intermediate.slice(-11), 'Actual failure at https://[redacted]@api.local'];
  f.services.verify = async (_config, _repo, _signal, a, candidate, approved) => {
    assert.deepEqual(approved, seatsScenario);
    assert.equal(a.baseline?.outcome, 'assertion-failed');
    inspected.push(candidate.sha);
    return inspected.length === 1
      ? { passed: false, retryable: true, reason: retryReason, evidence: [browserNotApplicable, rationale, ...intermediate, failure], regression: seatsObservation(candidate.sha, oldSeats) }
      : { passed: true, reason: 'Fixture assertion passed', evidence: [browserNotApplicable, 'GET https://sample:private@api.local/seats',
        'x'.repeat(1600), ...Array.from({ length: 30 }, (_, i) => `fixture check ${i}`)], regression: seatsObservation(candidate.sha, fixedSeats) };
  };
  try {
    await f.once();
    assert.deepEqual(f.calls.history, [selected.id]);
    assert.deepEqual(f.calls.assess, [selected.id]);
    assert.deepEqual(attempts.map(attempt => attempt.number), [1, 2]);
    assert.equal(attempts[1]?.previous?.candidate.sha, candidates[0]?.sha);
    const previous = attempts[1]!.previous!;
    assert.equal(previous.verification.reason, 'Fixture assertion failed at HTTP://[redacted]@api.local');
    assert.deepEqual(previous.verification.evidence, expectedEvidence);
    assert.deepEqual(pilotRejectionFeedback(previous.verification, seatsScenario, previous.candidate.sha).evidence, expectedEvidence);
    assert.deepEqual(f.store.output(id(), 'verification-1'), attempts[1]?.previous?.verification);
    assert.deepEqual(inspected, candidates.map(candidate => candidate.sha));
    assert.equal(f.store.checkpoint(id())?.phase, 'finished');
    assert.equal(f.store.output<{ status: string }>(id(), 'publication')?.status, 'recorded');
    assert.equal(f.store.state(id())?.status, 'done');
    f.restart();
    f.services.discover = async () => ({ signals: [{ ...selected, detail: 'A later version of the same issue' }], errors: [] });
    await f.once();
    assert.equal(attempts.length, 2);
    assert.equal(f.store.state(id())?.status, 'done');
    const handover = {
      baseline: seatsObservation(seatsScenario.base, oldSeats),
      rejected: seatsObservation(candidates[0]!.sha, oldSeats),
      verified: seatsObservation(candidates[1]!.sha, fixedSeats),
    };
    const rows = f.store.report() as { event: string; detail: string }[];
    const report = JSON.parse(rows.find(row => row.event === 'case.finished')!.detail);
    assert.equal(report.outcome, 'verified');
    assert.equal(report.disposition, 'repair');
    assert.equal(report.proofVersion, pilotVersion);
    assert.equal(report.sonarQualityGate, 'not-run');
    assert.deepEqual(report.baseline, handover.baseline);
    assert.deepEqual(report.attempts.map((attempt: { regression: ScenarioObservation }) => attempt.regression), [handover.rejected, handover.verified]);
    assert.deepEqual(report.attempts.map((attempt: { outcome: string }) => attempt.outcome), ['fix-rejected', 'verified']);
    assert.deepEqual(report.attempts[0].evidence, expectedEvidence);
    assert.deepEqual(report.attempts.map((attempt: { vortex: Repair['vortex'] }) => attempt.vortex), candidates.map(candidate => candidate.vortex));
    assert.doesNotMatch(JSON.stringify(rows), /retry-(?:reason|rationale|failure)-sample/);
    assert.doesNotMatch(JSON.stringify(f.store.output(id(), 'publication')), /retry-(?:reason|rationale|failure)-sample/);
    assert.deepEqual(f.store.output<PilotVerification>(id(), 'verification-1')?.evidence, expectedEvidence);
    assert.deepEqual(report.attempts[1].evidence.slice(0, 2), [browserNotApplicable, 'GET https://[redacted]@api.local/seats']);
    assert.equal(report.attempts[1].evidence[2].length, 1500);
    assert.equal(report.attempts[1].evidence.length, 24);
    assert.doesNotMatch(JSON.stringify(rows), /sample:private/);
    assert.doesNotMatch(JSON.stringify(rows), new RegExp(privateRunnerOutput));
    const readOutcome = () => readPilotOutcome(f.config.stateDir, f.config.pilot!, f.config.repos[0]!.sonarProject);
    const outcome = readOutcome();
    assert.equal(outcome.outcome, 'local-inspection-recorded');
    const link = { repository: f.config.pilot!.repo, issue: f.config.pilot!.issue, base: seatsScenario.base, caseId: id() };
    const inspectLink = (input: typeof link) => linkedPilotInspection(f.config.stateDir, f.config.repos[0]!.sonarProject!, input);
    assert.deepEqual(inspectLink(link), { status: 'local-inspection-recorded', base: link.base, candidate: candidates[1]!.sha });
    assert.deepEqual(inspectLink({ ...link, issue: link.issue + 1 }), { status: 'pilot-case-mismatch' });
    assert.deepEqual(inspectLink({ ...link, base: 'e'.repeat(40) }), { status: 'pilot-inspection-mismatch' });
    assert.doesNotMatch(JSON.stringify(outcome), /retry-(?:reason|rationale|failure)-sample/);
    const publication = f.store.output<{ attempts: { vortex: NonNullable<Repair['vortex']> }[] }>(id(), 'publication')!;
    publication.attempts[0]!.vortex.evidenceRef = candidates[1]!.vortex!.evidenceRef;
    f.store.save(id(), 'publication', publication);
    assert.equal(readOutcome().outcome, 'inconsistent-receipts');
    assert.deepEqual(inspectLink(link), { status: 'pilot-inspection-unavailable' });
  } finally { await f.cleanup(); }
});

test('pilot stops at three rejected candidates and never publishes', async () => {
  const { f, id, attempts } = await pilotFixture();
  f.services.verify = async (_config, _repo, _signal, _a, candidate) => ({ passed: false, retryable: true,
    reason: 'Still incorrect', evidence: ['fixture'], regression: seatsObservation(candidate.sha, oldSeats) });
  try {
    await f.once();
    assert.deepEqual(attempts.map(attempt => attempt.number), [1, 2, 3]);
    assert.equal(f.store.output<{ outcome: string }>(id(), 'publication')?.outcome, 'fix-rejected');
  } finally { await f.cleanup(); }
});

test('pilot does not try to correct an infrastructure failure', async () => {
  const { f, id, attempts } = await pilotFixture();
  f.services.verify = async () => ({ passed: false, reason: 'Worker unavailable', evidence: [browserNotApplicable] });
  try {
    await f.once();
    assert.equal(attempts.length, 1);
    const handover = f.store.output<{ status: string; outcome: string; sonarQualityGate: string; attempts: { outcome: string; evidence: string[] }[] }>(id(), 'publication')!;
    assert.equal(handover.status, 'blocked');
    assert.equal(handover.outcome, 'infrastructure');
    assert.equal(handover.sonarQualityGate, 'not-run');
    assert.equal(handover.attempts[0]?.outcome, 'infrastructure');
    assert.deepEqual(handover.attempts[0]?.evidence, [browserNotApplicable]);
  } finally { await f.cleanup(); }
});

test('pilot refuses correction for a rejection receipt on the wrong candidate', async () => {
  const { f, id, attempts } = await pilotFixture();
  f.services.verify = async () => ({ passed: false, retryable: true, reason: 'Wrong revision', evidence: [browserNotApplicable],
    regression: seatsObservation(seatsScenario.base, oldSeats) });
  try {
    await f.once();
    assert.equal(attempts.length, 1);
    assert.equal(f.store.output(id(), 'verification-1'), undefined);
    const handover = f.store.output<{ outcome: string; baseline: ScenarioObservation; attempts: unknown[] }>(id(), 'publication')!;
    assert.equal(handover.outcome, 'infrastructure');
    assert.deepEqual(handover.baseline, seatsObservation(seatsScenario.base, oldSeats));
    assert.deepEqual(handover.attempts, []);
  } finally { await f.cleanup(); }
});

test('pilot refuses publishing and fails before intake if worker preflight is missing', async () => {
  const { f } = await pilotFixture();
  f.services.preflightPilot = async () => { throw new Error('Worker capability unavailable'); };
  f.services.discover = async () => assert.fail('Intake started without preflight');
  try {
    f.config.publish = true;
    await assert.rejects(f.once(), /invalid read-only pilot/i);
    f.config.publish = false;
    await assert.rejects(f.once(), /worker capability unavailable/i);
    assert.equal(f.store.db.prepare('SELECT count(*) AS count FROM cases').get()?.count, 0);
  } finally { await f.cleanup(); }
});

test('pilot does not inspect a candidate with mismatched Vortex evidence', async () => {
  const { f, id } = await pilotFixture();
  const repair = f.services.repair;
  f.services.repair = async (...args) => {
    const candidate = await repair(...args);
    return { ...candidate, vortex: { ...candidate.vortex!, candidate: candidate.base } };
  };
  f.services.verify = async () => assert.fail('Vortex evidence mismatch reached the inspector');
  try {
    await f.once();
    assert.equal(f.store.output<{ status: string }>(id(), 'publication')?.status, 'blocked');
    assert.equal(f.store.output(id(), 'verification-1'), undefined);
  } finally { await f.cleanup(); }
});

test('pilot abstains when the independent scenario passes on the base', async () => {
  const { f, id, attempts } = await pilotFixture();
  f.services.assess = async () => ({ disposition: 'report-only', reason: 'No assertion failure on base',
    allowedPaths: [], evidence: [], baseline: seatsObservation(seatsScenario.base, fixedSeats) });
  try {
    await f.once();
    assert.equal(attempts.length, 0);
    const handover = f.store.output<{ status: string; proofVersion: string; outcome: string; baseline: ScenarioObservation; attempts: unknown[] }>(id(), 'publication');
    assert.equal(handover?.status, 'recorded');
    assert.equal(handover?.proofVersion, pilotVersion);
    assert.equal(handover?.outcome, 'not-admitted');
    assert.deepEqual(handover?.baseline, seatsObservation(seatsScenario.base, fixedSeats));
    assert.deepEqual(handover?.attempts, []);
  } finally { await f.cleanup(); }
});

test('pilot treats malformed or mismatched scenario receipts as infrastructure, not assertions', () => {
  const receipt = seatsReceipt(seatsScenario.base, oldSeats);
  const withResult = (overrides: Record<string, unknown>) => ({ ...receipt, result: { ...receipt.result, ...overrides } });
  for (const invalid of [
    { ...receipt, protocol: 'unknown' }, { ...receipt, code: 2 }, { ...receipt, treeStopped: false },
    withResult({ failureKind: 'timeout' }), withResult({ observed: seatsScenario.expected }),
    withResult({ observed: 'private runner output' }), withResult({ expected: '42' }), withResult({ scenario: 'candidate-test' }),
    withResult({ sha: 'e'.repeat(40) }), withResult({ route: '/unrelated' }), withResult({ evidence: 'filesystem/path/raw.log' }),
  ]) assert.throws(() => readPilotScenarioReceipt(invalid, seatsScenario, seatsScenario.base), /receipt|evidence/);
});

test('pilot cannot verify a candidate with missing or cross-revision scenario evidence', async () => {
  for (const regression of [undefined, seatsObservation(seatsScenario.base, fixedSeats)]) {
    const { f, id, attempts } = await pilotFixture();
    f.services.verify = async () => ({ passed: true, reason: 'Claimed success', evidence: ['unbound'], regression });
    try {
      await f.once();
      assert.equal(attempts.length, 1);
      assert.equal(f.store.output(id(), 'verification-1'), undefined);
      assert.equal(f.store.output<{ outcome: string }>(id(), 'publication')?.outcome, 'infrastructure');
    } finally { await f.cleanup(); }
  }
});

for (const restart of ['resume', 'drift'] as const) test(`pilot ${restart === 'resume' ? 'resumes a correction with its rejected proof' : 'blocks a saved correction when the harness fingerprint changes'}`, { timeout: 40_000 }, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), recoveryPrefix));
  const script = fileURLToPath(import.meta.url);
  const workers: ReturnType<typeof spawn>[] = [];
  const launch = (phase: string) => {
    // Supply the private directory as a launch capability, never as argv text.
    const child = spawn(process.execPath, [script, '--pilot-fixture-worker', phase], {
      cwd: root, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    workers.push(child);
    return child;
  };
  try {
    const initial = launch('interrupt');
    const exit = once(initial, 'exit');
    const first = await Promise.race([once(initial, 'message'), exit]);
    assert.equal(first[0], 'correction-started');
    assert.equal(initial.kill('SIGKILL'), true);
    assert.deepEqual(await exit, [null, 'SIGKILL']);
    const stateDir = join(root, 'state');
    const before = new Store(stateDir);
    let id: string;
    try {
      id = String(before.db.prepare('SELECT id FROM cases').get()?.id);
      assert.equal(before.checkpoint(id)?.phase, 'after_superstep');
      assert.ok(before.output(id, 'repair-1'));
      const rejected = before.output<PilotVerification>(id, 'verification-1');
      assert.equal(rejected?.retryable, true);
      assert.deepEqual(rejected?.regression, seatsObservation('b'.repeat(39) + '1', oldSeats));
      assert.equal(before.output(id, 'repair-2'), undefined);
      // The killed process cannot renew: move the test case lease past expiry without waiting two minutes.
      before.db.prepare('UPDATE ownership SET expires=0').run();
    } finally { before.close(); }
    const resumed = launch(restart);
    assert.deepEqual(await once(resumed, 'exit'), [0, null]);
    const after = new Store(stateDir);
    try {
      assert.equal(after.state(id)?.status, 'done');
      const runs = await readdir(join(stateDir, 'runs'));
      assert.equal(runs.length, 2);
      const entries = (await Promise.all(runs.map(file => readFile(join(stateDir, 'runs', file), 'utf8')))).join('');
      const rows = after.report() as { event: string; detail: string }[];
      const finished = JSON.parse(rows.find(row => row.event === 'case.finished')!.detail);
      assert.equal(finished.proofVersion, pilotVersion);
      assert.equal(finished.sonarQualityGate, 'not-run');
      if (restart === 'resume') {
        assert.equal(after.output<PilotVerification>(id, 'verification-2')?.passed, true);
        assert.equal(after.checkpoint(id)?.phase, 'finished');
        assert.match(entries, /"event":"pilot.recovery"/);
        assert.equal((entries.match(/"event":"workflow.step.started"[^\n]+"node":"engineer-1"/g) ?? []).length, 1);
        assert.equal((entries.match(/"event":"workflow.step.started"[^\n]+"node":"inspector-1"/g) ?? []).length, 1);
        assert.equal(finished.outcome, 'verified');
        assert.deepEqual(finished.baseline, seatsObservation(seatsScenario.base, oldSeats));
        assert.deepEqual(finished.attempts.map((attempt: { outcome: string }) => attempt.outcome), ['fix-rejected', 'verified']);
        assert.deepEqual(finished.attempts[0].regression, seatsObservation(finished.attempts[0].candidate, oldSeats));
        assert.deepEqual(finished.attempts[1].regression, seatsObservation(finished.attempts[1].candidate, fixedSeats));
        assert.equal(finished.attempts[0].evidence[0], browserNotApplicable);
        assert.equal(finished.attempts[1].evidence[0], browserNotApplicable);
      } else {
        assert.doesNotMatch(entries, /"event":"pilot.recovery"/);
        assert.equal((entries.match(/"event":"workflow.step.started"[^\n]+"node":"engineer-2"/g) ?? []).length, 1);
        assert.equal(after.output(id, 'repair-2'), undefined);
        assert.equal(after.output(id, 'verification-2'), undefined);
        assert.equal(finished.outcome, 'infrastructure');
        assert.equal(finished.baseline, undefined);
        assert.deepEqual(finished.attempts, []);
      }
      assert.doesNotMatch(entries, new RegExp(privateRunnerOutput));
    } finally { after.close(); }
  } finally {
    for (const worker of workers) if (worker.exitCode === null && worker.signalCode === null) {
      const exit = once(worker, 'exit');
      if (worker.kill('SIGKILL')) await exit;
    }
    await rm(root, { recursive: true, force: true });
  }
});

if (workerMode) {
  const [, , , phase] = process.argv;
  if (process.argv.length !== 4 || (phase !== 'interrupt' && phase !== 'resume' && phase !== 'drift')) {
    throw new Error('Invalid pilot test worker invocation');
  }
  const root = process.cwd();
  const entry = await lstat(root);
  const uid = process.getuid?.();
  const suffix = basename(root).slice(recoveryPrefix.length);
  if (!entry.isDirectory() || relative(root, await realpath(root)) ||
      relative(await realpath(tmpdir()), dirname(root)) || !basename(root).startsWith(recoveryPrefix) ||
      suffix.length !== 6 || /[^a-z0-9]/i.test(suffix) ||
      (uid !== undefined && (entry.uid !== uid || (entry.mode & 0o077) !== 0))) {
    throw new Error('Invalid pilot test worker directory');
  }
  const { f } = await pilotFixture(root, phase === 'interrupt' ? Date.now : () => Date.now() + 180_000);
  const forbidden = () => assert.fail('Completed or unapproved pilot stage ran again');
  if (phase !== 'interrupt') {
    f.services.history = forbidden;
    f.services.assess = forbidden;
  }
  const repair = f.services.repair;
  f.services.repair = async (...args) => {
    if (phase === 'drift') return forbidden();
    const attempt = args[6];
    assert.ok(attempt);
    if (attempt.number === 1) {
      assert.equal(phase, 'interrupt');
      return repair(...args);
    }
    assert.equal(attempt.number, 2);
    const previous = attempt.previous!;
    assert.equal(previous.candidate.sha, 'b'.repeat(39) + '1');
    const feedback = pilotRejectionFeedback(previous.verification, seatsScenario, previous.candidate.sha);
    assert.deepEqual(feedback.regression, seatsObservation(previous.candidate.sha, oldSeats));
    assert.deepEqual(feedback.evidence, [browserNotApplicable, 'Bearer [redacted]']);
    if (phase === 'interrupt') {
      process.send?.('correction-started');
      // Hold the fixture before candidate creation, after the rejected proof is durable.
      await new Promise<void>(() => { process.on('message', () => {}); });
    }
    return repair(...args);
  };
  if (phase === 'drift') f.services.preflightPilot = async () => ({ ...seatsScenario, binding: 'f'.repeat(64) });
  f.services.verify = async (_config, _repo, _signal, a, candidate, approved) => {
    if (phase === 'drift') return forbidden();
    assert.deepEqual(approved, seatsScenario);
    assert.deepEqual(a.baseline, seatsObservation(seatsScenario.base, oldSeats));
    assert.equal(candidate.sha, 'b'.repeat(39) + (phase === 'interrupt' ? '1' : '2'));
    return phase === 'interrupt' ? { passed: false, retryable: true, reason: 'Fixture mismatch', evidence: [browserNotApplicable, 'Bearer fixture-only'],
      regression: seatsObservation(candidate.sha, oldSeats) } : { passed: true, reason: 'Fixture API passes after restart', evidence: [browserNotApplicable, 'open seats counted'],
      regression: seatsObservation(candidate.sha, fixedSeats) };
  };
  try { await f.once(); } finally { f.close(); }
}
