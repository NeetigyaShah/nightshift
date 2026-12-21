import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath, mkdir, mkdtemp, readFile, rm, rename, writeFile } from 'node:fs/promises';
import { resolve, relative, join, isAbsolute, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runWorker, sourcePath, workerRequest, workerRoles, type Binding, type Contents } from './repair-worker-linux.ts';
import { withRepairLock } from './repair-lock.ts';

const LIMIT = 128 * 1024;
const SHA = /^[a-f0-9]{40}$/;
type ObjectValue = Record<string, unknown>;
function object(v: unknown): ObjectValue {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error('Invalid object');
  return v as ObjectValue;
}
function text(v: unknown): string {
  if (typeof v !== 'string' || !v || v.length > 16000 || v.includes('\0')) throw Error('Invalid text');
  return v;
}
function keys(o: ObjectValue, allowed: string[]) {
  if (Object.keys(o).some(k => !allowed.includes(k))) throw Error('Unknown policy field');
}
function array(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > 200) throw Error('Invalid argv');
  return v.map(text);
}
function inside(root: string, p: string) {
  const r = relative(root, p);
  return !!r && r !== '..' && !r.startsWith('../') && !isAbsolute(r);
}
async function canonical(v: unknown): Promise<string> {
  const p = text(v);
  if (!isAbsolute(p) || resolve(p) !== p || await realpath(p) !== p) throw Error('Noncanonical trusted path');
  return p;
}
const ENV = { LANG: 'C', LC_ALL: 'C', PATH: '/usr/bin:/bin', HOME: '/nonexistent',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' };
// Resolve only after close: killing a process is not evidence that it stopped.
async function run(file: string, args: string[], cwd: string, input = '', timeout = 120000, env: NodeJS.ProcessEnv = ENV) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((accept, reject) => {
    const child = spawn(file, args, { cwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let bytes = 0, failure = false;
    const kill = () => { failure = true; if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* close still required */ } } };
    const timer = setTimeout(kill, timeout);
    const collect = (b: Buffer, err: boolean) => {
      if ((bytes += b.length) > LIMIT) kill();
      else (err ? stderr : stdout).push(b);
    };
    child.stdout.on('data', b => collect(b, false)); child.stderr.on('data', b => collect(b, true));
    child.stdin.on('error', () => {});
    child.on('error', () => { clearTimeout(timer); reject(Error('Trusted process unavailable')); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // No remaining member of the process group may survive a successful run.
      let alive = false;
      if (child.pid) { try { process.kill(-child.pid, 0); alive = true; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') alive = true; } }
      if (alive) kill();
      if (failure || alive || signal || code === null) reject(Error('Process termination not proven'));
      else accept({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
    child.stdin.end(input);
  });
}
const gitFlags = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false'];
async function git(root: string, args: string[], input = '', index?: string, timeout = 120_000) {
  const r = await run('/usr/bin/git', [...gitFlags, ...args], root, input, timeout, index ? { ...ENV, GIT_INDEX_FILE: index } : ENV);
  if (r.code) throw Error('Trusted Git failed');
  return r.stdout;
}
function digest(v: unknown) { return createHash('sha256').update(JSON.stringify(v)).digest('hex'); }
async function privateDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o700 || await realpath(path) !== path) throw Error('Private worker state required');
}

export function parseWorkerTreeEntry(line: string) {
  const header = /^(100644|100755) blob ([a-f0-9]{40})\t/.exec(line);
  if (!header || line.length > LIMIT) throw Error('Target tree has unsupported entries');
  const path = line.slice(header[0].length);
  if (!path) throw Error('Target tree has unsupported entries');
  // ls-tree -z supports whitespace (including newlines) in names, but never NUL.
  for (const character of path) if (character.codePointAt(0) === 0) throw Error('Target tree has unsupported entries');
  return { path, mode: header[1], oid: header[2] };
}

function workerContents(root: string, caseRoot: string, bind: Binding, revision: string): Contents {
  const modelGit = (args: string[], input?: string, index?: string) => git(root, args, input, index, 6_000);
  const entries = async (commit: string) => {
    const lines = (await modelGit(['ls-tree', '--full-tree', '-r', '-z', commit])).split('\0').filter(Boolean);
    if (lines.length > 240) throw Error('Target tree exceeds pilot bound');
    const files = new Map<string, { mode: string; oid: string }>();
    for (const line of lines) {
      const { path, mode, oid } = parseWorkerTreeEntry(line);
      files.set(path, { mode, oid });
    }
    return files;
  };
  const clean = async () => {
    if ((await modelGit(['rev-parse', 'HEAD'])).trim() !== bind.base ||
        await modelGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored'])) throw Error('Worker needs a clean pinned case');
  };
  return {
    async context() {
      const head = (await modelGit(['rev-parse', 'HEAD'])).trim();
      if (head !== revision || await modelGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored'])) throw Error('Model context must be a clean pinned snapshot');
      const context: Record<string, string> = Object.create(null);
      let bytes = 0;
      for (const [path, file] of await entries(head)) {
        if (!sourcePath(path) || !/\.(?:[mc]?[jt]s|tsx|jsx|py|go|rs|java|cs|rb|md|txt)$/i.test(path) || /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/i.test(path)) continue;
        const content = await modelGit(['cat-file', 'blob', file.oid]);
        if (content.includes('\0') || content.includes('\ufffd') || (bytes += Buffer.byteLength(content) + Buffer.byteLength(path)) > 72 * 1024) {
          throw Error('Model source snapshot exceeds text bound');
        }
        context[path] = content;
      }
      return context;
    },
    async stage(edits) {
      await clean();
      const files = await entries(bind.base), dir = await mkdtemp(join(caseRoot, 'patch-')), index = join(dir, 'index');
      const discard = () => rm(dir, { recursive: true, force: true });
      try {
        await modelGit(['read-tree', bind.base], '', index);
        const destinations: { temp: string; path: string }[] = [];
        for (const [ordinal, edit] of edits.entries()) {
          if (!sourcePath(edit.path) || !bind.scope.includes(edit.path)) throw Error('Edit is outside broker path scope');
          const p = join(root, edit.path), parent = dirname(p), baseFile = files.get(edit.path);
          if (await realpath(parent) !== parent || !(await lstat(parent)).isDirectory()) throw Error('Target parent must be an existing ordinary directory');
          const st = await lstat(p).catch(e => { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; });
          if (baseFile ? baseFile.mode !== '100644' || !st?.isFile() || st.nlink !== 1 || (st.mode & 0o111) !== 0 : st !== undefined) throw Error('Unsafe repair destination');
          const oid = (await modelGit(['hash-object', '-w', '--no-filters', '--stdin'], edit.content)).trim();
          if (!SHA.test(oid) || oid === baseFile?.oid) throw Error('Invalid or unchanged replacement');
          await modelGit(['update-index', '--add', '--cacheinfo', '100644', oid, edit.path], '', index);
          const temp = join(dir, 'file-' + ordinal);
          await writeFile(temp, edit.content, { mode: 0o644, flag: 'wx' });
          destinations.push({ temp, path: p });
        }
        const diff = ['--cached', '--no-ext-diff', '--no-textconv', '--no-renames', bind.base, '--'];
        await modelGit(['diff', '--check', ...diff], '', index);
        const changed = (await modelGit(['diff', '--name-only', '-z', ...diff], '', index)).split('\0').filter(Boolean);
        const patch = await modelGit(['diff', '--binary', '--full-index', ...diff], '', index);
        if (changed.length !== edits.length || changed.some(p => !edits.some(e => e.path === p)) || !patch || Buffer.byteLength(patch) > 96 * 1024) {
          throw Error('Independently staged patch does not match edit scope');
        }
        return { patch, discard, async apply() {
          await clean();
          for (const { temp, path } of destinations) await rename(temp, path);
        } };
      } catch (e) { await discard(); throw e; }
    },
  };
}

const SCALAR = /^(?:true|false|0|-?[1-9][0-9]{0,5})(?![\s\S])/;
const MEASUREMENT = /^(?:true|false|0|-?[1-9][0-9]{0,5})\n?(?![\s\S])/;
/** Pilot policy arguments: [protected runner, scenario id, pinned expected scalar]. */
function pilotAssertion(args: string[]) {
  const [runner, id, expected] = args;
  if (args.length !== 3 || !runner?.startsWith('/usr/') || !/^[a-z][a-z0-9-]{0,63}(?![\s\S])/.test(id) || !SCALAR.test(expected)) {
    throw Error('Pilot regression requires fixed assertion arguments');
  }
  return { runner, id, expected };
}
/** The runner is never told the expected value; it can only measure. */
export function pilotRunnerArgs(args: string[]) {
  const { runner, id } = pilotAssertion(args);
  return [runner, id];
}
/**
 * The runner's whole stdout is one JSON boolean or bounded integer and it exits 0 whenever it
 * measured, even on a mismatch. Objects, strings, claimed verdicts and nonzero exits are refused.
 * The broker alone compares the measurement with the pinned expected value and builds the evidence
 * digest over sha, scenario, expected, observed, the receipt exit code and the verdict.
 */
export function pilotRegressionVerdict(stdout: string, runnerCode: number, sha: string, args: string[]) {
  const { id, expected } = pilotAssertion(args);
  if (runnerCode !== 0 || !SHA.test(sha) || stdout.length > 16 || !MEASUREMENT.test(stdout)) throw Error('Runner evidence mismatch');
  const observed = stdout.replace(/\n$/, '');
  const passed = observed === expected, code = passed ? 0 : 1;
  const failureKind = passed ? undefined : 'assertion';
  const evidence = 'sha256:' + digest({ sha, scenario: id, expected, observed, code, receipt: { passed, failureKind: failureKind ?? null } });
  return { code, result: { sha, passed, ...(failureKind ? { failureKind } : {}), scenario: id, expected, observed, evidence } };
}

/** Serializes all model dispatch for one case root; the lock is held by this process until `work` settles. */
export function underModelLock<T>(repairRoot: string, work: () => Promise<T>): Promise<T> {
  return withRepairLock(join(repairRoot, 'model.flock'), work);
}

export async function execute(request: unknown): Promise<unknown> {
  if (process.platform !== 'linux') throw Error('Linux confinement required');
  const t = object(request);
  const state = await canonical(t.stateDir);
  const policyPath = join(state, 'repair-policy.json');
  const st = await lstat(policyPath);
  if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o022) || st.uid !== process.getuid!()) throw Error('Policy ownership required');
  const policy = object(JSON.parse(await readFile(policyPath, 'utf8')));
  keys(policy, ['protocol', 'broker', 'brokerArgs', 'localProof', 'repos', 'repairWorker']);
  if (policy.protocol !== 'nightcrew-v1' || policy.localProof !== true) throw Error('Invalid policy');
  const repos = object(policy.repos), slug = text(t.repoSlug);
  if (!Object.hasOwn(repos, slug)) throw Error('Unapproved repository');
  const repo = object(repos[slug]);
  keys(repo, ['path', 'base', 'paths', 'consent', 'regression', 'checks', 'historicalGood', 'suspectLimit', 'duplicates', 'uiPaths', 'routes', 'browser', 'nonUiReason', 'regressionTestPaths']);
  if (!SHA.test(text(repo.base))) throw Error('Pinned base required');
  for (const p of array(repo.paths)) if (!p || isAbsolute(p) || p.includes('\\') || p.split('/').some(s => !s || s === '.' || s === '..' || /^(\.git|\.tirion|\.agents|\.omega|\.env.*|.*\.(pem|key|p12)|credentials.*)$/i.test(s))) throw Error('Unsafe scope');
  const source = await canonical(repo.path);
  const repairRoot = join(state, 'repair', digest(t.repoSlug).slice(0, 24));
  await mkdir(repairRoot, { recursive: true, mode: 0o700 });
  if (await canonical(repairRoot) !== repairRoot || inside(source, repairRoot) || source === repairRoot) throw Error('Unsafe repair root');
  const root = await canonical(t.root);
  const role = text(t.role);
  const receipt = (code: number, result: unknown) => ({ protocol: 'nightcrew-v1', isolated: true, network: 'denied', secrets: 'none', production: 'denied', treeStopped: true, code, stdout: '', stderr: '', result });
  if (workerRoles.some(r => r === role)) {
    const raw = object(policy.repairWorker);
    if (t.workerBinding !== digest(raw) || Object.keys(repos).length !== 1 || raw.repo !== slug || typeof raw.issue !== 'number' || !Number.isSafeInteger(raw.issue) ||
        array(repo.uiPaths).length || array(repo.routes).length || repo.browser !== undefined || !text(repo.nonUiReason) ||
        inside(state, source) || inside(source, state) || state === source) throw Error('One separately authorized non-UI worker repository required');
    const bind: Binding = { repo: slug, issue: raw.issue, project: text(raw.project), base: text(repo.base), scope: array(repo.paths) };
    for (const value of [raw.executable, raw.podmanHome, raw.runtimeDir, raw.gatewayTokenFile, raw.vortexTokenFile]) {
      if (value === undefined) continue;
      const path = await canonical(value);
      if (path === source || inside(source, path) || path === repairRoot || inside(repairRoot, path)) throw Error('Worker provisioning must be outside the case and source trees');
    }
    await privateDirectory(state);
    await privateDirectory(join(state, 'repair'));
    await privateDirectory(repairRoot);
    const task = workerRequest(t, bind, raw.executable, repairRoot, root);
    if (role === 'preflight' ? root !== source : role === 'reconcile' ? root !== repairRoot :
        !inside(repairRoot, root) || (role === 'ask' && !/^baseline-[\w-]{1,100}$/.test(relative(repairRoot, root))) ||
        (role === 'review' && !/^verify-[\w-]{1,100}$/.test(relative(repairRoot, root)))) throw Error('Unowned model role checkout');
    // Ownership is the actual flock held for the whole dispatch, checkpoint validation included.
    // A busy lock or unproven acquisition/release fails closed; no caller-supplied flag is trusted.
    return underModelLock(repairRoot, async () => {
      if (task.worktree) {
        if (await canonical(task.worktree) !== task.worktree) throw Error('Invalid case path');
        const checkpoint = object(JSON.parse(await readFile(task.worktree + '.json', 'utf8')));
        const proof = object(JSON.parse(await readFile(join(repairRoot, task.key + '.json'), 'utf8')));
        const baseline = object(proof.baseline);
        if (checkpoint.phase !== 'started' || checkpoint.key !== task.key || checkpoint.worktree !== task.worktree || proof.key !== task.key ||
            proof.base !== bind.base || JSON.stringify(proof.scope) !== JSON.stringify(bind.scope) || baseline.sha !== bind.base ||
            baseline.outcome !== 'assertion-failed' || baseline.expected === baseline.observed) throw Error('Worker attempt not admitted');
      }
      const revision = role === 'review' ? text(task.data?.sha) : bind.base;
      return receipt(0, await runWorker(raw, task, bind, workerContents(root, repairRoot, bind, revision), run, repairRoot));
    });
  }
  if (role === 'snapshot') {
    const src = await canonical(t.source);
    if (src !== source && !(inside(repairRoot, src) && /^case-[\w-]{1,100}$/.test(relative(repairRoot, src)))) throw Error('Untrusted snapshot source');
    if (root !== src || !SHA.test(text(t.sha))) throw Error('Invalid snapshot request');
    const dest = text(t.destination);
    if (resolve(dest) !== dest || !inside(repairRoot, dest) || !/^(baseline|historical|verify|case)-[\w-]{1,100}$/.test(relative(repairRoot, dest))) throw Error('Invalid destination');
    // Never interpret repository configuration, alternates, replacement refs or hooks.
    const gitdir = join(src, '.git');
    if (!(await lstat(gitdir)).isDirectory() || (await lstat(gitdir)).isSymbolicLink()) throw Error('Independent repository required');
    for (const p of ['objects/info/alternates', 'objects/info/http-alternates', 'shallow']) {
      try { await lstat(join(gitdir, p)); throw Error('Nonindependent source'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
    // bwrap hides the user's config and all host secrets even from Git.
    const scratch = join(repairRoot, 'snapshot-' + randomUUID());
    await mkdir(scratch, { mode: 0o700 });
    try {
      await sandbox(src, scratch, '/usr/bin/git', [...gitFlags, '-c', 'protocol.file.allow=always', 'clone', '--no-local', '--no-hardlinks', '--no-checkout', '--no-recurse-submodules', '--template=', '/source', '/out/clone'], true);
      const cloned = join(scratch, 'clone');
      const entries = (await git(cloned, ['ls-tree', '-r', '-z', text(t.sha)])).split('\0').filter(Boolean);
      for (const entry of entries) {
        const match = /^(100644|100755) blob [a-f0-9]{40}\t(.+)$/.exec(entry);
        if (!match || match[2].split('/').some(s => /^(\.gitmodules|\.tirion|\.agents|\.omega|\.env.*|.*\.(pem|key|p12)|credentials.*)$/i.test(s))) throw Error('Unsafe or credential-bearing tree');
      }
      await git(cloned, ['checkout', '--detach', text(t.sha)]);
      if ((await git(cloned, ['rev-parse', 'HEAD'])).trim() !== t.sha || (await git(cloned, ['status', '--porcelain'])).trim()) throw Error('Snapshot mismatch');
      // Destination is new and state-owned; rename cannot follow a destination link.
      const { rename } = await import('node:fs/promises');
      try { await lstat(dest); throw Error('Destination exists'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      await rename(cloned, dest);
      return receipt(0, { sha: t.sha });
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }
  if (!inside(repairRoot, root) || !/^(baseline|historical|verify|case)-[\w-]{1,100}$/.test(relative(repairRoot, root))) throw Error('Unowned checkout');
  if (role === 'check' || role === 'browser') {
    const cmd = object(t.command);
    keys(cmd, ['file', 'args', 'timeoutMs']);
    const trusted = role === 'browser' ? [repo.browser] : [repo.regression, ...((repo.checks as unknown[]) ?? [])];
    const normalized = (value: unknown) => { const c = object(value); keys(c, ['file', 'args', 'timeoutMs']); return { file: text(c.file), args: array(c.args), timeoutMs: c.timeoutMs ?? 120000 }; };
    if (!trusted.some(c => JSON.stringify(normalized(c)) === JSON.stringify(normalized(cmd)))) throw Error('Command not authorized');
    const file = text(cmd.file), args = array(cmd.args);
    if (!isAbsolute(file) || !['/usr/', '/bin/', '/lib/'].some(p => file.startsWith(p))) throw Error('Runtime executable required');
    const timeout = Number(cmd.timeoutMs ?? 120000);
    if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 300000 || !SHA.test(text(t.sha))) throw Error('Invalid limits');
    if ((await git(root, ['rev-parse', 'HEAD'])).trim() !== t.sha) throw Error('SHA mismatch');
    const route = role === 'browser' ? text(t.route) : undefined;
    if (route !== undefined && !array(repo.routes).includes(route)) throw Error('Route not authorized');
    const pinned = role === 'check' && policy.repairWorker !== undefined && JSON.stringify(normalized(repo.regression)) === JSON.stringify(normalized(cmd));
    const r = await sandbox(root, undefined, file, pinned ? pilotRunnerArgs(args) : args, false, timeout, route, text(t.sha));
    // The pinned pilot regression is judged from a bounded scalar; other commands keep the legacy contract.
    if (pinned) {
      const verdict = pilotRegressionVerdict(r.stdout, r.code, text(t.sha), args);
      return receipt(verdict.code, verdict.result);
    }
    const result = object(JSON.parse(r.stdout));
    if (result.sha !== t.sha || result.passed !== (r.code === 0) || (r.code !== 0 && (r.code !== 1 || result.failureKind !== 'assertion')) || (route !== undefined && result.route !== route)) throw Error('Runner evidence mismatch');
    for (const k of ['scenario', 'expected', 'observed', 'evidence']) text(result[k]);
    return receipt(r.code, result);
  }
  // Never promote similarity to confirmation. Operator evidence binds both reports.
  if (role === 'confirm-duplicate') {
    const entries = repo.duplicates;
    if (!Array.isArray(entries)) throw Error('No preauthorized duplicate evidence');
    const entry = entries.map(object).find(e => e.reportDigest === digest(t.signal) && e.canonicalDigest === digest(t.canonical) && e.rootCause === t.rootCause);
    if (!entry) throw Error('Duplicate not confirmed');
    return receipt(0, { sameRootCause: true, canonicalIssue: object(t.canonical).number, reportDigest: entry.reportDigest, canonicalDigest: entry.canonicalDigest, evidence: text(entry.evidence) });
  }
  throw Error('Unknown role');
}
async function sandbox(source: string, output: string | undefined, file: string, args: string[], clone: boolean, timeout = 120000, route?: string, sha?: string) {
  const argv = ['--unshare-all', '--new-session', '--die-with-parent', '--clearenv'];
  for (const p of ['/usr', '/bin', '/lib', '/lib64']) {
    try { await lstat(p); argv.push('--ro-bind', p, p); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  argv.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/home', '--dir', '/home/worker', '--setenv', 'HOME', '/home/worker', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C', '--setenv', 'GIT_CONFIG_NOSYSTEM', '1', '--setenv', 'GIT_CONFIG_GLOBAL', '/dev/null', '--setenv', 'GIT_NO_REPLACE_OBJECTS', '1', '--setenv', 'GIT_TERMINAL_PROMPT', '0');
  if (route !== undefined) argv.push('--setenv', 'NIGHTCREW_ROUTE', route);
  if (sha !== undefined) argv.push('--setenv', 'NIGHTCREW_SHA', sha);
  argv.push('--ro-bind', source, clone ? '/source' : source);
  if (output) argv.push('--bind', output, '/out');
  argv.push('--chdir', clone ? '/out' : source, '--', file, ...args);
  const result = await run('/usr/bin/bwrap', argv, source, '', timeout);
  if (clone && result.code !== 0) throw Error('Confined snapshot failed');
  return result;
}
async function main() {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== 'nightcrew-v1') throw Error('Invalid protocol');
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) { if ((bytes += chunk.length) > LIMIT) throw Error('Request limit'); chunks.push(chunk); }
    const input = new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks));
    process.stdout.write(JSON.stringify(await execute(JSON.parse(input))));
  } catch { process.stderr.write('Broker rejected request or could not prove confinement\n'); process.exitCode = 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main();
