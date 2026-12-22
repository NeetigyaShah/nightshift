import { spawn } from 'node:child_process';
import { access, cp, lstat, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type RunResult = { code: number; output: string; timedOut: boolean; errors?: string };
type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number; signal?: AbortSignal };
const keep = 8 * 1024 * 1024;

/** Runs one program without a shell. `merge` adds stderr to the returned output. */
export function runProgram(file: string, args: readonly string[], options: RunOptions & { merge?: boolean } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: options.cwd, env: options.env ?? cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32' });
    let output = '', errors = '', timedOut = false;
    const stop = () => {
      try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* Already gone. */ }
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, options.timeoutMs ?? 120_000);
    options.signal?.addEventListener('abort', stop, { once: true });
    const take = (data: Buffer) => { output = (output + data.toString('utf8')).slice(-keep); };
    child.stdout.on('data', take);
    child.stderr.on('data', data => { if (options.merge) take(data); else errors = (errors + data.toString('utf8')).slice(-2000); });
    child.stdin.on('error', () => { /* The program may finish without reading. */ });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', stop);
      resolve({ code: code ?? 1, output, timedOut, errors });
    });
    if (options.signal?.aborted) stop();
    child.stdin.end(options.stdin ?? '');
  });
}

/** Child programs never inherit the GitHub or SonarQube tokens. */
export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const names = ['HOME', 'PATH', 'LANG', 'TERM', 'USER', 'XDG_RUNTIME_DIR', 'SystemRoot', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TIRION_HOME'];
  return { ...Object.fromEntries(names.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])), ...extra };
}

// Repository content must never be able to start a program through Git.
const safeGit = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'protocol.ext.allow=never'];
export async function git(cwd: string, args: readonly string[], options: { env?: Record<string, string>; timeoutMs?: number; trim?: boolean } = {}) {
  const result = await runProgram('git', [...safeGit, ...args], { cwd, timeoutMs: options.timeoutMs ?? 300_000,
    env: cleanEnv({ GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', ...options.env }) });
  if (result.code !== 0) throw new Error(`git ${args[0]} failed`); // Remote output may hold private details.
  return options.trim === false ? result.output : result.output.trim();
}
export const gitAuth = (token: string) => ({ GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
  GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  GIT_CONFIG_KEY_2: 'http.followRedirects', GIT_CONFIG_VALUE_2: 'false' });

const exists = (path: string) => access(path).then(() => true, () => false);

export type Commands = { install: string[]; test: string[]; suite: string[] };
/** Works out how a Node.js repository installs and tests. `test` receives the changed test folders as extra arguments. */
export async function detectCommands(root: string): Promise<Commands> {
  const file = join(root, 'package.json');
  if (!await exists(file)) throw new Error('This repository has no package.json. Add "commands" to the saved settings to say how to install and test it');
  const pkg = JSON.parse(await readFile(file, 'utf8')) as { packageManager?: string; scripts?: Record<string, string>;
    dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const yarnrc = await readFile(join(root, '.yarnrc.yml'), 'utf8').catch(() => '');
  const yarnPath = /^yarnPath:\s*(\.yarn\/releases\/[\w.-]+\.c?js)\s*$/m.exec(yarnrc)?.[1];
  const install = yarnPath ? ['node', yarnPath, 'install', '--immutable', '--mode=skip-build'] :
    await exists(join(root, 'pnpm-lock.yaml')) ? ['corepack', 'pnpm', 'install', '--frozen-lockfile', '--ignore-scripts'] :
    await exists(join(root, 'yarn.lock')) ? (pkg.packageManager && !/^yarn@1\./.test(pkg.packageManager)
      ? ['corepack', 'yarn', 'install', '--immutable', '--mode=skip-build'] : ['corepack', 'yarn@1.22.22', 'install', '--frozen-lockfile', '--ignore-scripts']) :
    ['npm', await exists(join(root, 'package-lock.json')) ? 'ci' : 'install', '--ignore-scripts', '--no-audit', '--no-fund'];
  if (deps.jest) return { install, test: ['node', 'node_modules/jest/bin/jest.js', '--ci'], suite: ['node', 'node_modules/jest/bin/jest.js', '--ci'] };
  if (deps.vitest) return { install, test: ['node', 'node_modules/vitest/vitest.mjs', 'run'], suite: ['node', 'node_modules/vitest/vitest.mjs', 'run'] };
  if (!pkg.scripts?.test) throw new Error('This repository has no test script, so NightCrew cannot prove a fix');
  return { install, test: ['npm', 'test', '--'], suite: ['npm', 'test'] };
}

/** Runs repository code with no network, no home folder and one writable checkout. */
export function sandboxArgs(worktree: string, gitDirectory: string, command: readonly string[]): string[] {
  const nodeRoot = dirname(dirname(process.execPath)), home = homedir();
  return ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc',
    ...['/bin', '/sbin', '/lib', '/lib64'].flatMap(path => ['--ro-bind-try', path, path]),
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', home,
    '--ro-bind', nodeRoot, nodeRoot, '--ro-bind', gitDirectory, gitDirectory, '--bind', worktree, worktree, '--chdir', worktree,
    '--setenv', 'PATH', `${join(nodeRoot, 'bin')}:/usr/bin:/bin`, '--setenv', 'HOME', home, '--setenv', 'CI', 'true', '--setenv', 'LANG', 'C.UTF-8',
    '--', ...command];
}
export type TestRunner = (worktree: string, command: readonly string[], timeoutMs: number, signal?: AbortSignal) => Promise<RunResult>;
export const sandboxedTests = (gitDirectory: string): TestRunner => async (worktree, command, timeoutMs, signal) =>
  runProgram('bwrap', sandboxArgs(worktree, gitDirectory, command), { timeoutMs, merge: true, signal });

export async function copyDependencies(from: string, to: string) {
  const folder = join(from, 'node_modules');
  if (await exists(folder)) await cp(folder, join(to, 'node_modules'), { recursive: true, verbatimSymlinks: true, mode: 2 /* COPYFILE_FICLONE */ });
}
export async function removeTree(path: string) { await rm(path, { recursive: true, force: true, maxRetries: 3 }); }

export type TirionTask = { mode: 'ask' | 'build'; cwd: string; prompt: string; schema: object; timeoutMinutes: number; signal?: AbortSignal };
export type TirionReply = { output?: Record<string, unknown>; completed: boolean; problem?: string };
export type TirionRunner = (task: TirionTask) => Promise<TirionReply>;

const never = ['browser_*', 'computer_*', 'websearch', 'webfetch', 'github_read', 'mcp__*', 'publish_pr_review', 'delegate*', 'session_message', 'session_create'];
const writes = ['apply_patch', 'write_file', 'notebook_edit', 'checkpoint_restore', 'shell', 'cargo_*', 'write_stdin'];
export function tirionArgs(task: Omit<TirionTask, 'prompt' | 'signal'>, sonarHost?: string): string[] {
  return ['--mode', task.mode, '--access', 'workspace', '--cd', task.cwd, '--prompt', '-', '--format', 'result-json',
    '--output-schema', JSON.stringify(task.schema), '--prompt-permission-mode', 'fail-on-ask', '--shell-sandbox', 'required',
    ...[...never, ...(task.mode === 'ask' ? writes : [])].flatMap(name => ['--deny-tool', name]),
    '--no-subagents', '--no-memory-auto-save', '--quiet', '--timeout', String(task.timeoutMinutes * 60),
    ...(sonarHost ? [`--allow-network=${sonarHost},*.${sonarHost}`] : [])];
}

export type Vortex = { token: string; cloud: 'eu' | 'us'; organization: string; project: string };
export const vortexEnv = (value?: Vortex): Record<string, string> => value ? { TIRION_VORTEX_TOKEN: value.token, TIRION_VORTEX_CLOUD: value.cloud,
  TIRION_VORTEX_ORGANIZATION: value.organization, TIRION_VORTEX_PROJECT: value.project } : {};

/** The user's own signed-in Tirion, with NightCrew's and the user's other credentials hidden from it on Linux. */
export function signedInTirion(binary: string, options: { gitDirectory?: string; privateDirectory?: string; vortex?: Vortex } = {}): TirionRunner {
  return async task => {
    const args = tirionArgs(task, options.vortex && (options.vortex.cloud === 'us' ? 'sonarqube.us' : 'sonarcloud.io'));
    let file = binary, all = args;
    if (process.platform === 'linux') {
      const home = homedir(), hidden: string[] = [];
      for (const path of [options.privateDirectory, ...['.ssh', '.aws', '.gnupg', '.config/gh', '.docker', '.kube'].map(name => join(home, name))]) {
        if (path && await exists(path)) hidden.push('--tmpfs', path);
      }
      for (const name of ['.git-credentials', '.netrc', '.npmrc']) if (await exists(join(home, name))) hidden.push('--ro-bind', '/dev/null', join(home, name));
      file = 'bwrap';
      // A fresh root, because Tirion refuses a home folder below directories that seem to belong to another account.
      const runtime = process.env.XDG_RUNTIME_DIR;
      all = ['--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc',
        ...['/bin', '/sbin', '/lib', '/lib64', '/run/systemd/resolve', '/mnt/wsl'].flatMap(path => ['--ro-bind-try', path, path]),
        '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', ...(runtime ? ['--bind-try', runtime, runtime] : []), '--bind', home, home,
        ...hidden, ...(options.gitDirectory ? ['--ro-bind', options.gitDirectory, options.gitDirectory] : []),
        '--die-with-parent', '--chdir', task.cwd, '--', binary, ...args];
    }
    const result = await runProgram(file, all, { cwd: task.cwd, stdin: task.prompt, signal: task.signal,
      timeoutMs: (task.timeoutMinutes + 1) * 60_000, env: cleanEnv(vortexEnv(options.vortex)) });
    try {
      const receipt = JSON.parse(result.output) as { outcome?: { status?: string }; structured_output?: unknown; error?: unknown };
      const output = receipt.structured_output;
      return { completed: result.code === 0 && receipt.outcome?.status === 'completed',
        ...(typeof receipt.error === 'string' ? { problem: receipt.error.replace(/\s+/g, ' ').slice(0, 300) } : {}),
        ...(output && typeof output === 'object' && !Array.isArray(output) ? { output: output as Record<string, unknown> } : {}) };
    } catch { return { completed: false, problem: result.timedOut ? 'Tirion ran out of time' 
      : `Tirion stopped without a result. ${(result.errors ?? '').replace(/\s+/g, ' ').slice(-300)}` }; }
  };
}

export async function isPlainFile(path: string): Promise<boolean> {
  const stat = await lstat(path).catch(() => undefined);
  return !!stat?.isFile() && !stat.isSymbolicLink();
}
