import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, lstat, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fixedAskArgs, limits } from './issue-triage-tirion.ts';
import { openBroker, type Gateway } from './triage-worker-broker.ts';
import type { Runner } from './triage-worker-protocol.ts';

const label = 'io.nightcrew.worker=issue-ask-v1';
const podman = '/usr/bin/podman';
const failure = { code: 1, stdout: '' };
const transportFailure = { code: -1, stdout: '' };

function cli(env: NodeJS.ProcessEnv, args: string[], timeout: number, signal?: AbortSignal, stdin = '') {
  return new Promise<{ code: number; stdout: string }>((resolve, reject) => {
    if (timeout <= 0 || signal?.aborted) { resolve(transportFailure); return; }
    const child = spawn(podman, args, { env, cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    let out = 0, err = 0, failed = false;
    let watchdog: NodeJS.Timeout | undefined;
    const kill = () => {
      if (watchdog) return;
      failed = true;
      child.kill('SIGKILL');
      watchdog = setTimeout(() => reject(new Error('Podman client did not stop')), 750);
    };
    const timer = setTimeout(kill, timeout);
    signal?.addEventListener('abort', kill, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.length;
      if (out > limits.stdoutBytes) kill(); else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.length; if (err > limits.stderrBytes) kill(); });
    child.stdin.on('error', () => { failed = true; });
    child.once('error', () => { failed = true; });
    child.once('close', code => {
      signal?.removeEventListener('abort', kill);
      clearTimeout(timer);
      clearTimeout(watchdog);
      resolve(failed || code === null ? transportFailure : { code, stdout: Buffer.concat(stdout).toString('utf8') });
    });
    child.stdin.end(stdin);
  });
}

export async function createLinuxRunner(settings: { imageId: string; scratch: string; gateway: Gateway }): Promise<Runner> {
  const { imageId, scratch, gateway } = settings;
  const uid = process.getuid?.();
  const { HOME, XDG_RUNTIME_DIR } = process.env;
  if (process.platform !== 'linux' || !uid || !HOME || !XDG_RUNTIME_DIR || !isAbsolute(HOME) || !isAbsolute(XDG_RUNTIME_DIR) ||
      !/^sha256:[a-f0-9]{64}$/.test(imageId) || !/^\/[a-zA-Z0-9_/.\-]{1,55}$/.test(scratch) ||
      gateway.url.protocol !== 'https:' || gateway.url.username || gateway.url.password || gateway.url.search || gateway.url.hash ||
      !gateway.url.pathname.endsWith('/chat/completions') || !/^[\w./:-]{1,160}$/.test(gateway.model)) throw new Error('Unsupported worker configuration');
  const dir = await lstat(scratch);
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o777) !== 0o700) throw new Error('Worker scratch must be private');
  // Rootless Podman gives the per-user default-mount file precedence over system defaults.
  const mounts = join(HOME, '.config/containers/mounts.conf');
  const mountsFile = await lstat(mounts);
  if (!mountsFile.isFile() || mountsFile.uid !== uid || (mountsFile.mode & 0o022) || (await readFile(mounts, 'utf8')).trim()) {
    throw new Error('Worker default mounts must be disabled');
  }
  if (!(await stat('/sys/fs/cgroup/cgroup.controllers')).isFile()) throw new Error('Cgroup v2 required');
  const env = { HOME, XDG_RUNTIME_DIR, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  const run = (args: string[], timeout: number, signal?: AbortSignal, stdin?: string) => cli(env, ['--remote=false', ...args], timeout, signal, stdin);
  const info = await run(['info', '--format', '{{.Host.Security.Rootless}} {{.Host.CgroupsVersion}} {{.Host.Security.SECCOMPEnabled}}'], 5000);
  if (info.code !== 0 || info.stdout.trim() !== 'true v2 true' || (await run(['image', 'exists', imageId], 3000)).code !== 0) {
    throw new Error('Rootless local Podman with cgroup v2, seccomp and pinned image required');
  }
  const remove = async (name: string) => {
    const removed = await run(['rm', '--force', '--ignore', '--time', '0', name], 2300);
    const exists = await run(['container', 'exists', name], 700);
    if (removed.code !== 0 || exists.code !== 1 || exists.stdout !== '') throw new Error('Container cleanup unverified');
  };
  const abandoned = await run(['ps', '--all', '--quiet', '--no-trunc', '--filter', `label=${label}`], 3000);
  if (abandoned.code !== 0) throw new Error('Could not reconcile prior containers');
  for (const id of abandoned.stdout.trim().split('\n').filter(Boolean)) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Unexpected container ID');
    await remove(id);
  }
  for (const entry of await readdir(scratch, { withFileTypes: true })) {
    if (entry.isDirectory() && /^ask-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      await rm(join(scratch, entry.name), { recursive: true, force: true });
    }
  }
  return async (stdin, deadline, signal) => {
    if (signal.aborted) return failure;
    const name = `nightcrew-ask-${randomUUID()}`;
    const dir = await mkdtemp(join(scratch, 'ask-'));
    let broker: Awaited<ReturnType<typeof openBroker>> | undefined;
    let attempted = false;
    try {
      broker = await openBroker(join(dir, 'model.sock'), gateway, signal, limits.modelRequests);
      attempted = true;
      const remaining = () => deadline - Date.now();
      // Split create/start so a timed-out attach cannot race creation of a new workload.
      // Create has no workload; the independent Podman timeout bounds it after start even if the server dies.
      const made = await run(['create', '--name', name, '--label', label, '--pull=never', '--interactive', '--init',
        '--read-only', '--read-only-tmpfs=false', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '--network=none', '--uidmap=0:0:1', '--gidmap=0:0:1', '--pid=private', '--ipc=private', '--uts=private', '--user=0:0',
        '--pids-limit=64', '--memory=512m', '--memory-swap=512m', '--cpus=1', '--timeout=50', '--log-driver=none',
        '--http-proxy=false', '--unsetenv-all', '--no-hosts', '--image-volume=ignore', '--workdir=/work',
        '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=32m,mode=1777',
        '--tmpfs=/home/ask:rw,nosuid,nodev,noexec,size=32m,mode=0700',
        '--tmpfs=/work:rw,nosuid,nodev,noexec,size=16m,mode=0700',
        '-v', `${dir}:/broker:ro,Z`, '--entrypoint=/usr/local/bin/node', imageId,
        '/opt/ask/bridge.ts', ...fixedAskArgs()], Math.min(3000, remaining()), signal);
      if (made.code !== 0 || signal.aborted) return failure;
      const result = await run(['start', '--attach', '--interactive', name], remaining(), signal, stdin);
      return result.code === 0 && broker.used() ? result : failure;
    } finally {
      try { if (attempted) await remove(name); }
      finally {
        try { await broker?.close(); }
        finally { await rm(dir, { recursive: true, force: true }); }
      }
    }
  };
}
