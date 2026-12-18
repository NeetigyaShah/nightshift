import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';

const HANDSHAKE_MS = 5_000;
const READY = 'locked\n';
const DONE = READY + 'released\n';
const BUSY = 73;

// The helper inherits the owner's open file description on fd 3. flock(2)
// locks that description, so an unexpected helper exit cannot unlock ongoing
// work in the owner. On owner death, stdin reaches EOF and the helper exits.
// Neither path removes the lockfile: waiters must always lock the same inode.
const HELPER = `
import { spawn } from 'node:child_process';
let acquired = false, release = '';
const flock = spawn('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '${BUSY}', '3'], {
  shell: false, stdio: ['ignore', 'ignore', 'inherit', 3],
});
process.stdin.on('data', chunk => {
  if (!acquired || release || chunk.length !== 1 || chunk[0] !== 82) process.exit(1);
  release = 'R';
});
process.stdin.on('error', () => process.exit(1));
process.stdout.on('error', () => process.exit(1));
process.stdin.on('end', () => {
  if (!acquired || release !== 'R') process.exit(1);
  process.stdout.write('released\\n');
});
flock.once('error', () => process.exit(1));
flock.once('close', code => {
  if (code !== 0) process.exit(code === ${BUSY} ? ${BUSY} : 1);
  acquired = true;
  process.stdout.write('locked\\n');
});
`;

export async function withRepairLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  if (process.platform !== 'linux' || !isAbsolute(path) || resolve(path) !== path) throw Error('Canonical Linux repair lock required');
  const parent = dirname(path), dir = await lstat(parent);
  const uid = process.getuid!();
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o777) !== 0o700 || await realpath(parent) !== parent) {
    throw Error('Private repair lock directory required');
  }
  const fd = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || (stat.mode & 0o022)) throw Error('Unsafe repair lock file');
    const child = spawn(process.execPath, ['--input-type=module', '--eval', HELPER], {
      cwd: '/', env: { LANG: 'C', LC_ALL: 'C' }, shell: false, stdio: ['pipe', 'pipe', 'pipe', fd.fd],
    });
    let output = '', releasing = false, invalid = false, closed = false;
    const stop = () => { invalid = true; child.kill('SIGKILL'); };
    const ready = Promise.withResolvers<void>();
    const close = new Promise<number | null>(done => child.once('close', code => { closed = true; done(code); }));
    child.stdout!.on('data', (b: Buffer) => {
      const expected = releasing ? DONE : READY;
      if (output.length + b.length > expected.length) return stop();
      output += b.toString('latin1');
      if (!expected.startsWith(output)) return stop();
      if (output === READY) ready.resolve();
    });
    child.stderr!.on('data', stop);
    child.once('error', stop);
    child.stdin!.on('error', stop);
    const startup = setTimeout(stop, HANDSHAKE_MS);
    let result!: T, failure: unknown, failed = false;
    try {
      await Promise.race([ready.promise, close.then(code => {
        throw Error(code === BUSY && !invalid ? 'Repair lock busy' : 'Repair lock acquisition not proven');
      })]);
      if (closed || invalid) throw Error('Repair lock acquisition not proven');
      clearTimeout(startup);
      result = await work();
    } catch (error) { failed = true; failure = error; }
    clearTimeout(startup);
    releasing = true;
    if (!closed && !invalid) child.stdin!.end('R');
    const shutdown = setTimeout(stop, HANDSHAKE_MS);
    const code = await close;
    clearTimeout(shutdown);
    // The work's own failure is the more useful error; an unproven release is still reported on success.
    if (failed) throw failure;
    if ((output === READY || output === DONE) && (invalid || code !== 0 || output !== DONE)) throw Error('Repair lock release not proven');
    return result;
  } finally { await fd.close(); }
}
