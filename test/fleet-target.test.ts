import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { triageScope, validateTriageConfig } from '../src/issue-triage-config.ts';
import { decodeIssue } from '../src/issue-triage-intake.ts';
import { TriageJournal } from '../src/issue-triage-journal.ts';
import { runIssueTriage } from '../src/issue-triage-runtime.ts';
import { conclusiveNonAction, maintainerPause, runSerialCase, serialScope } from '../src/serial-case.ts';
import { defaultServices } from '../src/crew.ts';
import type { Config } from '../src/types.ts';
import { protocolFixture } from './fixtures/issue-triage-protocol.ts';
import { base, rule, path } from './sonar-evidence-fixture.ts';
import { withSteps } from '../src/workflow-log.ts';

test('target issue polls only that issue and never sweeps or dispatches others', async () => {
  const f = await protocolFixture();
  try {
    f.issue(1, 'bug'); f.issue(2, 'docs'); f.issue(3, 'question');
    await runIssueTriage(f.config as unknown as Config, true, { ...f.ports, targetIssue: 2 });
    assert.deepEqual(f.polls, []);
    assert.deepEqual(f.asks.map(ask => ask.title), ['docs', 'docs']);
    assert.deepEqual(f.effects, [{ number: 2, name: 'type: docs' }]);
    await runIssueTriage(f.config as unknown as Config, true, { ...f.ports, targetIssue: 2 });
    assert.equal(f.asks.length, 2);
    await f.write();
    const entries = (await f.report()).entries;
    assert.deepEqual(entries.map(entry => entry.issue), ['https://github.com/fixture/triage/issues/2']);
    await assert.rejects(runIssueTriage(f.config as unknown as Config, true, { ...f.ports, targetIssue: 0 }), /invalid-target-issue/);
    assert.equal(f.asks.length, 2);
  } finally { await f.close(); }
});

test('targeted triage records only executed steps and reconciles the interrupted effect on restart', async () => {
  const f = await protocolFixture();
  try {
    f.issue(1, 'bug'); f.issue(2, 'docs');
    const config = f.config as unknown as Config;
    const trace = async (ports: Parameters<typeof runIssueTriage>[2]) => {
      const events: string[] = [];
      try {
        await withSteps((name, outcome, issue) => { events.push(`${name}:${outcome}:${issue ?? ''}`); },
          () => runIssueTriage(config, true, { ...f.ports, ...ports, targetIssue: 2 }));
      } catch (error) {
        assert.match(String(error), /fixture-interrupted/);
        events.push('interrupted');
      }
      return events;
    };
    const interrupted = await trace({ afterDispatch: () => { throw new Error('fixture interruption'); } });
    // Started but unfinished: the process stopped after dispatch and before any receipt, so nothing claims delivery.
    assert.deepEqual(interrupted, [
      'triage-preflight:started:2', 'triage-preflight:completed:2', 'triage-discovery:started:2', 'triage-discovery:completed:2',
      'triage-detective:started:2', 'triage-detective:completed:2', 'triage-investigator:started:2', 'triage-investigator:completed:2',
      'triage-effects-decision:completed:2', 'triage-effects-delivery:started:2', 'interrupted',
    ]);
    const resumed = (await trace({})).filter(event => !event.startsWith('triage-discovery:') && !event.endsWith(':skipped:2'));
    assert.deepEqual(resumed, [
      'triage-preflight:started:2', 'triage-preflight:completed:2', 'triage-checkpoint:resumed:2', 'triage-effects-decision:completed:2',
      'triage-effects-reconcile:started:2', 'triage-effects-reconcile:confirmed:2', 'triage-case:completed:2',
    ]);
    // Role calls and the remote write happened once, and the untargeted issue never appears in the trace.
    assert.deepEqual(f.asks.map(ask => ask.title), ['docs', 'docs']);
    assert.deepEqual(f.effects, [{ number: 2, name: 'type: docs' }]);
  } finally { await f.close(); }
});

test('a closed target is recorded without model work and terminal mapping needs conclusive reviewed evidence', async () => {
  const f = await protocolFixture();
  try {
    f.issue(4, 'bug').state = 'closed';
    f.issue(5, 'docs'); f.issue(6, 'bug');
    f.issue(7, 'bug').labels.push({ name: 'triage: hold' });
    for (const target of [4, 5, 6, 7]) await runIssueTriage(f.config as unknown as Config, true, { ...f.ports, targetIssue: target });
    assert.deepEqual(f.asks.map(ask => ask.title), ['docs', 'docs', 'bug', 'bug']);
    const config = f.config as unknown as Config, settings = validateTriageConfig(config);
    const journal = new TriageJournal(f.stateDir, triageScope(config, settings), true);
    try {
      const view = (n: number) => decodeIssue(f.rows.get(n), 'fixture/triage', settings)!;
      assert.equal(conclusiveNonAction(journal, settings, view(4)), 'issue-closed');
      assert.equal(conclusiveNonAction(journal, settings, view(5)), 'non-bug-docs');
      // A supported bug still waits for history; it is retryable, not terminal.
      assert.equal(conclusiveNonAction(journal, settings, view(6)), undefined);
      // A hold or lock can be lifted, so it pauses the case rather than ending it.
      assert.equal(conclusiveNonAction(journal, settings, view(7)), undefined);
      assert.equal(maintainerPause(settings, view(7)), 'maintainer-hold');
      assert.equal(conclusiveNonAction(journal, settings, { ...view(5), locked: true }), undefined);
      assert.equal(maintainerPause(settings, { ...view(5), locked: true }), 'issue-locked');
      assert.equal(conclusiveNonAction(journal, settings, { ...view(5), revision: 'f'.repeat(64) }), undefined);
    } finally { journal.close(); }
  } finally { await f.close(); }
});

test('fleet serial tick reports no-repair only for idle conclusive non-action', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fleet-target-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const slug = 'owner/project', stateDir = join(root, 'state');
  const repo = { slug, path: join(root, 'repo'), sonarProject: 'project' };
  await mkdir(repo.path); await mkdir(stateDir);
  const common = { stateDir, repos: [repo], publish: false };
  const triage: Config = { ...common, triage: { repositoryId: '1', startAt: '2025-01-01T00:00:00Z', commit: base,
    app: { id: '2', installationId: '3', botId: '4', botLogin: 'crew[bot]' }, effects: { labels: false, reply: false },
    evidence: [{ path, startLine: 1, endLine: 2 }], worker: { origin: 'https://worker.example', route: 'route' },
    policy: { version: 'v1', allowReply: false, labels: { type: ['bug'], area: [], priority: [], platform: [] }, holdLabels: ['hold'] },
    history: { repositoryId: '1', repositorySlug: slug, app: { id: '5', installationId: '6' }, review: 'report' } } };
  const pilot = { ...common, pilot: { repo: slug, issue: 7 } };
  const sonar = { ...common, sonarUrl: 'https://sonar.example', sonarIntake: { branch: 'main', baselineSha: base, rule, path } };
  const plans = { triage, pilot, sonar };
  const raw = { number: 7, title: 'Counter', body: 'One too few', html_url: `https://github.com/${slug}/issues/7`,
    updated_at: '2026-01-01T00:00:00Z', id: 11, user: { id: 12, type: 'User' }, state: 'closed', labels: [], locked: false };
  const ticks: Config[] = [];
  const fixture = { tick: async (config: Config) => { ticks.push(config); }, issue: async () => raw, services: defaultServices };
  assert.equal((await runSerialCase(plans, async () => {}, fixture)).status, 'held');
  const fleet = { ...plans, fleet: true as const };
  const done = await runSerialCase(fleet, async () => {}, fixture);
  assert.deepEqual(done, { status: 'no-repair', reason: 'issue-closed', caseId: serialScope(plans).id });
  // Authority loss is an error, never a terminal outcome.
  await assert.rejects(runSerialCase(fleet, async () => { throw new Error('config changed'); }, fixture), /config changed/);
  // Open and unreviewed work stays held.
  raw.state = 'open';
  assert.equal((await runSerialCase(fleet, async () => {}, fixture)).status, 'held');
  // Existing bound repair work blocks the terminal mapping even if the issue later closes.
  const { id } = serialScope(plans);
  const journal = new TriageJournal(stateDir, triageScope(triage, validateTriageConfig(triage)), true);
  journal.store.save(id, 'serial-sonar', { bound: true });
  journal.close();
  raw.state = 'closed';
  assert.equal((await runSerialCase(fleet, async () => {}, fixture)).status, 'held');
});
