import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath, mkdir, readFile, rm } from 'node:fs/promises';
import { resolve, relative, join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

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
async function run(file: string, args: string[], cwd: string, input = '', timeout = 120000) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((accept, reject) => {
    const child = spawn(file, args, { cwd, env: ENV, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', failure = false;
    const kill = () => { failure = true; if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* close still required */ } } };
    const timer = setTimeout(kill, timeout);
    const collect = (b: Buffer, err: boolean) => {
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) + b.length > LIMIT) kill();
      else if (err) stderr += b.toString(); else stdout += b.toString();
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
      else accept({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}
const gitFlags = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false'];
async function git(root: string, args: string[]) {
  const r = await run('/usr/bin/git', [...gitFlags, ...args], root);
  if (r.code) throw Error('Trusted Git failed');
  return r.stdout;
}
function digest(v: unknown) { return createHash('sha256').update(JSON.stringify(v)).digest('hex'); }
export async function execute(request: unknown) {
  if (process.platform !== 'linux') throw Error('Linux confinement required');
  const t = object(request);
  const state = await canonical(t.stateDir);
  const policyPath = join(state, 'repair-policy.json');
  const st = await lstat(policyPath);
  if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o022) || st.uid !== process.getuid!()) throw Error('Policy ownership required');
  const policy = object(JSON.parse(await readFile(policyPath, 'utf8')));
  keys(policy, ['protocol', 'broker', 'brokerArgs', 'localProof', 'repos']);
  if (policy.protocol !== 'nightcrew-v1' || policy.localProof !== true) throw Error('Invalid policy');
  const repo = object(object(policy.repos)[text(t.repoSlug)]);
  keys(repo, ['path', 'base', 'paths', 'consent', 'regression', 'checks', 'historicalGood', 'suspectLimit', 'duplicates', 'uiPaths', 'routes', 'browser', 'nonUiReason']);
  if (!SHA.test(text(repo.base))) throw Error('Pinned base required');
  for (const p of array(repo.paths)) if (!p || isAbsolute(p) || p.includes('\\') || p.split('/').some(s => !s || s === '.' || s === '..' || /^(\.git|\.tirion|\.agents|\.omega|\.env.*|.*\.(pem|key|p12)|credentials.*)$/i.test(s))) throw Error('Unsafe scope');
  const source = await canonical(repo.path);
  const repairRoot = join(state, 'repair', digest(t.repoSlug).slice(0, 24));
  await mkdir(repairRoot, { recursive: true, mode: 0o700 });
  if (await canonical(repairRoot) !== repairRoot || inside(source, repairRoot) || source === repairRoot) throw Error('Unsafe repair root');
  const root = await canonical(t.root);
  const role = text(t.role);
  const receipt = (code: number, result: unknown) => ({ protocol: 'nightcrew-v1', isolated: true, network: 'denied', secrets: 'none', production: 'denied', treeStopped: true, code, stdout: '', stderr: '', result });
  if (role === 'preflight') {
    if (root !== source || t.publishing !== false) throw Error('Invalid pilot preflight');
    // This broker can run isolated checks but cannot attest the model transport or Vortex.
    return receipt(1, { modelTransport: 'unavailable', vortex: 'unavailable' });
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
    const r = await sandbox(root, undefined, file, args, false, timeout, route, text(t.sha));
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
  // Stock CLI flags do not attest credential isolation from native tools or reject
  // checkout-local plugins/settings. Refuse rather than invent a secure transport.
  if (['ask', 'review', 'build', 'reconcile'].includes(role)) throw Error('Installed Tirion protected model-transport confinement is not proven; model execution disabled');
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
    let input = '';
    for await (const chunk of process.stdin) { input += chunk; if (Buffer.byteLength(input) > LIMIT) throw Error('Request limit'); }
    process.stdout.write(JSON.stringify(await execute(JSON.parse(input))));
  } catch { process.stderr.write('Broker rejected request or could not prove confinement\n'); process.exitCode = 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main();
