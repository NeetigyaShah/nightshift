// The one command: asks for what is missing, checks every connection, then works through the fork's issues.
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { importIssues } from '../scripts/import-issues.ts';
import { autopilotGitHub, sonarFindings } from './autopilot-github.ts';
import { cleanEnv, detectCommands, git, gitAuth, runProgram, sandboxedTests, signedInTirion, vortexEnv, type Commands, type Vortex } from './autopilot-host.ts';
import { readCases, reportLines, runAutopilot } from './autopilot.ts';
import { githubRest, type GitHubRest } from './github-rest.ts';
import { record } from './issue-triage-config.ts';

const slugPattern = /^[a-z\d][a-z\d-]{0,38}\/(?!\.{1,2}$)[a-z\d_.-]{1,100}$/i;
type Sonar = { cloud: 'eu' | 'us'; organization: string; project: string };
type Fork = { repo: string; sonar?: Sonar | false; vortex?: boolean; copied?: number; commands?: Commands };
type Secrets = { github?: string; sonar?: string };
export type Prompt = { ask(question: string, fallback?: string): Promise<string>; hidden(question: string): Promise<string>; say(line: string): void };

const privateDirectory = join(homedir(), '.config', 'nightcrew');
const secretsFile = join(privateDirectory, 'secrets.json'), lastFile = join(privateDirectory, 'last-fork.json');
const readJson = async <T>(path: string, empty: T): Promise<T> => {
  try { return JSON.parse(await readFile(path, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty; throw error; }
};
const writePrivate = (path: string, value: object) => writeFile(path, JSON.stringify(value, null, 1), { mode: 0o600 });

/** Accepts OWNER/REPO or a GitHub address. */
export function parseFork(value: string): string {
  const slug = value.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '').replace(/(\.git)?\/?$/, '');
  if (!slugPattern.test(slug)) throw new Error('Write the fork as OWNER/REPO, for example NeetigyaShah/prettier');
  return slug;
}

export async function chooseFork(api: GitHubRest, prompt: Prompt): Promise<string> {
  const rows = await api('/user/repos?affiliation=owner&sort=pushed&per_page=100');
  const forks = (Array.isArray(rows) ? rows.map(record) : []).filter(row => row?.fork === true && row.archived !== true).map(row => String(row!.full_name));
  prompt.say(forks.length ? 'Your forks:' : 'This token shows no forks.');
  forks.slice(0, 30).forEach((name, index) => prompt.say(`  ${index + 1}. ${name}`));
  const answer = await prompt.ask('Which fork? Type its number or OWNER/REPO', forks.length ? '1' : undefined);
  return parseFork(/^\d+$/.test(answer) ? forks[Number(answer) - 1] ?? '' : answer);
}

/** Work is allowed only in a repository the token's owner owns. */
export async function describeFork(api: GitHubRest, repo: string) {
  const user = record(await api('/user')), info = record(await api(`/repos/${repo}`));
  const owner = record(info?.owner), parent = record(info?.parent);
  if (!user || !info || !Number.isSafeInteger(user.id) || owner?.id !== user.id) throw new Error(`${repo} is not owned by the account this token belongs to`);
  if (info.archived === true) throw new Error(`${repo} is archived`);
  if (info.has_issues !== true) throw new Error(`Issues are off. Turn them on at github.com/${repo}/settings (Features > Issues), then run this again`);
  if (typeof info.default_branch !== 'string' || !/^[\w./-]{1,200}$/.test(info.default_branch) || info.default_branch.startsWith('-')) throw new Error('Unexpected default branch name');
  return { repo: String(info.full_name), ownerId: Number(user.id), login: String(user.login), branch: info.default_branch,
    source: info.fork === true && typeof parent?.full_name === 'string' && slugPattern.test(parent.full_name) ? parent.full_name : undefined };
}

const sonarHost = (cloud: 'eu' | 'us') => cloud === 'us' ? 'https://sonarqube.us' : 'https://sonarcloud.io';
/** Returns undefined when connected, otherwise what is wrong in plain words. */
export async function checkSonar(sonar: Sonar, token: string, fetcher: typeof fetch = fetch): Promise<'token' | 'project' | undefined> {
  const get = async (path: string) => {
    const response = await fetcher(sonarHost(sonar.cloud) + path, { redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { authorization: `Bearer ${token}` } });
    if (response.status >= 500) throw new Error('SonarQube is unavailable; try again later');
    return response.ok ? record(await response.json()) : (await response.body?.cancel(), undefined);
  };
  if ((await get('/api/authentication/validate'))?.valid !== true) return 'token';
  return await get(`/api/components/show?component=${encodeURIComponent(sonar.project)}`) ? undefined : 'project';
}

export async function connectSonar(prompt: Prompt, fork: { repo: string; login: string }, saved: { sonar?: Sonar; token?: string }, fetcher: typeof fetch = fetch): Promise<{ sonar: Sonar; token: string } | undefined> {
  let token = saved.token, sonar = saved.sonar;
  if (!token) {
    prompt.say('SonarQube Cloud: create a token at sonarcloud.io/account/security');
    token = await prompt.hidden('Paste the SonarQube token (hidden), or press Enter to skip');
    if (!token) return undefined;
  }
  if (!sonar) {
    const cloud = (await prompt.ask('SonarQube Cloud region, eu or us', 'eu')).toLowerCase() === 'us' ? 'us' : 'eu';
    const organization = await prompt.ask('SonarQube organization key', fork.login.toLowerCase());
    sonar = { cloud, organization, project: await prompt.ask('SonarQube project key', fork.repo.replace('/', '_')) };
  }
  for (;;) {
    const problem = await checkSonar(sonar, token, fetcher);
    if (!problem) return { sonar, token };
    if (problem === 'token') {
      token = await prompt.hidden('SonarQube refused that token. Paste another (hidden), or press Enter to skip');
      if (!token) return undefined;
      continue;
    }
    prompt.say(`SonarQube has no project "${sonar.project}" yet. Open ${sonarHost(sonar.cloud)}/projects/create, pick ${fork.repo}, and leave automatic analysis on.`);
    const answer = await prompt.ask('Press Enter when it is there, type a different project key, or type skip', sonar.project);
    if (answer.toLowerCase() === 'skip') return undefined;
    sonar = { ...sonar, project: answer };
  }
}

export async function chooseTirionLogin(prompt: Prompt): Promise<string[]> {
  prompt.say('link (default): Copy the link Tirion shows into a browser on this computer, even if you are running in WSL.');
  prompt.say('open: Let Tirion open your default browser for you.');
  prompt.say('device (ChatGPT only): Follow Tirion’s instructions to enter a code on another device.');
  prompt.say('Keep sign-in links and codes private. Do not share them.');
  const args = ['auth', 'login', '--setup'];
  for (;;) {
    switch ((await prompt.ask('How do you want to sign in? link, open, or device', 'link')).trim().toLowerCase()) {
      case '':
      case 'link': return [...args, '--no-browser'];
      case 'open': return args;
      case 'device': return [...args, '--device', '--no-browser'];
      default: prompt.say('Please choose link, open, or device.');
    }
  }
}

async function terminal(): Promise<Prompt & { close(): void; pause<T>(work: () => Promise<T>): Promise<T> }> {
  let muted = false;
  const output = new Writable({ write(chunk, _encoding, done) { if (!muted) process.stdout.write(chunk); done(); } });
  const open = () => {
    const created = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY === true });
    created.on('SIGINT', () => { process.stdout.write('\nStopped. Your answers so far are saved.\n'); process.exit(130); });
    return created;
  };
  let lines = open();
  return {
    say: line => { console.log(line); },
    async ask(question, fallback) { return (await lines.question(`${question}${fallback ? ` [${fallback}]` : ''}: `)).trim() || fallback || ''; },
    async hidden(question) {
      process.stdout.write(`${question}: `); muted = true;
      try { return (await lines.question('')).trim(); } finally { muted = false; process.stdout.write('\n'); }
    },
    close() { lines.close(); },
    // The sign-in program needs the keyboard to itself.
    async pause(work) { lines.close(); try { return await work(); } finally { lines = open(); } },
  };
}
const interactive = (file: string, args: string[]) => new Promise<number>((resolve, reject) => {
  spawn(file, args, { stdio: 'inherit', env: cleanEnv({ ...(process.env.BROWSER ? { BROWSER: process.env.BROWSER } : {}) }) }).on('error', reject).on('close', code => resolve(code ?? 1));
});

async function start(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { hours: { type: 'string', default: '6' }, issues: { type: 'string' },
    parallel: { type: 'string', default: '2' }, change: { type: 'boolean', default: false }, status: { type: 'boolean', default: false } } });
  const hours = Number(values.hours), parallel = Number(values.parallel);
  if (!(hours > 0 && hours <= 72)) throw new Error('--hours must be between 0 and 72');
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 6) throw new Error('--parallel must be 1 to 6');
  if (positionals.length > 1) throw new Error('Give one fork, as OWNER/REPO');
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
  const placeOf = (repo: string) => join(homedir(), '.local', 'share', 'nightcrew', 'forks', repo.toLowerCase().replace('/', '--'));
  const last = await readJson<{ repo?: string }>(lastFile, {});
  const named = positionals[0] ? parseFork(positionals[0]) : values.change ? undefined : last.repo && parseFork(last.repo);
  if (values.status) {
    if (!named) throw new Error('No fork has been set up yet');
    console.log([`Fork: ${named}`, ...reportLines(await readCases(join(placeOf(named), 'state')))].join('\n'));
    return;
  }
  if (process.platform !== 'linux') throw new Error('NightCrew runs inside Linux or WSL. On Windows use start.ps1');
  const prompt = await terminal();
  try {
    const secrets = await readJson<Secrets>(secretsFile, {});
    prompt.say('\n1 of 5  GitHub');
    let api: GitHubRest | undefined;
    if (values.change) secrets.github = undefined;
    while (!api) {
      if (!secrets.github) {
        prompt.say('Create a fine-grained token at github.com/settings/personal-access-tokens/new for only your fork.\nAllow Contents, Issues and Pull requests: read and write; Checks (if listed) and Metadata: read.');
        secrets.github = await prompt.hidden('Paste the GitHub token (hidden)');
      }
      try { const client = githubRest(secrets.github); await client('/user'); api = client; }
      catch (error) {
        if (error instanceof Error && !/401|fine-grained/.test(error.message)) throw error;
        prompt.say('GitHub did not accept that token.'); secrets.github = undefined;
      }
    }
    await writePrivate(secretsFile, secrets);
    const token = secrets.github!;
    const fork = await describeFork(api, named ?? await chooseFork(api, prompt));
    const place = placeOf(fork.repo), clone = join(place, 'repo'), state = join(place, 'state'), settingsFile = join(place, 'settings.json');
    await mkdir(state, { recursive: true, mode: 0o700 });
    await writePrivate(lastFile, { repo: fork.repo });
    const saved = await readJson<Fork>(settingsFile, { repo: fork.repo });
    if (values.change) saved.sonar = undefined;
    prompt.say(`Connected as ${fork.login}. Working only on ${fork.repo}.`);

    prompt.say('\n2 of 5  Tirion');
    const binary = (await runProgram('sh', ['-c', 'readlink -f "$(command -v tirion)"'])).output.trim();
    if (!binary) throw new Error('Tirion is not installed; run start.sh');
    const probe = () => signedInTirion(binary, { privateDirectory })({ mode: 'ask', cwd: state, timeoutMinutes: 2, prompt: 'Set ready to true. Use no tools.',
      schema: { type: 'object', additionalProperties: false, required: ['ready'], properties: { ready: { type: 'boolean' } } } });
    let reply = await probe();
    while (!reply.completed) {
      prompt.say('Tirion needs you to sign in. Choose your provider and follow its page.');
      const loginArgs = await chooseTirionLogin(prompt);
      await prompt.pause(() => interactive(binary, loginArgs)).catch(() => { throw new Error('Could not run Tirion sign-in'); });
      reply = await probe();
      if (!reply.completed && (await prompt.ask('Tirion still did not answer. Sign in again? y or n', 'y')).toLowerCase() !== 'y') throw new Error('Tirion is not signed in. "tirion doctor --probe" shows why');
    }
    prompt.say('Tirion is signed in and answering.');

    prompt.say('\n3 of 5  SonarQube');
    let vortex: Vortex | undefined;
    if (saved.sonar !== false) {
      const connected = await connectSonar(prompt, fork, { sonar: saved.sonar, token: secrets.sonar });
      saved.sonar = connected?.sonar ?? false;
      secrets.sonar = connected?.token ?? secrets.sonar;
      await writePrivate(secretsFile, secrets); await writePrivate(settingsFile, saved);
    }
    if (saved.sonar) prompt.say(`SonarQube project ${saved.sonar.project} is connected.`);
    else prompt.say('SonarQube is skipped, so every pull request will stay a draft. Run again with --change to connect it.');

    prompt.say('\n4 of 5  Code');
    const auth = gitAuth(token);
    if (!await access(join(clone, '.git')).then(() => true, () => false)) {
      prompt.say('Downloading the fork...');
      await git(place, ['clone', '--quiet', '--single-branch', '--branch', fork.branch, `https://github.com/${fork.repo}.git`, clone], { env: auth, timeoutMs: 30 * 60_000 });
    } else {
      await git(clone, ['fetch', '--quiet', 'origin', fork.branch], { env: auth, timeoutMs: 15 * 60_000 });
      await git(clone, ['reset', '--hard', '--quiet', 'FETCH_HEAD']);
    }
    const commands = saved.commands ?? await detectCommands(clone);
    prompt.say('Installing its packages...');
    const installed = await runProgram(commands.install[0]!, commands.install.slice(1), { cwd: clone, merge: true, timeoutMs: 20 * 60_000, env: cleanEnv({ CI: 'true', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' }) });
    if (installed.code !== 0) throw new Error(`Installing the fork's packages failed:\n${installed.output.slice(-1500)}`);
    if (saved.sonar && secrets.sonar) {
      const candidate: Vortex = { token: secrets.sonar, ...saved.sonar };
      const status = await runProgram(binary, ['vortex', 'status', '--json'], { cwd: clone, env: cleanEnv(vortexEnv(candidate)) });
      if (status.code === 0) vortex = candidate;
      prompt.say(vortex ? 'Vortex is ready: Tirion checks each fix with SonarQube before a pull request exists.'
        : 'Vortex is not available on this SonarQube account, so fixes are checked by SonarQube on the pull request instead.');
    }

    prompt.say('\n5 of 5  Issues');
    if (fork.source && (values.issues !== undefined || saved.copied === undefined)) {
      const answer = values.issues ?? await prompt.ask(`How many recent issues should be copied from ${fork.source}? 0 for none`, '25');
      const limit = Number(answer);
      if (!Number.isInteger(limit) || limit < 0 || limit > 2000) throw new Error('The number of issues must be 0 to 2000');
      if (limit) await importIssues(api, { source: fork.source, target: fork.repo } as Parameters<typeof importIssues>[1], { limit, apply: true, log: prompt.say });
      saved.copied = limit;
      await writePrivate(settingsFile, saved);
    }
    prompt.close(); // Ctrl+C now stops the run itself.

    const stop = new AbortController();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { if (stop.signal.aborted) process.exit(130); console.log('\nStopping. Run the same command to continue.'); stop.abort(); });
    console.log(`\nStarted for ${hours} hours. Ctrl+C stops safely; the same command continues.\n`);
    const gitDirectory = join(clone, '.git'), sonar = saved.sonar;
    const cases = await runAutopilot({ repo: fork.repo, ownerId: fork.ownerId, defaultBranch: fork.branch, clone, state, commands, hours, concurrency: parallel, token,
      vortex: !!vortex, signal: stop.signal, github: autopilotGitHub(fork.repo, token), tests: sandboxedTests(gitDirectory),
      tirion: signedInTirion(binary, { gitDirectory, privateDirectory, vortex }),
      ...(sonar && secrets.sonar ? { findings: (pull: number) => sonarFindings({ host: sonarHost(sonar.cloud), project: sonar.project, token: secrets.sonar! }, pull) } : {}) });
    console.log(`\n${reportLines(cases).join('\n')}\nFull timed log: ${join(state, 'runs')}`);
  } finally { prompt.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start(process.argv.slice(2)).catch(error => { console.error(`Stopped: ${error instanceof Error ? error.message : 'unknown error'}`); process.exitCode = 1; });
}
