import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { hashTriage } from './issue-triage-config.ts';
import { serialScope } from './serial-case.ts';
import { checkStateFile, operatorStateDirectory, stateIO } from './state-path.ts';
import type { Config } from './types.ts';

/**
 * Operator fleet manifest: `<NIGHTCREW_STATE_ROOT>/fleet-config/fleet.json`.
 *   { version: 1, repo: "owner/name", branch: string, limit: 1..25, workers: 1..25,
 *     memoryMiB: >= 256 per worker,
 *     cases: [{ key, issue, base, cause, paths, resources }] }   // up to 10000 cases
 * Each case reads `fleet-config/<key>/{triage,pilot,sonar,publisher}.json` and the protected
 * `fleet-jobs/<key>/{repair-policy,sonar-cause,sonar-remediation-policy}.json`.
 * Issue text, models and the target repository never contribute to this file.
 */
export type FleetCase = { key: string; issue: number; base: string; cause: string; paths: string[]; resources: string[] };
export type FleetConfig = { version: 1; repo: string; branch: string; limit: number; workers: number; memoryMiB: number; cases: FleetCase[] };
export type FleetPlans = { triage: Config; pilot: Config; sonar: Config; publisher: Config; fleet: true };
export type FleetJob = { plans: FleetPlans; assertConfig: () => Promise<void>; fingerprint: string };

const maxCases = 10_000, maxManifestBytes = 32 * 1024 * 1024, maxFileBytes = 1024 * 1024, ceiling = 25;
const manifestKeys = ['version', 'repo', 'branch', 'limit', 'workers', 'memoryMiB', 'cases'];
const caseKeys = ['key', 'issue', 'base', 'cause', 'paths', 'resources'];
const configNames = ['triage', 'pilot', 'sonar', 'publisher'] as const;
const stateNames = ['repair-policy', 'sonar-cause', 'sonar-remediation-policy'] as const;
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/u.test(v);
const sha1 = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{40}$/u.test(v) && !/^0+$/u.test(v);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const integer = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const blockedSegment = /^(\.git|\.tirion|\.agents|\.omega|\.env.*|.*\.(pem|key|p12)|credentials.*)$/i;
const refuse = (reason: string): never => { throw new Error(`Fleet case refused: ${reason}`); };

/** Normalized repository-relative path: no separators games, dot segments, globs or credential names. */
export function safeFleetPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 240 && value.split('/').every(part =>
    /^[A-Za-z0-9_.@+-]+$/u.test(part) && !/^\.+$/u.test(part) && !blockedSegment.test(part));
}
/** Equal to, or a descendant of, one of the exact reviewed paths. */
export function fleetPathWithin(path: string, scope: readonly string[]) {
  return scope.some(prefix => path === prefix || path.startsWith(`${prefix}/`));
}
const stripSlash = (path: string) => path.endsWith('/') ? path.slice(0, -1) : path;

function tokens(value: unknown, max: number, unique = true): string[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > max) return;
  return unique && new Set(value).size !== value.length ? undefined : value;
}

/** Pure manifest validation. Throws a path-free error. */
export function parseFleet(text: string): FleetConfig {
  const bad = (): never => { throw new Error('Invalid fleet manifest'); };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return bad(); }
  if (!object(raw) || !exact(raw, manifestKeys) || raw.version !== 1 || typeof raw.repo !== 'string' ||
      !/^[A-Za-z\d](?:[A-Za-z\d-]{0,38})\/[A-Za-z\d_.-]{1,100}$/u.test(raw.repo) || ['.', '..'].includes(raw.repo.split('/')[1]!) ||
      typeof raw.branch !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,159}$/u.test(raw.branch) || raw.branch.includes('..') ||
      raw.branch.includes('//') || raw.branch.endsWith('/') || raw.branch.endsWith('.lock') ||
      !integer(raw.limit, 1, ceiling) || !integer(raw.workers, 1, ceiling) ||
      !integer(raw.memoryMiB, 256, 4 * 1024 * 1024) || !Array.isArray(raw.cases) || !raw.cases.length || raw.cases.length > maxCases) return bad();
  const keys = new Set<string>(), issues = new Set<number>(), cases: FleetCase[] = [];
  for (const value of raw.cases) {
    if (!object(value) || !exact(value, caseKeys) || typeof value.key !== 'string' ||
        !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(value.key) || value.key === 'runs' || /^(?:con|prn|aux|nul|com\d|lpt\d)$/u.test(value.key) ||
        !integer(value.issue, 1, Number.MAX_SAFE_INTEGER) || !sha1(value.base) || !token(value.cause) ||
        keys.has(value.key) || issues.has(value.issue)) return bad();
    const paths = tokens(value.paths, 100), resources = tokens(value.resources, 50);
    if (!paths || !resources || !paths.every(safeFleetPath) || !resources.every(token)) return bad();
    keys.add(value.key);
    issues.add(value.issue);
    cases.push({ key: value.key, issue: value.issue, base: value.base, cause: value.cause, paths: [...paths], resources: [...resources] });
  }
  return { version: 1, repo: raw.repo, branch: raw.branch, limit: raw.limit, workers: raw.workers, memoryMiB: raw.memoryMiB, cases };
}

// ---- pinned protected files ----------------------------------------------------------

type Pin = { path: string; max: number; digest: string; meta: string };
const meta = (e: BigIntStats) => [e.dev, e.ino, e.size, e.mtimeNs, e.ctimeNs, e.nlink, e.uid, e.mode].join(':');
const changed = () => new Error('Fleet configuration changed or is unprotected');

/** Bounded read of one regular, single-link, canonical file owned by the service user (POSIX). */
function readProtected(path: string, max: number): { bytes: Buffer; pin: Pin } {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry?.isFile() || entry.nlink !== 1n || entry.size > BigInt(max)) throw changed();
  stateIO(() => checkStateFile(path));
  const uid = process.getuid?.();
  if (uid !== undefined && (entry.uid !== BigInt(uid) || (entry.mode & 0o022n) !== 0n)) throw changed();
  const fd = openSync(path, 'r');
  try {
    const open = fstatSync(fd, { bigint: true });
    if (meta(open) !== meta(entry)) throw changed();
    const bytes = Buffer.alloc(Number(open.size));
    for (let at = 0; at < bytes.length;) {
      const n = readSync(fd, bytes, at, bytes.length - at, at);
      if (!n) throw changed();
      at += n;
    }
    if (meta(fstatSync(fd, { bigint: true })) !== meta(entry)) throw changed();
    return { bytes, pin: { path, max, digest: createHash('sha256').update(bytes).digest('hex'), meta: meta(entry) } };
  } finally { closeSync(fd); }
}
const decode = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

/** Cheap inode-metadata check; small job files are additionally re-hashed. */
function unchanged(pin: Pin, rehash: boolean) {
  const now = lstatSync(pin.path, { bigint: true, throwIfNoEntry: false });
  if (!now || meta(now) !== pin.meta) throw changed();
  if (rehash && readProtected(pin.path, pin.max).pin.digest !== pin.digest) throw changed();
}

// ---- per-case validation -------------------------------------------------------------

function json(bytes: Buffer, reason: string): Record<string, unknown> {
  try { const value: unknown = JSON.parse(decode(bytes)); if (object(value)) return value; } catch { /* refused below */ }
  return refuse(reason);
}
const scoped = (rows: unknown, paths: readonly string[], key: 'before' | 'after' | 'both' = 'both') =>
  Array.isArray(rows) && rows.length > 0 && rows.length <= 100 && rows.every(row => object(row) &&
    (['before', 'after'] as const).every(k => (key !== 'both' && key !== k) || (typeof row[k] === 'string' && safeFleetPath(row[k]) && fleetPathWithin(row[k], paths))));

function validate(fleet: FleetConfig, entry: FleetCase, plans: FleetPlans, stateDir: string, files: Record<typeof stateNames[number], Buffer>) {
  const need = (ok: unknown, reason: string) => { if (!ok) refuse(reason); };
  const { triage, pilot, sonar, publisher } = plans;
  need([triage, pilot, sonar, publisher].every(c => c.stateDir === stateDir), 'state-directory');
  const scope = (() => { try { return serialScope(plans); } catch { return refuse('serial-scope'); } })();
  const { repo, target, project, id } = scope;
  const slug = fleet.repo.toLowerCase();
  need(target.repo === fleet.repo && target.issue === entry.issue, 'identity');
  need(scope.settings.commit === entry.base, 'base');
  const intake = sonar.sonarIntake!;
  need(intake.baselineSha === entry.base && intake.branch === fleet.branch && fleetPathWithin(intake.path, entry.paths), 'branch');
  need(repo.allowedPaths?.length && repo.allowedPaths.every(p => safeFleetPath(stripSlash(p)) && fleetPathWithin(stripSlash(p), entry.paths)), 'pilot-paths');
  const [pub] = publisher.repos;
  need(publisher.publish === true && publisher.repos.length === 1 && pub?.slug === repo.slug && pub.path === repo.path &&
    pub.sonarProject === project && pub.allowedPaths?.length && (!pub.defaultBranch || pub.defaultBranch === fleet.branch) &&
    pub.allowedPaths.every(p => safeFleetPath(stripSlash(p)) && fleetPathWithin(stripSlash(p), repo.allowedPaths!.map(stripSlash))), 'publisher');

  const policy = json(files['repair-policy'], 'repair-policy');
  const repos = object(policy.repos) ? policy.repos : {};
  const row = repos[repo.slug], worker = policy.repairWorker;
  need(Object.keys(repos).length === 1 && object(row) && row.base === entry.base && Array.isArray(row.paths) && row.paths.length > 0 &&
    row.paths.every((p: unknown) => safeFleetPath(p) && fleetPathWithin(p, entry.paths)) &&
    repo.allowedPaths!.length > 0 && row.paths.every((p: string) => fleetPathWithin(p, repo.allowedPaths!.map(stripSlash))) &&
    object(worker) && worker.repo === repo.slug && worker.issue === entry.issue && worker.project === project, 'repair-policy');

  const cause = json(files['sonar-cause'], 'cause');
  const finding = cause.finding;
  need(cause.version === 1 && cause.verdict === 'same-cause' && String(cause.repository).toLowerCase() === slug &&
    cause.base === entry.base && cause.issueNumber === entry.issue && cause.canonicalCase === id && cause.causeRef === entry.cause &&
    object(finding) && token(finding.id) && finding.project === project, 'cause');
  const findingId = object(finding) && typeof finding.id === 'string' ? finding.id : '';
  need(entry.resources.includes(`sonar:${findingId}`), 'resources');

  const remediation = json(files['sonar-remediation-policy'], 'remediation');
  const reviewed = (r: unknown) => object(r) && String(r.repository).toLowerCase() === slug && r.project === project &&
    r.base === entry.base && scoped(r.changes, entry.paths);
  const { scopes, diffs, patches } = remediation;
  const scopeRows: unknown[] = Array.isArray(scopes) ? scopes : [], diffRows: unknown[] = Array.isArray(diffs) ? diffs : [],
    patchRows: unknown[] = Array.isArray(patches) ? patches : [];
  need(scopeRows.length === 1 && Array.isArray(diffs) && patchRows.length > 0, 'remediation');
  const [only] = scopeRows;
  need(object(only) && String(only.repository).toLowerCase() === slug && only.project === project && only.base === entry.base &&
    only.baseBranch === fleet.branch && only.findingKey === findingId && scoped(only.files, entry.paths) &&
    Array.isArray(only.files) && only.files.some(f => object(f) && f.before === intake.path), 'remediation');
  need([...diffRows, ...patchRows].every(reviewed) && patchRows.every(p => object(p) && p.caseId === id), 'remediation');
}

// ---- loader ---------------------------------------------------------------------------

/**
 * Pins the manifest at startup and each case's files when first admitted. Nothing is read for a
 * case before the scheduler asks for it; the 10000-row manifest is only re-checked by inode
 * metadata (identity, size, ns timestamps, link count, owner, mode), never re-read.
 */
export async function loadFleet(load: (file: string) => Promise<Config>): Promise<{
  config: FleetConfig; assertConfig: () => Promise<void>; prepare: (entry: FleetCase) => Promise<FleetJob>;
}> {
  const manifest = readProtected(join(operatorStateDirectory('fleet-config'), 'fleet.json'), maxManifestBytes);
  const config = parseFleet(decode(manifest.bytes));
  const entries = new Map(config.cases.map(entry => [entry.key, entry]));
  const assertConfig = async () => unchanged(manifest.pin, false);
  const admitted = new Map<string, Promise<FleetJob>>();

  async function admit(entry: FleetCase): Promise<FleetJob> {
    const directory = operatorStateDirectory(`fleet-config/${entry.key}`);
    const stateDir = operatorStateDirectory(`fleet-jobs/${entry.key}`);
    const pins: Pin[] = [], loaded: Config[] = [];
    for (const name of configNames) {
      const path = join(directory, `${name}.json`);
      const before = readProtected(path, maxFileBytes).pin;
      loaded.push(await load(path));
      const after = readProtected(path, maxFileBytes).pin;
      if (before.digest !== after.digest || before.meta !== after.meta) throw changed();
      pins.push(after);
    }
    const [triage, pilot, sonar, publisher] = loaded as [Config, Config, Config, Config];
    const plans: FleetPlans = { triage, pilot, sonar, publisher, fleet: true };
    if (![triage, pilot, sonar, publisher].every(c => c.stateDir === stateDir)) refuse('state-directory');
    const files = {} as Record<typeof stateNames[number], Buffer>;
    for (const name of stateNames) {
      const read = readProtected(join(stateDir, `${name}.json`), maxFileBytes);
      files[name] = read.bytes;
      pins.push(read.pin);
    }
    validate(config, entry, plans, stateDir, files);
    const assertJob = async () => {
      await assertConfig();
      for (const pin of pins) unchanged(pin, true);
    };
    await assertJob();
    const fingerprint = hashTriage(['fleet-job-v1', config.repo, config.branch, entry, pins.map(pin => pin.digest)]);
    return { plans, assertConfig: assertJob, fingerprint };
  }

  async function prepare(entry: FleetCase): Promise<FleetJob> {
    await assertConfig();
    const known = entries.get(entry.key);
    if (!known || !isDeepStrictEqual(known, entry)) refuse('unknown-case');
    let job = admitted.get(known!.key);
    if (!job) {
      job = admit(known!);
      admitted.set(known!.key, job);
      job.catch(() => admitted.delete(known!.key));
    }
    const ready = await job;
    await ready.assertConfig();
    return ready;
  }
  return { config, assertConfig, prepare };
}
