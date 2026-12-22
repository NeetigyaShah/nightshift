import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

const sqliteNames = ['cases.sqlite', 'queue.sqlite'].flatMap(base =>
  [base, `${base}-wal`, `${base}-shm`, `${base}-journal`]);
const uid = process.getuid?.();

function unsafe(): never { throw new Error('Unsafe NightCrew state path or artifact'); }

// Do not include native filesystem errors (which may contain absolute paths).
export function stateIO<T>(operation: () => T): T {
  try { return operation(); } catch { return unsafe(); }
}

function absoluteDirectory(value: string): string {
  // No SQLite URI, device namespace, UNC path, NTFS stream, traversal or Windows aliases.
  if (!isAbsolute(value) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))) unsafe();
  const parts = value.slice(parse(value).root.length).split(process.platform === 'win32' ? /[\\/]/ : '/');
  if (parts.some(part => part === '.' || part === '..' || /[\x00-\x1f:?*"<>|\\]/.test(part) ||
      (process.platform === 'win32' && (/[. ]$/.test(part) || windowsDevice(part))))) unsafe();
  const directory = resolve(value);
  if (directory === parse(directory).root) unsafe();
  return directory;
}

function windowsDevice(part: string): boolean {
  return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part);
}

function directoryChain(directory: string): void {
  const parent = dirname(directory);
  if (parent !== directory) directoryChain(parent);
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (entry && (!entry.isDirectory() || relative(directory, realpathSync.native(directory)) !== '')) unsafe();
}

function checkPrivate(path: string, file = false): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && uid !== undefined && (entry.uid !== uid || (entry.mode & (file ? 0o022 : 0o077)))) unsafe();
}

function checkAncestors(path: string): void {
  if (uid === undefined) return; // Windows deployments must provision private ACLs.
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const entry = lstatSync(parent, { throwIfNoEntry: false });
    if (entry && ((entry.uid !== 0 && entry.uid !== uid) || ((entry.mode & 0o022) && !(entry.mode & 0o1000)))) unsafe();
    if (dirname(parent) === parent) return;
  }
}

export function checkStateFile(path: string): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1 || relative(path, realpathSync.native(path)) !== '')) unsafe();
}

function inspect(directory: string, privateState: boolean): void {
  for (const name of sqliteNames) {
    const file = join(directory, name);
    checkStateFile(file);
    if (privateState) checkPrivate(file, true);
  }
  const runs = join(directory, 'runs');
  directoryChain(runs);
  if (privateState) checkPrivate(runs);
  if (lstatSync(runs, { throwIfNoEntry: false })) {
    for (const name of readdirSync(runs)) {
      const file = join(runs, name);
      checkStateFile(file);
      if (privateState) checkPrivate(file, true);
    }
  }
}

function selectorParts(selector: string) {
  const parts = selector.split(/[\\/]/);
  if (parts.some(part => part.length > 64 || !/^[a-z\d]/i.test(part) || /[^a-z\d_-]/i.test(part) || windowsDevice(part) || part.toLowerCase() === 'runs')) unsafe();
  return parts;
}

function operatorRoot(): string {
  const override = process.env.NIGHTCREW_STATE_ROOT;
  const root = absoluteDirectory(override ?? join(realpathSync.native(homedir()), '.nightcrew-state'));
  directoryChain(root);
  checkAncestors(root);
  if (override !== undefined && !lstatSync(root, { throwIfNoEntry: false })) unsafe();
  checkPrivate(root);
  return root;
}

// A local session can never select an operator namespace, even for a nested name.
export function localSessionDirectory(selector: string): string {
  selectorParts(selector);
  const session = createHash('sha256').update(selector).digest('hex');
  return stateIO(() => {
    const parent = join(operatorRoot(), '.local-triage');
    const directory = resolve(parent, session);
    if (dirname(directory) !== parent) unsafe();
    directoryChain(directory);
    checkPrivate(parent);
    checkPrivate(directory);
    inspect(directory, true);
    return directory;
  });
}

export function operatorStateDirectory(selector: string): string {
  const parts = selectorParts(selector);
  return stateIO(() => {
    const root = operatorRoot();
    const directory = join(root, ...parts);
    const child = relative(root, directory);
    if (!child || isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) unsafe();
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      directoryChain(current);
      checkPrivate(current);
    }
    inspect(directory, true);
    return directory;
  });
}

/** Trusted in-process callers choose the absolute directory, never the database filename. */
export function trustedStateDirectory(value: string): string {
  return stateIO(() => {
    const directory = absoluteDirectory(value);
    directoryChain(directory);
    inspect(directory, false);
    return directory;
  });
}

export function prepareStateDirectory(value: string): string {
  const directory = trustedStateDirectory(value);
  return stateIO(() => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return trustedStateDirectory(directory);
  });
}

export function runLogDirectory(directory: string): string {
  const runs = join(directory, 'runs');
  directoryChain(runs);
  return runs;
}
