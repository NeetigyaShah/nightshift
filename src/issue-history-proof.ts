import { execFile } from 'node:child_process';
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { Finding } from './issue-history-review.ts';

type Proof = Pick<Finding, 'status' | 'reason' | 'fix' | 'shipped' | 'firstBad' | 'range' | 'skipped'>;
type Result = 'pass' | 'fail' | 'skip' | 'flaky' | 'invalid';
const windows = process.platform === 'win32';
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})(?![\s\S])/;
const releasePrefix = 'refs/nightcrew/releases/';
const localAbsolute = (path: string) => isAbsolute(path) && !path.includes('\0') &&
  (!windows || /^[a-z]:[\\/]/i.test(path));
const outside = (root: string, path: string) => {
  const offset = relative(root, path);
  return isAbsolute(offset) || offset === '..' || offset.startsWith(`..${sep}`);
};

async function executable(path: string): Promise<string> {
  if (!localAbsolute(path)) throw new Error('invalid-path');
  const resolved = await realpath(path);
  if (!localAbsolute(resolved) || (windows && !/\.exe$/i.test(resolved)) || !(await stat(resolved)).isFile()) {
    throw new Error('invalid-path');
  }
  await access(resolved, constants.X_OK);
  return resolved;
}

async function gitExecutable(repo: string): Promise<string> {
  // The operator provisions Git on the service PATH. Never search relative entries or the checkout.
  for (const dir of (process.env.PATH ?? '').split(delimiter).slice(0, 128)) {
    if (!localAbsolute(dir) || !outside(repo, dir)) continue;
    const git = await executable(join(dir, windows ? 'git.exe' : 'git')).catch(() => undefined);
    if (git && outside(repo, git)) return git;
  }
  throw new Error('git-unavailable');
}

const proofTimeout = Symbol('proof-timeout');

function run(file: string, args: string[], env: NodeJS.ProcessEnv, deadline: number, cap: number, timeout: number) {
  return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return reject(proofTimeout);
    // Track our own timeout: execFile can also kill the child for exceeding maxBuffer.
    let timedOut = false;
    const child = execFile(file, args, { cwd: dirname(file), env, shell: false, windowsHide: true,
      encoding: 'utf8', killSignal: 'SIGKILL', maxBuffer: cap }, (err, stdout) => {
      clearTimeout(timer);
      if (timedOut || performance.now() >= deadline) return reject(proofTimeout);
      const code = err ? (typeof err.code === 'number' && !err.killed && !err.signal ? err.code : null) : 0;
      resolve({ code, stdout: code === 0 ? stdout : '' });
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, Math.min(timeout, remaining));
    child.stdin?.end();
  });
}

// Trusted runner protocol: executable(repoPath, sha), no shell; exit 0 and emit one
// JSON object {sha, result: 'pass' | 'fail' | 'skip'} to stdout. The exact SHA must
// match. Provision isolation, pinned checkouts, and process-tree cleanup outside
// this module; the executable must not be sourced from the repository or issue.
// Only pass authorized operator repositories and ordinarily reproducible functional bugs.
export async function proveHistory(repoPath: string, fix: string, base: string, scenario: string, limit: number): Promise<Proof> {
  const evidence: Omit<Proof, 'status' | 'reason'> = {};
  const uncertain = (reason: string): Proof => ({ status: 'uncertain', reason, ...evidence });
  if (!oid.test(fix) || !oid.test(base) || fix.length !== base.length || !Number.isSafeInteger(limit) || limit < 1 ||
      !localAbsolute(repoPath) || !localAbsolute(scenario)) return uncertain('invalid-proof-input');
  const deadline = performance.now() + 120_000;
  try {
    const repo = await realpath(repoPath);
    if (!localAbsolute(repo) || !(await stat(repo)).isDirectory()) return uncertain('invalid-repository');
    const runner = await executable(scenario).catch(() => undefined);
    if (!runner || !outside(repo, runner)) return uncertain('invalid-runner');
    const gitFile = await gitExecutable(repo);
    const dotGit = join(repo, '.git');
    const gitDir = await stat(dotGit).then(() => dotGit, (err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
      return repo;
    });
    const env: NodeJS.ProcessEnv = {};
    if (windows && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const nullFile = windows ? 'NUL' : '/dev/null';
    const gitEnv: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullFile,
      GIT_CONFIG_SYSTEM: nullFile, GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: nullFile,
      GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
    const git = (...args: string[]) => run(gitFile, ['--git-dir', gitDir, '-c', `safe.directory=${repo}`,
      '-c', 'core.commitGraph=false', ...args], gitEnv, deadline, 65_536, 5_000);
    const shallow = await git('rev-parse', '--is-shallow-repository');
    if (shallow.code !== 0 || shallow.stdout.trim() !== 'false') return uncertain('incomplete-repository');
    const format = await git('rev-parse', '--show-object-format');
    if (format.code !== 0 || format.stdout.trim() !== (fix.length === 40 ? 'sha1' : 'sha256')) {
      return uncertain('unverified-commit');
    }
    for (const sha of new Set([fix, base])) {
      const type = await git('cat-file', '-t', sha);
      if (type.code !== 0 || type.stdout.trim() !== 'commit') return uncertain('unverified-commit');
    }
    evidence.fix = fix;
    const ancestry = await git('merge-base', '--is-ancestor', fix, base);
    const releases = await git('for-each-ref', `--contains=${fix}`, '--format=%(refname)%00%(symref)', releasePrefix);
    if (releases.code !== 0) return uncertain('release-evidence-unavailable');
    evidence.shipped = releases.stdout.split(/\r?\n/).some(row => row.startsWith(releasePrefix) && row.endsWith('\0') && row.indexOf('\0') === row.length - 1);
    if (ancestry.code === 1) return uncertain('fix-not-ancestor');
    if (ancestry.code !== 0) return uncertain('ancestry-unavailable');

    const sample = async (sha: string): Promise<Result> => {
      const reply = await run(runner, [repo, sha], env, deadline, 4096, 10_000);
      if (reply.code !== 0) return 'invalid';
      try {
        const row: unknown = JSON.parse(reply.stdout);
        if (row && typeof row === 'object' && Object.keys(row).length === 2 && 'sha' in row && row.sha === sha && 'result' in row &&
            (row.result === 'pass' || row.result === 'fail' || row.result === 'skip')) return row.result;
      } catch { /* Never report runner output. */ }
      return 'invalid';
    };
    const observe = async (sha: string): Promise<Result> => {
      const first = await sample(sha), second = await sample(sha);
      if (first === 'skip' || second === 'skip') (evidence.skipped ??= []).push(sha);
      if (first === 'invalid' || second === 'invalid') return 'invalid';
      return first === second ? first : 'flaky';
    };
    const reasonFor = (result: Result) => result === 'invalid' ? 'runner-invalid' : result === 'flaky' ? 'scenario-flaky' :
      result === 'skip' ? 'scenario-skipped' : undefined;
    const good = await observe(fix), current = fix === base ? good : await observe(base);
    if (good !== 'pass') return uncertain(reasonFor(good) ?? 'fix-not-good');
    const currentProblem = reasonFor(current);
    if (currentProblem) return uncertain(currentProblem);
    if (current === 'pass') return { status: 'already-fixed', reason: 'base-passes', ...evidence };

    // Full ordered evidence avoids the monotonicity assumption of binary bisect.
    // Limit counts commits after fix (including base), capped by service policy.
    evidence.range = [fix, base];
    const budget = Math.min(limit, 100);
    const history = await git('rev-list', '--first-parent', `--max-count=${budget + 1}`, base, '--');
    const chain = history.stdout.trim().split('\n').map(line => line.trim());
    if (history.code !== 0 || chain[0] !== base || chain.some(sha => !oid.test(sha) || sha.length !== base.length)) {
      return uncertain('first-parent-unavailable');
    }
    const boundary = chain.indexOf(fix);
    if (boundary < 0) return uncertain(chain.length > budget ? 'search-limit' : 'fix-off-first-parent');
    let firstBad: string | undefined;
    let ambiguity: string | undefined;
    for (const sha of chain.slice(0, boundary).reverse()) {
      const result = sha === base ? current : await observe(sha);
      ambiguity ??= reasonFor(result);
      if (result === 'fail') firstBad ??= sha;
      if (result === 'pass' && firstBad) ambiguity ??= 'nonmonotone-history';
      if (result === 'invalid') break;
    }
    if (ambiguity || !firstBad) return uncertain(ambiguity ?? 'first-bad-unavailable');
    return { status: 'regression', reason: 'first-bad-confirmed', ...evidence, firstBad };
  } catch (error) {
    return uncertain(error === proofTimeout || performance.now() >= deadline ? 'proof-timeout' : 'proof-unavailable');
  }
}
