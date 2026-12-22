import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { publish, type PublisherCapabilities } from '../src/publisher.ts';
import type { Assessment, Config, Repair, RepoConfig, Signal, Verification } from '../src/types.ts';
import { base, digest, finding, fixture, head, path, sha } from './sonar-evidence-fixture.ts';

async function publisherFixture(t: TestContext, personal = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'nightcrew-sonar-publisher-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sonar = fixture();
  const repo: RepoConfig = {
    slug: sonar.scope.repository, path: join(root, 'checkout'), defaultBranch: 'main', sonarProject: sonar.scope.project,
    allowedPaths: [path], checks: [{ file: 'fixture-check', args: [] }],
  };
  const repair: Repair = { base, sha: head, worktree: join(root, 'candidate') };
  const scanner = join(root, 'fixture-scanner');
  await Promise.all([mkdir(repo.path), mkdir(repair.worktree), writeFile(scanner, '')]);
  const sonarUrl = 'https://sonar.example/quality';
  const config: Config = { repos: [repo], stateDir: join(root, 'state'), publish: true, sonarUrl, scan: { file: scanner, args: [] } };
  const target = finding();
  const signal: Signal = {
    id: 'fixture-delivery', kind: 'sonar', repo: repo.slug, base, title: 'Counter returns one too few',
    detail: 'Non-security maintainability finding in the count path', evidence: [target.ref],
    data: { key: target.key, version: target.version },
  };
  const assessment: Assessment = {
    disposition: 'repair', reason: 'Confirmed count regression', rootCause: 'The initial item is not counted', allowedPaths: [path],
    acceptance: { base, scenario: 'Count two items', expected: '2', observed: '1' }, evidence: [`Count assertion failed on ${base}`],
  };
  const verification: Verification = {
    passed: true, reason: 'Independent count assertion and suite passed', evidence: [`Base ${base}: got 1`, `Candidate ${head}: got 2; suite passed`],
  };
  const caseId = 'case-count';
  const caseDigest = createHash('sha256').update(JSON.stringify([repo.slug, caseId])).digest('hex');
  const journal = join(config.stateDir, 'publisher', `${caseDigest}.json`);
  const bot = personal ? { id: 42, login: 'Fork-Owner', type: 'User' } : { id: 42, login: 'fixture[bot]', type: 'Bot' };
  const branch = `nightcrew/${bot.id}/${caseDigest.slice(0, 32)}`;
  sonar.scope.candidate.branch = sonar.after.branch = sonar.evidence.task.branch = sonar.evidence.gate.branch = branch;
  const { taskId, id: analysisId } = sonar.after;
  const analysisUrl = `${sonarUrl}/api/qualitygates/project_status?analysisId=${analysisId}`;
  const prUrl = `https://github.com/${repo.slug}/pull/1`;
  const refs = new Map([['main', base]]);
  const prs: unknown[] = [];
  const counts = { commands: 0, scans: 0, sonarReads: 0, remediation: 0, pushes: 0, prLists: 0, posts: 0 };
  const remote = { revision: head, gate: 'OK', losePRResponse: false, superseded: false, otherOwner: false };
  const token = 'fixture-sonar-token';
  const prefix = `repos/${repo.slug}`;
  const ports: PublisherCapabilities = {
    env: { SONAR_TOKEN: token, ...(personal ? { GH_TOKEN: `github_pat_${'x'.repeat(40)}`, NIGHTCREW_GITHUB_USER_LOGIN: 'Fork-Owner' } :
      { GH_TOKEN: 'fixture-gh-token', NIGHTCREW_GITHUB_BOT_LOGIN: bot.login }) },
    syncDirectory: async () => {}, // The journal itself still uses real local files, fsync and rename.
    command: async (file, args) => {
      counts.commands++;
      if (file === scanner) {
        counts.scans++;
        const metadata = '-Dsonar.scanner.metadataFilePath=';
        const reportArg = args.find(arg => arg.startsWith(metadata));
        assert.ok(reportArg);
        assert.ok(args.includes(`-Dsonar.host.url=${sonarUrl}`));
        assert.ok(args.includes(`-Dsonar.projectKey=${repo.sonarProject}`));
        assert.ok(args.includes(`-Dsonar.branch.name=${branch}`));
        assert.ok(args.includes(`-Dsonar.scm.revision=${head}`));
        await writeFile(reportArg.slice(metadata.length), `projectKey=${repo.sonarProject}\nserverUrl=${sonarUrl}\nceTaskId=${taskId}\n`);
        return '';
      }
      if (file === 'git') {
        const argv = args.slice(4);
        switch (argv.join(' ')) {
          case 'rev-parse --show-toplevel': return repair.worktree;
          case 'rev-parse HEAD': return head;
          case 'status --porcelain=v1 --untracked-files=all': return '';
          case `merge-base ${base} ${head}`: return base;
          case `diff --check ${base}...${head}`: return '';
          case `-c core.quotePath=false diff --name-only --no-ext-diff --no-renames -z ${base}...${head}`: return `${path}\0`;
          case `push --porcelain https://github.com/${repo.slug}.git ${head}:refs/heads/${branch}`:
            counts.pushes++;
            refs.set(branch, head);
            return '';
          default: assert.fail(`Unexpected git fixture command: ${argv.join(' ')}`);
        }
      }
      assert.equal(file, 'gh');
      const [, , , , method, endpoint, ...fields] = args;
      if (method === 'GET') {
        if (personal && endpoint === 'user') return JSON.stringify(remote.otherOwner ? { ...bot, login: 'Someone' } : bot);
        if (!personal && endpoint === 'installation/repositories?per_page=100&page=1') return JSON.stringify({ repositories: [{ full_name: repo.slug }] });
        if (!personal && endpoint === `users/${encodeURIComponent(bot.login)}`) return JSON.stringify(bot);
        if (endpoint === prefix) return JSON.stringify({ full_name: repo.slug, default_branch: 'main', permissions: { push: true } });
        const matching = `${prefix}/git/matching-refs/heads/`;
        if (endpoint.startsWith(matching)) {
          const ref = decodeURIComponent(endpoint.slice(matching.length));
          const revision = refs.get(ref);
          return JSON.stringify(revision ? [{ ref: `refs/heads/${ref}`, object: { type: 'commit', sha: revision } }] : []);
        }
        if (endpoint === `${prefix}/pulls?state=all&head=${encodeURIComponent(`${repo.slug.split('/')[0]}:${branch}`)}&per_page=100&page=1`) {
          counts.prLists++;
          return JSON.stringify(prs);
        }
      }
      assert.equal(method, 'POST');
      assert.equal(endpoint, `${prefix}/pulls`);
      counts.posts++;
      assert.equal(prs.length, 0, 'must not POST an already accepted PR');
      const body = fields.find(field => field.startsWith('body='))?.slice(5);
      assert.ok(body?.includes(`<!-- nightcrew:${caseDigest} -->`));
      assert.ok(fields.includes(`head=${branch}`) && fields.includes('base=main') && fields.includes('draft=false'));
      const pr = { html_url: prUrl, body, user: bot, state: 'open', draft: false,
        head: { ref: branch, sha: refs.get(branch), repo: { full_name: repo.slug } }, base: { ref: 'main' } };
      prs.push(pr);
      if (remote.losePRResponse) throw new Error('Fixture lost the response after accepting the PR');
      return JSON.stringify(pr);
    },
    fetch: async (url, init) => {
      counts.sonarReads++;
      assert.equal(new Headers(init?.headers).get('authorization'), `Basic ${Buffer.from(`${token}:`).toString('base64')}`);
      assert.equal(init?.redirect, 'error');
      const observed = new URL(String(url));
      assert.equal(observed.origin, new URL(sonarUrl).origin);
      switch (observed.pathname) {
        case '/quality/api/ce/task':
          assert.equal(observed.searchParams.get('id'), taskId);
          return Response.json({ task: { id: taskId, componentKey: repo.sonarProject, status: 'SUCCESS', analysisId } });
        case '/quality/api/project_analyses/search':
          assert.equal(observed.searchParams.get('project'), repo.sonarProject);
          assert.equal(observed.searchParams.get('branch'), branch);
          return Response.json({ analyses: [
            ...(remote.superseded ? [{ key: 'analysis-newer', revision: head }] : []),
            { key: analysisId, revision: remote.revision },
          ] });
        case '/quality/api/qualitygates/project_status':
          assert.equal(observed.toString(), analysisUrl);
          return Response.json({ projectStatus: { status: remote.gate, conditions: [{ status: remote.gate }] } });
        default: assert.fail(`Unexpected Sonar fixture route: ${observed.pathname}`);
      }
    },
    remediation: async anchor => {
      counts.remediation++;
      assert.deepEqual(anchor, { caseId, signalId: signal.id, findingKey: target.key, findingVersion: target.version,
        repository: repo.slug, sonarUrl, project: repo.sonarProject, baseBranch: 'main', base, branch, candidate: head, taskId, analysisId });
      return sonar;
    },
  };
  const run = (overrides: Partial<{ ports: PublisherCapabilities; signal: Signal; verification: Verification }> = {}) =>
    publish(config, repo, overrides.signal ?? signal, assessment, caseId, () => {}, repair, overrides.verification ?? verification, overrides.ports ?? ports);
  return { config, sonar, signal, verification, ports, run, counts, remote, prs, prUrl, analysisUrl, journal, branch };
}

test('Sonar repair needs a trusted reader, pinned finding, and exact passing verification before any writes or scan', async t => {
  const f = await publisherFixture(t);
  const cases = [
    [() => f.run({ ports: { ...f.ports, remediation: undefined } }), /trusted Sonar remediation reader/i],
    [() => f.run({ signal: { ...f.signal, data: { key: finding().key } } }), /finding key and version/],
    [() => f.run({ verification: { ...f.verification, passed: false } }), /passing independent verification/i],
    [() => f.run({ verification: { ...f.verification, evidence: [`Base ${base}; stale candidate ${sha('d')}`] } }), /exact distinct candidate and base/],
  ] as const;
  for (const [run, reason] of cases) {
    const result = await run();
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, reason);
  }
  assert.equal(f.counts.commands, 0);
  assert.equal(f.counts.sonarReads, 0);
  assert.equal(f.counts.remediation, 0);
  await assert.rejects(readdir(f.config.stateDir), { code: 'ENOENT' });
});

test('a refused shift patch never reaches the scanner or GitHub writes, including on restart', async t => {
  const f = await publisherFixture(t);
  const ports = { ...f.ports, approveScan: () => false };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await f.run({ ports });
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, /patch approval/);
  }
  assert.equal(f.counts.scans, 0);
  assert.equal(f.counts.pushes, 0);
  assert.equal(f.counts.posts, 0);
});

test('Sonar repair fails closed before push and PR on stale, insufficient, or non-remediating evidence', async t => {
  type Fixture = Awaited<ReturnType<typeof publisherFixture>>;
  const cases: [string, (f: Fixture) => void, RegExp, number][] = [
    ['still present despite green', ({ sonar: { after } }) => {
      after.pages[0] = { ...after.pages[0]!, total: 1, findings: [finding()] };
    }, /finding-still-present/, 1],
    ['authenticated revision is stale', ({ remote }) => { remote.revision = sha('d'); }, /analysis revision mismatch/, 0],
    ['another analysis superseded the candidate scan', ({ remote }) => { remote.superseded = true; }, /analysis was superseded/, 0],
    ['same finding moved under a new key', ({ sonar: { after } }) => {
      after.pages[0] = { ...after.pages[0]!, total: 1, findings: [{ ...finding(), key: 'moved-key', line: 27 }] };
    }, /equivalent-finding/, 1],
    ['green analysis with a suppression', ({ sonar: { evidence } }) => {
      evidence.reviewedDiff.suppression = 'present';
    }, /disallowed-change/, 1],
    ['authenticated gate fails', ({ remote }) => { remote.gate = 'ERROR'; }, /quality gate missing or failed/, 0],
    ['reader has no evidence', ({ ports }) => { ports.remediation = async () => undefined; }, /evidence unavailable/, 0],
    ['green analysis under a changed policy', ({ sonar: { after } }) => { after.policy.profile = digest('d'); }, /policy-changed/, 1],
    ['wrong scan task', ({ sonar: { evidence, after } }) => { evidence.task.id = after.taskId = 'task-stale'; }, /authenticated scan/, 1],
    ['wrong analysis of the same SHA', ({ sonar: { evidence, after } }) => {
      evidence.task.analysisId = evidence.gate.analysisId = after.id = after.pages[0]!.analysisId = 'analysis-stale';
    }, /authenticated scan/, 1],
    ['wrong candidate branch', ({ sonar: { scope, evidence, after } }) => {
      scope.candidate.branch = evidence.task.branch = evidence.gate.branch = after.branch = 'other/branch';
    }, /scope does not match/, 1],
    ['wrong baseline SHA', ({ sonar: { scope, evidence, before } }) => {
      scope.baseline.sha = evidence.current.sha = evidence.reviewedDiff.base = before.sha = sha('d');
    }, /scope does not match/, 1],
    ['wrong candidate SHA', ({ sonar: { scope, evidence, after } }) => {
      scope.candidate.sha = evidence.task.sha = evidence.gate.sha = evidence.reviewedDiff.candidate = after.sha = sha('d');
    }, /scope does not match/, 1],
    ['wrong repository and project', ({ sonar: { scope, evidence, before, after } }) => {
      for (const identity of [scope, before, after, evidence.task, evidence.gate, evidence.current]) {
        identity.repository = 'owner/other';
        identity.project = 'other';
      }
      evidence.reviewedDiff.repository = 'owner/other';
    }, /scope does not match/, 1],
    ['wrong finding key', ({ sonar: { scope, evidence, before } }) => {
      scope.findingKey = evidence.current.finding!.key = before.pages[0]!.findings[0]!.key = 'other-finding';
    }, /scope does not match/, 1],
    ['wrong finding version on both baseline and current', ({ sonar: { evidence, before } }) => {
      evidence.current.finding!.version = before.pages[0]!.findings[0]!.version = digest('d');
    }, /finding version does not match/, 1],
  ];
  for (const [name, alter, reason, reads] of cases) await t.test(name, async st => {
    const f = await publisherFixture(st);
    alter(f);
    const result = await f.run();
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, reason);
    assert.equal(result.analysisUrl, undefined);
    assert.equal(f.counts.scans, 1);
    assert.equal(f.counts.remediation, reads);
    assert.equal(f.counts.pushes, 0);
    assert.equal(f.counts.prLists, 0);
    assert.equal(f.counts.posts, 0);
  });
});

test('Sonar repair reopens the durable journal and reuses a remotely accepted PR after response loss', async t => {
  const f = await publisherFixture(t);
  const prKey = `pr:${f.branch}:main`;
  const scanKey = `scan:${head}:${base}:${f.branch}`;
  const readReceipt = async () => JSON.parse(await readFile(f.journal, 'utf8'));
  f.remote.losePRResponse = true;
  const interrupted = await f.run();
  assert.equal(interrupted.status, 'blocked');
  assert.match(interrupted.reason, /durable reconciliation unavailable/);
  assert.equal(f.prs.length, 1);
  const pending = await readReceipt();
  assert.deepEqual(pending.effects[prKey], { state: 'pending' });
  assert.equal(pending.effects[scanKey].state, 'done');
  assert.equal(pending.effects[scanKey].value.taskId, f.sonar.after.taskId);
  assert.equal(pending.effects[scanKey].value.remediation.analysisId, f.sonar.after.id);
  assert.equal(pending.effects[scanKey].value.remediation.findingVersion, finding().version);

  const resumed = await f.run();
  assert.equal(resumed.status, 'published');
  assert.equal(resumed.url, f.prUrl);
  assert.equal(resumed.analysisUrl, f.analysisUrl);
  assert.deepEqual((await readReceipt()).effects[prKey], { state: 'done', value: f.prs[0] });
  assert.equal(f.prs.length, 1);
  assert.equal(f.counts.posts, 1);
  assert.equal(f.counts.prLists, 2);
  assert.equal(f.counts.pushes, 1);
  assert.equal(f.counts.scans, 1);
  assert.equal(f.counts.sonarReads, 6); // Rechecks authenticated observations, without re-submitting a scan.
  assert.equal(f.counts.remediation, 2);
});

test('the no-publish pilot does not use the reader, scanner, or journal', async t => {
  const f = await publisherFixture(t);
  f.config.pilot = { repo: f.signal.repo, issue: 3 };
  const result = await f.run();
  assert.equal(result.status, 'recorded');
  assert.match(result.reason, /NO PUBLISH/);
  assert.equal(f.counts.commands, 0);
  assert.equal(f.counts.sonarReads, 0);
  assert.equal(f.counts.remediation, 0);
  await assert.rejects(readdir(f.config.stateDir), { code: 'ENOENT' });
});

test('generic repairs still publish with the existing gate and no remediation reader', async t => {
  const f = await publisherFixture(t);
  const result = await f.run({ signal: { ...f.signal, kind: 'issue', data: undefined }, ports: { ...f.ports, remediation: undefined } });
  assert.equal(result.status, 'published');
  assert.equal(result.url, f.prUrl);
  assert.equal(result.analysisUrl, undefined);
  assert.equal(f.counts.scans, 1);
  assert.equal(f.counts.posts, 1);
});

test('a personal token publishes one PR as its owner and refuses another account before pushing', async t => {
  const f = await publisherFixture(t, true);
  f.remote.otherOwner = true;
  const refused = await f.run();
  assert.equal(refused.status, 'blocked');
  assert.match(refused.reason, /identity mismatch/i);
  assert.equal(f.counts.pushes, 0);
  f.remote.otherOwner = false;
  const result = await f.run();
  assert.equal(result.status, 'published', result.reason);
  await f.run();
  assert.equal(f.counts.posts, 1);
});
