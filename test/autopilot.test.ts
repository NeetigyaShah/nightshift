import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { autopilotGitHub, type AutopilotGitHub, type Issue, type SonarGate } from '../src/autopilot-github.ts';
import { cleanEnv, detectCommands, sandboxArgs, tirionArgs, type TestRunner, type TirionTask } from '../src/autopilot-host.ts';
import { runAutopilot, testFolders, type Options } from '../src/autopilot.ts';
import { chooseFork, chooseTirionLogin, connectSonar, describeFork, parseFork, type Prompt } from '../src/start.ts';

const broken = 'export const add = (a, b) => a - b;\n', fixed = 'export const add = (a, b) => a + b;\n';
const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const goodFix = (cwd: string) => {
  writeFileSync(join(cwd, 'src/add.js'), fixed);
  mkdirSync(join(cwd, 'test'), { recursive: true });
  writeFileSync(join(cwd, 'test/add.test.js'), 'needs a + b\n');
};

function fixture(t: TestContext, options: { issues?: Issue[]; build?: (cwd: string, round: number, task: TirionTask) => void; gate?: SonarGate; review?: boolean[];
  triage?: Record<string, unknown>; suite?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nightcrew-auto-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const remote = join(root, 'remote.git'), clone = join(root, 'repo');
  mkdirSync(remote); mkdirSync(join(clone, 'src'), { recursive: true });
  run(remote, 'init', '--bare', '-q'); run(clone, 'init', '-q', '-b', 'main'); run(clone, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(clone, 'src/add.js'), broken);
  run(clone, 'add', '.'); run(clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
  const seen = { labels: [] as [number, string[]][], comments: [] as string[], pulls: [] as { branch: string; body: string }[], ready: [] as number[], builds: 0, lines: [] as string[], prompts: [] as TirionTask[], gate: options.gate ?? 'passed' as SonarGate };
  let head = '', draft = true, reviews = 0;
  const issues = options.issues ?? [{ number: 1, title: 'add is wrong, ask @someone', body: 'add(1, 2) returns -1', labels: [], authorId: 7 }];
  const github: AutopilotGitHub = {
    issues: async () => issues, labels: async () => ['area: math'], createLabel: async () => {},
    addLabels: async (issue, labels) => { seen.labels.push([issue, labels]); }, comment: async (_issue, body) => { seen.comments.push(body); },
    openPull: async ({ branch, body, title }) => { assert.doesNotMatch(title, /@\w/); seen.pulls.push({ branch, body }); return { number: 50, url: 'https://example.test/50' }; },
    updatePull: async () => {}, markReady: async number => { draft = false; seen.ready.push(number); },
    pullState: async () => { head = run(remote, 'rev-parse', 'refs/heads/nightcrew/issue-1'); return { open: true, head, draft }; },
    sonarGate: async () => seen.gate,
  };
  // The stand-in test "passes" exactly when the source is right for the test that is present.
  const tests: TestRunner = async (cwd, command) => {
    if (command[0] === 'suite') return { code: options.suite ?? 0, output: '', timedOut: false };
    const source = readFileSync(join(cwd, 'src/add.js'), 'utf8'), wanted = readFileSync(join(cwd, 'test/add.test.js'), 'utf8');
    return { code: wanted.includes('a + b') && !source.includes('a + b') ? 1 : 0, output: 'result', timedOut: false };
  };
  const settings: Options = { repo: 'me/fork', ownerId: 7, defaultBranch: 'main', clone, state: join(root, 'state'), commands: { install: ['x'], test: ['test'], suite: ['suite'] },
    hours: 1, once: true, pollMs: 5, pushUrl: remote, token: 'github_pat_fixture', vortex: false, github, tests, log: line => seen.lines.push(line),
    findings: async () => [{ rule: 'javascript:S1', path: 'src/add.js', message: 'Tidy this' }],
    tirion: async task => {
      seen.prompts.push(task);
      if (task.mode === 'build') { (options.build ?? goodFix)(task.cwd, ++seen.builds, task); return { completed: true, output: { rootCause: 'Wrong sign, thanks @someone', change: 'Use plus' } }; }
      if (task.prompt.startsWith('You are an independent reviewer')) return { completed: true, output: { approved: options.review?.[reviews++] ?? true, reason: 'checked', problems: [] } };
      return { completed: true, output: { type: 'bug', areas: ['area: math'], fixable: true, reason: 'Subtracts', duplicateOf: 0, evidence: [{ path: 'src/add.js', quote: 'add = (a, b) => a - b' }], ...options.triage } };
    } };
  return { root, remote, clone, seen, settings, go: () => runAutopilot(settings) };
}

test('labels, fixes, proves and publishes an issue, then marks it ready only after SonarQube passes', async t => {
  const { go, seen, remote, clone } = fixture(t, { gate: 'waiting' });
  const [item] = await go();
  assert.equal(item?.status, 'gate');
  assert.deepEqual(seen.ready, []);
  assert.deepEqual(seen.labels, [[1, ['bug', 'area: math']]]);
  assert.equal(seen.pulls[0]?.branch, 'nightcrew/issue-1');
  assert.match(seen.pulls[0]!.body, /^Fixes #1\n[\s\S]*new test fails on the original code/);
  assert.doesNotMatch(seen.pulls[0]!.body, /@someone/);
  assert.equal(run(remote, 'show', 'nightcrew/issue-1:src/add.js'), fixed.trim());
  assert.equal(run(clone, 'status', '--porcelain'), '');
  seen.gate = 'passed';
  const [again] = await go();
  assert.equal(again?.status, 'ready');
  assert.deepEqual([seen.ready, seen.builds, seen.pulls.length], [[50], 1, 1]);
});

test('never works on an issue someone else opened or one on hold', async t => {
  const { go, seen } = fixture(t, { issues: [{ number: 1, title: 'x', body: '', labels: [], authorId: 8 }, { number: 2, title: 'y', body: '', labels: ['nightcrew: hold'], authorId: 7 }] });
  await go();
  assert.deepEqual([seen.prompts.length, seen.labels.length, seen.pulls.length], [0, 0, 0]);
});

test('sends a test that proves nothing back, then accepts the corrected one', async t => {
  const { go, seen } = fixture(t, { build: (cwd, round) => { goodFix(cwd); if (round === 1) writeFileSync(join(cwd, 'test/add.test.js'), 'nothing\n'); } });
  assert.equal((await go())[0]?.status, 'ready');
  assert.equal(seen.builds, 2);
  assert.match(seen.prompts.filter(task => task.mode === 'build')[1]!.prompt, /does not prove anything/);
});

for (const [name, build] of [
  ['a protected file', (cwd: string) => { goodFix(cwd); mkdirSync(join(cwd, '.github'), { recursive: true }); writeFileSync(join(cwd, '.github/ci.yml'), 'x'); }],
  ['a missing test', (cwd: string) => { writeFileSync(join(cwd, 'src/add.js'), fixed); }],
  ['a leaked token', (cwd: string) => { goodFix(cwd); writeFileSync(join(cwd, 'src/key.js'), 'export default "github_pat_fixture"'); }],
] as const) test(`never publishes ${name}`, async t => {
  const { go, seen, remote } = fixture(t, { build });
  assert.equal((await go())[0]?.status, 'held');
  assert.deepEqual([seen.pulls.length, run(remote, 'for-each-ref')], [0, '']);
});

test('a rejected review blocks publication after three tries', async t => {
  const { go, seen } = fixture(t, { review: [false, false, false] });
  assert.equal((await go())[0]?.status, 'held');
  assert.deepEqual([seen.builds, seen.pulls.length], [3, 0]);
});

test('says so when the original test suite already fails instead of claiming it passes', async t => {
  const { go, seen } = fixture(t, { suite: 1 });
  await go();
  assert.match(seen.pulls[0]!.body, /already failed on the original code/);
  assert.doesNotMatch(seen.pulls[0]!.body, /full test suite passes/);
});

test('repairs SonarQube findings on the same pull request without rewriting the branch', async t => {
  const { go, seen, remote } = fixture(t, { gate: 'waiting', build: (cwd, round) => { goodFix(cwd); seen.gate = 'waiting'; if (round === 2) writeFileSync(join(cwd, 'src/add.js'), `// tidy\n${fixed}`); } });
  await go();
  const first = run(remote, 'rev-parse', 'nightcrew/issue-1');
  seen.gate = 'failed';
  await go();
  assert.match(seen.prompts.filter(task => task.mode === 'build')[1]!.prompt, /javascript:S1/);
  assert.equal(run(remote, 'rev-parse', 'nightcrew/issue-1^'), first);
  assert.equal(seen.pulls.length, 1);
  seen.gate = 'passed';
  assert.equal((await go())[0]?.status, 'ready');
});

test('only labels when no quote supports the answer, and links duplicates without closing', async t => {
  const unsupported = fixture(t, { triage: { evidence: [{ path: 'src/add.js', quote: 'this is not in the file' }] } });
  assert.equal((await unsupported.go())[0]?.status, 'report');
  assert.deepEqual([unsupported.seen.labels, unsupported.seen.builds], [[], 0]);
  const issues = [1, 2].map(number => ({ number, title: `add ${number}`, body: '', labels: [], authorId: 7 }));
  const duplicate = fixture(t, { issues, triage: { duplicateOf: 1 } });
  const cases = await duplicate.go();
  assert.deepEqual(cases.map(item => item.status), ['ready', 'report']); // An issue can only repeat an older one.
  assert.match(duplicate.seen.comments[0]!, /same problem as #1/);
});

test('an unavailable Tirion keeps the issue and its attempts for later', async t => {
  const { settings, seen, root } = fixture(t);
  const [item] = await runAutopilot({ ...settings, tirion: async () => ({ completed: false }) });
  assert.deepEqual([item?.status, item?.attempts, item?.interruptions], ['new', 0, 1]);
  assert.ok(item!.notBefore! > Date.now());
  assert.equal(seen.pulls.length, 0);
  const lines = readdirSync(join(root, 'state/runs')).flatMap(name => readFileSync(join(root, 'state/runs', name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
  assert.deepEqual(lines.map(line => line.sequence), lines.map((_, index) => index));
});

test('maps changed fixtures and stored results to the test folder', () => {
  assert.deepEqual(testFolders(['src/a.js', 'tests/format/js/x/input.js', 'tests/format/js/x/__snapshots__/format.test.js.snap']), ['tests/format/js/x']);
});

test('keeps tokens out of child programs and closes the network for repository code', () => {
  process.env.GH_TOKEN = 'secret-value';
  try { assert.equal(JSON.stringify(cleanEnv()).includes('secret-value'), false); } finally { delete process.env.GH_TOKEN; }
  const args = sandboxArgs('/w', '/g', ['npm', 'test']);
  assert.ok(args.includes('--unshare-all') && args.includes('--clearenv') && !args.includes('--share-net'));
  const ask = tirionArgs({ mode: 'ask', cwd: '/w', schema: {}, timeoutMinutes: 1 });
  for (const name of ['apply_patch', 'write_file', 'shell']) assert.equal(ask[ask.lastIndexOf(name) - 1], '--deny-tool');
  assert.ok(!ask.some(arg => arg.startsWith('--allow-network')));
});

test('finds how a Yarn and Jest repository installs and tests', async t => {
  const { clone } = fixture(t);
  await assert.rejects(detectCommands(clone), /no package\.json/);
  writeFileSync(join(clone, 'package.json'), JSON.stringify({ devDependencies: { jest: '1' } }));
  writeFileSync(join(clone, '.yarnrc.yml'), 'yarnPath: .yarn/releases/yarn-4.19.0.cjs\n');
  const commands = await detectCommands(clone);
  assert.deepEqual(commands.install.slice(0, 2), ['node', '.yarn/releases/yarn-4.19.0.cjs']);
  assert.deepEqual(commands.test, ['node', 'node_modules/jest/bin/jest.js', '--ci']);
});

test('reads the SonarQube result only from SonarQube', async () => {
  const gate = (runs: object[]) => autopilotGitHub('me/fork', 'x', async () => Response.json({ check_runs: runs })).sonarGate('a');
  const sonar = (conclusion: string | null, status = 'completed') => ({ app: { slug: 'sonarqubecloud' }, status, conclusion });
  assert.equal(await gate([{ app: { slug: 'github-actions' }, name: 'SonarCloud', status: 'completed', conclusion: 'success' }]), 'waiting');
  assert.equal(await gate([sonar(null, 'in_progress')]), 'waiting');
  assert.equal(await gate([sonar('neutral')]), 'failed');
  assert.equal(await gate([sonar('success')]), 'passed');
});

const script = (answers: string[]): Prompt & { said: string[] } => {
  const said: string[] = [];
  return { said, say: line => { said.push(line); }, ask: async (question, fallback) => { said.push(question); return answers.shift() || fallback || ''; }, hidden: async question => { said.push(question); return answers.shift() ?? ''; } };
};
test('Tirion defaults to a copyable link and only opens a browser by request', async () => {
  const login = ['auth', 'login', '--setup'];
  assert.deepEqual(await chooseTirionLogin(script([''])), [...login, '--no-browser']);
  assert.deepEqual(await chooseTirionLogin(script(['link'])), [...login, '--no-browser']);
  assert.deepEqual(await chooseTirionLogin(script(['Open'])), login);
});

test('a mistyped choice cannot add provider flags or prevent ChatGPT device sign-in', async () => {
  const prompt = script(['--local', 'device']);
  assert.deepEqual(await chooseTirionLogin(prompt), ['auth', 'login', '--setup', '--device', '--no-browser']);
  assert.ok(prompt.said.every(line => !line.includes('--local')));
});

test('accepts any fork the user owns and refuses anything else', async () => {
  assert.equal(parseFork('https://github.com/Me/My.Fork.git'), 'Me/My.Fork');
  for (const bad of ['fork', '../../etc', 'me/..', 'me/x/y', 'me/$(id)']) assert.throws(() => parseFork(bad));
  assert.equal(await chooseFork(async () => [{ fork: true, full_name: 'me/a' }, { fork: false, full_name: 'me/own' }, { fork: true, full_name: 'me/b' }], script(['2'])), 'me/b');
  const api = (owner: number, extra = {}) => async (path: string) => path === '/user' ? { id: 7, login: 'me' } :
    { owner: { id: owner }, full_name: 'me/a', has_issues: true, default_branch: 'main', fork: true, parent: { full_name: 'them/a' }, ...extra };
  assert.equal((await describeFork(api(7), 'me/a')).source, 'them/a');
  await assert.rejects(describeFork(api(9), 'them/a'), /not owned/);
  await assert.rejects(describeFork(api(7, { has_issues: false }), 'me/a'), /Issues are off/);
});

test('SonarQube setup retries a bad token, waits for the project and can be skipped', async () => {
  let projects = 0;
  const fetcher = (async (url: string, init: RequestInit) => {
    const good = (init.headers as Record<string, string>).authorization === 'Bearer good';
    if (url.includes('/validate')) return Response.json({ valid: good });
    return projects++ ? Response.json({}) : new Response('{}', { status: 404 });
  }) as typeof fetch;
  const prompt = script(['bad', '', '', '', 'good', '']);
  assert.deepEqual(await connectSonar(prompt, { repo: 'Me/a', login: 'Me' }, {}, fetcher), { token: 'good', sonar: { cloud: 'eu', organization: 'me', project: 'Me_a' } });
  assert.ok(!prompt.said.some(line => /\bbad\b|\bgood\b/.test(line)));
  assert.equal(await connectSonar(script(['']), { repo: 'Me/a', login: 'Me' }, {}, fetcher), undefined);
});
