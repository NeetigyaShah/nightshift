import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fleetGitHub, type FleetGitHub } from '../src/fleet-github.ts';
import { pilotCaseId } from '../src/store.ts';

const repo = 'owner/repo', issue = 12, pr = 7, botId = 4242, bot = 'nightcrew[bot]';
const head = 'a'.repeat(40), tip = 'b'.repeat(40);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const scope = JSON.stringify([repo, pilotCaseId(repo, issue)]);
const headRef = `nightcrew/${botId}/${digest(scope).slice(0, 32)}`;
const marker = `<!-- nightcrew:${digest(scope)} -->`;
type Obj = Record<string, any>;
interface Fix { s: Obj; gh: FleetGitHub; owner: string; inspect(): Promise<string>; inspectAsOwner(): Promise<string> }

function fixture() {
  const s = {
    repo: { full_name: repo, fork: true, archived: false, default_branch: 'main', permissions: { push: true } } as Obj,
    branch: { name: 'main', commit: { sha: tip } } as Obj,
    user: { login: bot, type: 'Bot', id: botId } as Obj,
    pull: {} as Obj,
    runs: {} as Obj,
    status: {} as Obj,
    pullReads: [] as Obj[],
    list: [{ number: pr }] as unknown,
    raw: new Map<string, Response>(),
    calls: [] as { url: string; method: string; redirect: unknown; auth: string }[],
  };
  const reset = () => {
    s.pull = { number: pr, state: 'open', merged: false, merged_at: null, draft: false, mergeable: true, mergeable_state: 'clean',
      body: `body\n${marker}`, user: { id: botId, login: bot },
      head: { ref: headRef, sha: head, repo: { full_name: repo } }, base: { ref: 'main', repo: { full_name: repo } } };
    s.runs = { total_count: 2, check_runs: [
      { name: 'build', status: 'completed', conclusion: 'success', head_sha: head },
      { name: 'SonarCloud Code Analysis', status: 'completed', conclusion: 'success', head_sha: head }] };
    s.status = { state: 'pending', sha: head, total_count: 0, statuses: [] };
    s.pullReads = [];
  };
  reset();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    s.calls.push({ url: url.href, method: init?.method ?? 'GET', redirect: init?.redirect, auth: String((init?.headers as Obj).authorization) });
    const forced = s.raw.get(url.pathname);
    if (forced) return forced;
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    switch (url.pathname) {
      case `/repos/${repo}`: return json(s.repo);
      case `/repos/${repo}/branches/main`: return json(s.branch);
      case '/users/Fork-Owner':
      case `/users/${encodeURIComponent(bot)}`: return json(s.user);
      case `/repos/${repo}/pulls/${pr}`: return json(s.pullReads.shift() ?? s.pull);
      case `/repos/${repo}/pulls`:
        assert.equal(url.searchParams.get('state'), 'all');
        assert.equal(url.searchParams.get('head'), `owner:${headRef}`);
        assert.equal(url.searchParams.get('per_page'), '2');
        return json(s.list);
      case `/repos/${repo}/commits/${head}/check-runs`: return json(s.runs);
      case `/repos/${repo}/commits/${head}/status`: return json(s.status);
      default: return new Response(null, { status: 404 });
    }
  };
  const env = { GH_TOKEN: 'fixture-token', NIGHTCREW_GITHUB_BOT_LOGIN: bot };
  const gh = fleetGitHub(env, fetcher);
  const owner = 'Fork-Owner';
  const asOwner = fleetGitHub({ GH_TOKEN: `github_pat_${'x'.repeat(40)}`, NIGHTCREW_GITHUB_USER_LOGIN: owner }, fetcher);
  return { s, gh, owner, inspectAsOwner: () => asOwner.inspect(repo, 'main', issue, pr, head), inspect: () => gh.inspect(repo, 'main', issue, pr, head) } satisfies Fix;
}

test('base returns the current default-branch sha for a pushable fork using only authenticated GETs', async () => {
  const f = fixture();
  assert.equal(await f.gh.base(repo, 'main'), tip);
  assert.ok(f.s.calls.every(c => c.method === 'GET' && c.redirect === 'error' && c.auth === 'Bearer fixture-token' && c.url.startsWith('https://api.github.com/')));
});

test('base refuses nonfork, archived, no push, wrong identity, wrong default branch and malformed heads', async () => {
  const cases: [string, (f: Fix) => void][] = [
    ['nonfork', f => { f.s.repo.fork = false; }],
    ['archived', f => { f.s.repo.archived = true; }],
    ['archived unknown', f => { delete f.s.repo.archived; }],
    ['no push', f => { f.s.repo.permissions = { push: false }; }],
    ['identity', f => { f.s.repo.full_name = 'other/repo'; }],
    ['default branch moved', f => { f.s.repo.default_branch = 'trunk'; }],
    ['bad sha', f => { f.s.branch.commit.sha = 'zz'; }],
    ['branch name drift', f => { f.s.branch.name = 'other'; }],
  ];
  for (const [name, mutate] of cases) {
    const f = fixture(); mutate(f);
    await assert.rejects(f.gh.base(repo, 'main'), Error, name);
  }
  await assert.rejects(fixture().gh.base(repo, 'trunk'));
  await assert.rejects(fixture().gh.base('bad slug', 'main'));
});

test('credentials and transport failures throw: missing token, redirect, oversize, bad JSON, upstream error', async () => {
  assert.throws(() => fleetGitHub({}, fetch));
  assert.throws(() => fleetGitHub({ GH_TOKEN: 'bad token\n' }, fetch));
  for (const response of [
    new Response(null, { status: 302, headers: { location: 'https://evil.invalid/' } }),
    new Response(null, { status: 500 }),
    new Response('{', { status: 200 }),
    new Response('[]', { status: 200 }),
    new Response(JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 1) }), { status: 200 }),
  ]) {
    const f = fixture(); f.s.raw.set(`/repos/${repo}`, response);
    await assert.rejects(f.gh.base(repo, 'main'));
  }
  const redirecting: typeof fetch = async (_u, init) => { assert.equal(init?.redirect, 'error'); throw new TypeError('redirect'); };
  await assert.rejects(fleetGitHub({ GH_TOKEN: 'fixture-token' }, redirecting).base(repo, 'main'));
});

test('inspect reports mergeable only for a clean, checked, non-draft bot pull request with passing Sonar', async () => {
  const f = fixture();
  assert.equal(await f.inspect(), 'mergeable');
  assert.ok(f.s.calls.every(c => c.method === 'GET'));
});

test('merged and closed are distinguished and verified', async () => {
  let f = fixture();
  Object.assign(f.s.pull, { state: 'closed', merged: true, merged_at: '2026-12-22T00:00:00Z', merge_commit_sha: tip });
  assert.equal(await f.inspect(), 'merged');
  f = fixture();
  Object.assign(f.s.pull, { state: 'closed' });
  assert.equal(await f.inspect(), 'closed');
  for (const patch of [
    { state: 'closed', merged: true, merged_at: null, merge_commit_sha: tip },
    { state: 'closed', merged: true, merged_at: '2026-12-22T00:00:00Z' },
    { state: 'closed', merged: false, merged_at: '2026-12-22T00:00:00Z' },
    { state: 'open', merged: true },
    { state: 'weird' },
  ]) {
    f = fixture(); Object.assign(f.s.pull, patch);
    await assert.rejects(f.inspect(), Error, JSON.stringify(patch));
  }
});

test('conflicts and unfinished merge computation never look mergeable', async () => {
  let f = fixture(); Object.assign(f.s.pull, { mergeable: false, mergeable_state: 'dirty' });
  assert.equal(await f.inspect(), 'conflict');
  f = fixture(); Object.assign(f.s.pull, { mergeable_state: 'dirty' });
  assert.equal(await f.inspect(), 'conflict');
  for (const patch of [{ mergeable: null, mergeable_state: 'unknown' }, { mergeable_state: 'blocked' }, { mergeable_state: 'behind' },
    { mergeable_state: 'unstable' }, { draft: true }]) {
    f = fixture(); Object.assign(f.s.pull, patch);
    assert.equal(await f.inspect(), 'pending', JSON.stringify(patch));
  }
});

test('pending, failed, missing-Sonar and non-success checks keep the slot', async () => {
  const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion, head_sha: head });
  const scenarios: Obj[][] = [
    [run('build', 'completed', 'success'), run('Sonar', 'in_progress', null)],
    [run('build', 'queued', null), run('Sonar', 'completed', 'success')],
    [run('build', 'completed', 'failure'), run('Sonar', 'completed', 'success')],
    [run('build', 'completed', 'cancelled'), run('Sonar', 'completed', 'success')],
    [run('build', 'completed', 'success'), run('Sonar', 'completed', 'failure')],
    [run('build', 'completed', 'success'), run('Sonar', 'completed', 'neutral')],
    [run('build', 'completed', 'success')],
    [],
  ];
  for (const check_runs of scenarios) {
    const f = fixture(); f.s.runs = { total_count: check_runs.length, check_runs };
    assert.equal(await f.inspect(), 'pending', JSON.stringify(check_runs));
  }
  for (const status of [
    { state: 'pending', sha: head, total_count: 1, statuses: [{ context: 'ci', state: 'pending' }] },
    { state: 'failure', sha: head, total_count: 1, statuses: [{ context: 'ci', state: 'failure' }] },
    { state: 'error', sha: head, total_count: 1, statuses: [{ context: 'ci', state: 'error' }] },
  ]) {
    const f = fixture(); f.s.status = status;
    assert.equal(await f.inspect(), 'pending', JSON.stringify(status));
  }
});

test('Sonar may be reported as a commit status; a stale failure superseded by success is ignored', async () => {
  const f = fixture();
  f.s.runs = { total_count: 1, check_runs: [{ name: 'build', status: 'completed', conclusion: 'success', head_sha: head }] };
  f.s.status = { state: 'success', sha: head, total_count: 2, statuses: [{ context: 'SonarCloud', state: 'success' }, { context: 'SonarCloud', state: 'failure' }] };
  assert.equal(await f.inspect(), 'mergeable');
});

test('identity, marker, repository, branch, base and head drift throw instead of freeing the slot', async () => {
  const patches: [string, (f: Fix) => void][] = [
    ['slug dot segment', f => { f.s.pull.base.repo = { full_name: '../repo' }; }],
    ['foreign author', f => { f.s.pull.user = { id: 1, login: bot }; }],
    ['foreign login', f => { f.s.pull.user = { id: botId, login: 'human' }; }],
    ['no marker', f => { f.s.pull.body = 'plain'; }],
    ['other issue marker', f => { f.s.pull.body = `<!-- nightcrew:${digest('x')} -->`; }],
    ['null body', f => { f.s.pull.body = null; }],
    ['cross-repository head', f => { f.s.pull.head.repo = { full_name: 'fork/repo' }; }],
    ['deleted head repository', f => { f.s.pull.head.repo = null; }],
    ['cross-repository base', f => { f.s.pull.base.repo = { full_name: 'other/repo' }; }],
    ['branch drift', f => { f.s.pull.head.ref = 'feature/other'; }],
    ['base drift', f => { f.s.pull.base.ref = 'release'; }],
    ['head sha drift', f => { f.s.pull.head.sha = 'c'.repeat(40); }],
    ['number drift', f => { f.s.pull.number = 8; }],
    ['bot is human', f => { f.s.user.type = 'User'; }],
    ['bot id changes branch', f => { f.s.user.id = 1; }],
    ['nonfork repository', f => { f.s.repo.fork = false; }],
    ['archived repository', f => { f.s.repo.archived = true; }],
  ];
  for (const [name, mutate] of patches) {
    const f = fixture(); mutate(f);
    await assert.rejects(f.inspect(), Error, name);
  }
  const f = fixture();
  await assert.rejects(f.gh.inspect(repo, 'trunk', issue, pr, head));
  await assert.rejects(f.gh.inspect(repo, 'main', issue + 1, pr, head));
  await assert.rejects(f.gh.inspect(repo, 'main', 0, pr, head));
  await assert.rejects(f.gh.inspect(repo, 'main', issue, 1.5, head));
  await assert.rejects(f.gh.inspect(repo, 'main', issue, pr, 'short'));
  await assert.rejects(fleetGitHub({ GH_TOKEN: 'fixture-token' }, fetch).inspect(repo, 'main', issue, pr, head));
});

test('malformed or truncated check data throws', async () => {
  const bad: [string, (f: Fix) => void][] = [
    ['runs not array', f => { f.s.runs = { total_count: 1, check_runs: {} }; }],
    ['runs truncated', f => { f.s.runs.total_count = 150; }],
    ['runs count mismatch', f => { f.s.runs.total_count = 5; }],
    ['run for another head', f => { f.s.runs.check_runs[0].head_sha = 'c'.repeat(40); }],
    ['run without conclusion', f => { f.s.runs.check_runs[0].conclusion = null; }],
    ['status truncated', f => { f.s.status.total_count = 101; }],
    ['status unknown state', f => { f.s.status.state = 'maybe'; }],
    ['status row malformed', f => { f.s.status = { state: 'success', sha: head, total_count: 1, statuses: [{ context: 1 }] }; }],
    ['merge state missing', f => { delete f.s.pull.mergeable_state; }],
    ['draft flag missing', f => { delete f.s.pull.draft; }],
  ];
  for (const [name, mutate] of bad) {
    const f = fixture(); mutate(f);
    await assert.rejects(f.inspect(), Error, name);
  }
});

test('recover returns the unique verified pull request, including closed and merged ones', async () => {
  let f = fixture();
  assert.equal(await f.gh.recover(repo, 'main', issue, head), pr);
  f = fixture(); f.s.list = [];
  assert.equal(await f.gh.recover(repo, 'main', issue, head), undefined);
  f = fixture(); f.s.pull.state = 'closed';
  assert.equal(await f.gh.recover(repo, 'main', issue, head), pr);
  f = fixture(); Object.assign(f.s.pull, { state: 'closed', merged: true, merged_at: '2026-12-22T00:00:00Z', merge_commit_sha: tip });
  assert.equal(await f.gh.recover(repo, 'main', issue, head), pr);
});

test('recover rejects ambiguous, malformed and unverifiable matches', async () => {
  const bad: [string, (f: Fix) => void][] = [
    ['two matches', f => { f.s.list = [{ number: pr }, { number: 8 }]; }],
    ['not a list', f => { f.s.list = { number: pr }; }],
    ['no number', f => { f.s.list = [{}]; }],
    ['foreign author', f => { f.s.pull.user = { id: 1, login: bot }; }],
    ['no marker', f => { f.s.pull.body = 'x'; }],
    ['head drift', f => { f.s.pull.head.sha = 'c'.repeat(40); }],
    ['base drift', f => { f.s.pull.base.ref = 'release'; }],
    ['cross-repository head', f => { f.s.pull.head.repo = { full_name: 'fork/repo' }; }],
  ];
  for (const [name, mutate] of bad) {
    const f = fixture(); mutate(f);
    await assert.rejects(f.gh.recover(repo, 'main', issue, head), Error, name);
  }
  await assert.rejects(fixture().gh.recover(repo, 'trunk', issue, head));
});

test('a head or merge-state change during the check read is never reported mergeable', async () => {
  let f = fixture();
  f.s.pullReads = [structuredClone(f.s.pull), { ...structuredClone(f.s.pull), head: { ref: headRef, sha: 'c'.repeat(40), repo: { full_name: repo } } }];
  await assert.rejects(f.inspect());
  f = fixture();
  f.s.pullReads = [structuredClone(f.s.pull), { ...structuredClone(f.s.pull), mergeable_state: 'blocked' }];
  assert.equal(await f.inspect(), 'pending');
  f = fixture();
  f.s.pullReads = [structuredClone(f.s.pull), { ...structuredClone(f.s.pull), state: 'closed' }];
  assert.equal(await f.inspect(), 'pending');
});

test('a personal token follows only its owner\'s pull request and refuses a bot account', async () => {
  const f = fixture();
  f.s.user = { login: f.owner, type: 'User', id: botId };
  f.s.pull.user = { login: f.owner, id: botId };
  assert.equal(await f.inspectAsOwner(), 'mergeable');
  f.s.pull.user = { login: 'someone', id: 1 };
  await assert.rejects(f.inspectAsOwner(), /not authored/);
  f.s.user.type = 'Bot';
  await assert.rejects(f.inspectAsOwner(), /identity mismatch/);
});
