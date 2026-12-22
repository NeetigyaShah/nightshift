import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from '../src/cli.ts';
import { run, type Services } from '../src/crew.ts';
import { publishPilot } from '../src/pilot-publication.ts';
import { withSteps } from '../src/workflow-log.ts';
import { readPilotOutcome } from '../src/pilot-outcome.ts';
import { linkedPilotInspection } from '../src/sonar-pilot-inspection.ts';
import { pilotCaseId } from '../src/store.ts';
import type { PilotPublicationFixture } from '../src/pilot-publication.ts';
import type { Config, RepoConfig, Signal } from '../src/types.ts';

const base = 'a'.repeat(40), candidate = 'b'.repeat(40);
const slug = 'fixture/books', project = 'fixture-books';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const proof = hash('proof'), scenario = { base, binding: hash('policy'), id: 'count-books', expected: '0' };
const before = { ...scenario, sha: base, observed: '1', outcome: 'assertion-failed' as const, evidenceRef: `sha256:${hash('before')}` };
const after = { ...scenario, sha: candidate, observed: '0', outcome: 'passed' as const, evidenceRef: `sha256:${hash('after')}` };
const vortex = { project, candidate, status: 'passed' as const, diffSha256: hash('diff'), evidenceRef: `sha256:${hash('vortex')}` };

test('settled pilot is no-write; explicit exact approval gates and reconciles the existing publisher', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pilot-publication-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'repo'), stateDir = join(root, 'state'), scanner = join(root, 'scanner');
  await mkdir(path);
  await writeFile(scanner, 'fake scanner');
  const repo: RepoConfig = { path, slug, sonarProject: project, allowedPaths: ['count.ts'], checks: [{ file: 'fixture-check', args: [] }] };
  const pilot = { repo: slug, issue: 3 };
  const pilotConfig: Config = { stateDir, repos: [repo], pilot, publish: false };
  const config: Config = { stateDir, repos: [repo], publish: true, scan: { file: scanner, args: [] }, sonarUrl: 'https://sonar.example' };
  const pilotFile = join(root, 'pilot.json'), configFile = join(root, 'publisher.json');
  await writeFile(pilotFile, JSON.stringify(pilotConfig));
  await writeFile(configFile, JSON.stringify(config));
  const signal: Signal = { ...pilot, id: '3', kind: 'issue', title: 'PRIVATE-ISSUE', detail: 'PRIVATE-DETAIL', evidence: [] };
  let worktree: string | undefined;
  const services: Services = {
    preflightPilot: async () => scenario,
    discover: async () => ({ signals: [signal], errors: [] }),
    history: async () => ({ related: [], merges: [], priorFixes: [] }),
    assess: async () => ({ disposition: 'repair', reason: 'admitted', rootCause: 'wrong count',
      baseline: before, acceptance: { base, scenario: scenario.id, expected: before.expected, observed: before.observed },
      allowedPaths: ['count.ts'], evidence: [`proof:${proof}`] }),
    repair: async (workerConfig, _r, _s, _h, _a, id) => {
      assert.equal(workerConfig.publish, false);
      assert.equal(workerConfig.scan, undefined);
      const checkout = join(stateDir, 'repair', hash(JSON.stringify(slug)).slice(0, 24), `case-${id}-r1`);
      worktree = checkout;
      await mkdir(join(checkout, '.git'), { recursive: true });
      await writeFile(checkout + '.json', JSON.stringify({ phase: 'ready', key: proof, worktree: checkout, sha: candidate, vortex }));
      return { base, sha: candidate, worktree: checkout, vortex };
    },
    verify: async () => ({ passed: true, reason: 'independent checks complete', evidence: ['actual fixture check'], regression: after }),
    publish: async () => assert.fail('pilot invoked publisher'),
  };
  const trace: string[] = [];
  await withSteps((name, outcome, issue) => { trace.push(`${name}:${outcome}:${issue}`); }, () => run(pilotConfig, { once: true, services }));
  // Each executed stage is traced once, in order, bound to the issue; nothing is published or reused.
  assert.deepEqual(trace, ['case-discovery:started:3', 'case-discovery:completed:3', 'case-history:started:3', 'case-history:completed:3',
    'case-assessment:started:3', 'case-assessment:completed:3', 'case-repair-attempt:started:3', 'case-repair-attempt:completed:3',
    'case-verification-attempt:started:3', 'case-verification-attempt:completed:3', 'case-handover:started:3', 'case-handover:completed:3']);
  assert.equal(readPilotOutcome(stateDir, pilot, project).outcome, 'local-inspection-recorded');
  assert.equal('publicationHandoff' in readPilotOutcome(stateDir, pilot, project), false);

  let commands = 0, scans = 0, pushes = 0, posts = 0;
  let revoked = false, revokeAtGate = false, pending = true, branch: string | undefined, pr: object | undefined;
  const fixture: PilotPublicationFixture = {
    assertPilotBinding: async (workerConfig, _repo, spec, paths) => {
      assert.equal(workerConfig.publish, false);
      assert.deepEqual(spec, scenario);
      assert.deepEqual(paths, ['count.ts']);
      if (revoked) throw new Error('PRIVATE-POLICY');
    },
    capabilities: {
      env: { GH_TOKEN: 'fixture-github', SONAR_TOKEN: 'fixture-sonar' },
      syncDirectory: async () => {},
      command: async (file, args, cwd) => {
        commands++;
        if (file === scanner) {
          scans++;
          assert.equal(cwd, worktree);
          const key = '-Dsonar.scanner.metadataFilePath=';
          await writeFile(args.find(arg => arg.startsWith(key))!.slice(key.length), `projectKey=${project}\nserverUrl=https://sonar.example\nceTaskId=fixture-task\n`);
          return '';
        }
        if (file === 'git') {
          assert.equal(cwd, worktree);
          if (args.includes('--show-toplevel')) return cwd;
          if (args.includes('rev-parse')) return candidate;
          if (args.includes('merge-base')) return base;
          if (args.includes('--name-only')) return 'count.ts\0';
          if (args.includes('push')) {
            pushes++;
            const [head, ref] = args.at(-1)!.split(':');
            assert.equal(head, candidate);
            branch = ref!.slice('refs/heads/'.length);
          } else assert.ok(args.includes('status') || args.includes('--check'));
          return '';
        }
        assert.equal(file, 'gh');
        const method = args[4], endpoint = args[5]!;
        const json = JSON.stringify;
        if (endpoint === 'user') return json({ id: 42, type: 'Bot', login: 'fixture[bot]' });
        if (endpoint === `repos/${slug}`) return json({ full_name: slug, default_branch: 'main', permissions: { push: true } });
        if (endpoint.includes('/git/matching-refs/heads/')) {
          const ref = decodeURIComponent(endpoint.split('/heads/')[1]!);
          const revision = ref === 'main' ? base : ref === branch ? candidate : undefined;
          return json(revision ? [{ ref: `refs/heads/${ref}`, object: { type: 'commit', sha: revision } }] : []);
        }
        if (endpoint.includes('/pulls?')) return json(pr ? [pr] : []);
        assert.equal(endpoint, `repos/${slug}/pulls`);
        assert.equal(method, 'POST');
        posts++;
        const body = args.find(arg => arg.startsWith('body='))!.slice(5);
        pr = { body, base: { ref: 'main' }, head: { ref: branch, repo: { full_name: slug }, sha: candidate },
          user: { id: 42 }, state: 'open', draft: false, html_url: `https://github.com/${slug}/pull/1` };
        throw new Error('Fixture lost response after accepting POST');
      },
      fetch: async url => {
        const path = new URL(String(url)).pathname;
        if (path === '/api/ce/task') return Response.json({ task: { id: 'fixture-task', componentKey: project,
          status: pending ? 'PENDING' : 'SUCCESS', analysisId: 'analysis' } });
        if (path === '/api/project_analyses/search') return Response.json({ analyses: [{ key: 'analysis', revision: candidate }] });
        assert.equal(path, '/api/qualitygates/project_status');
        if (revokeAtGate) { revoked = true; revokeAtGate = false; }
        return Response.json({ projectStatus: { status: 'OK', conditions: [{ status: 'OK' }] } });
      },
    },
  };
  async function request(head = candidate) {
    let line = '';
    await main(['pilot-publish', '--pilot-config', pilotFile, '--config', configFile, '--base', base, '--candidate', head],
      { pilotPublicationFixture: fixture, print: value => { line = value; } });
    assert.doesNotMatch(line, /PRIVATE-|fixture-task|worktree|github\.com|wrong count/);
    const { time, ...result } = JSON.parse(line);
    assert.equal(new Date(time).toISOString(), time);
    return result;
  }
  assert.equal((await request('c'.repeat(40))).status, 'blocked');
  assert.equal(commands, 0);
  assert.equal((await request()).status, 'waiting');
  assert.equal(pushes, 0);
  pending = false;
  revokeAtGate = true;
  assert.equal((await request()).reason, 'authority-changed');
  assert.equal(pushes, 0);
  revoked = false;
  assert.equal((await request()).status, 'blocked'); // POST took effect but its reply was lost.
  const recovered = await request();
  assert.equal(recovered.status, 'published');
  assert.equal(recovered.pullRequest, 1);
  const callsAfterRecovery = commands;
  assert.deepEqual(await request(), recovered);
  assert.equal(commands, callsAfterRecovery);
  // A direct replay reuses the receipt: gates are confirmed, but no publisher or GitHub step is attempted.
  const replay: string[] = [];
  const replayed = await withSteps((name, outcome) => { replay.push(`${name}:${outcome}`); },
    () => publishPilot(pilotConfig, config, { base, candidate }, { assertConfig: async () => {}, fixture }));
  assert.equal(replayed.status, 'published');
  assert.deepEqual(replay, ['pilot-publication-scope:confirmed', 'pilot-publication-approval:confirmed', 'pilot-publication-lease:confirmed',
    'pilot-publication-authority:confirmed', 'pilot-publication-receipt:skipped']);
  assert.equal(commands, callsAfterRecovery);
  assert.deepEqual([scans, pushes, posts], [1, 1, 1]);
  const report = readPilotOutcome(stateDir, pilot, project);
  assert.equal(report.outcome, 'local-inspection-recorded');
  assert.deepEqual('publicationHandoff' in report && report.publicationHandoff, { status: 'published', base, candidate, pullRequest: 1 });
  const linked = linkedPilotInspection(stateDir, project, { repository: slug, issue: pilot.issue, caseId: pilotCaseId(slug, pilot.issue), base });
  assert.deepEqual('publication' in linked && linked.publication, { status: 'published', base, candidate, pullRequest: 1 });
});
