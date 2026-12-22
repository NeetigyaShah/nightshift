import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { sonarRemediationPolicyFile } from './sonar-remediation-reader.ts';
import { causeReceiptFile } from './sonar-case-reader.ts';
import { localTriage } from './local-triage.ts';
import { run } from './crew.ts';
import { readCaseHistory } from './case-history.ts';
import { runSerialCase } from './serial-case.ts';
import { fleetCommand } from './fleet-runtime.ts';
import { auditedShift, exportEvidence, shiftMs, type Audit } from './fleet-evidence.ts';
import { loggedCommand } from './workflow-log.ts';
import { hashTriage, validateTriageConfig } from './issue-triage-config.ts';
import { TriageFault } from './issue-triage-http.ts';
import { triageReport, type TriagePorts } from './issue-triage-runtime.ts';
import { Store, redact } from './store.ts';
import { sonarIntakeReport, validateSonarIntakeConfig, type SonarIntakePorts } from './sonar-intake-runtime.ts';
import { readPilotOutcome } from './pilot-outcome.ts';
import { publishPilot, type PilotPublicationFixture } from './pilot-publication.ts';
import { applyManualHandoff } from './pilot-handoff.ts';
import { localTriageSession, operatorLocalTriageDirectory, operatorStateDirectory, trustedStateDirectory } from './state-path.ts';
import type { Command, Config, Kind } from './types.ts';

const kinds: Kind[] = ['issue', 'sonar', 'dependency', 'flaky', 'incident', 'docs', 'pull-request', 'alert', 'config'];
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function checkCommand(value: unknown): asserts value is Command {
  if (!object(value) || typeof value.file !== 'string' || !value.file.trim() || value.file.includes('\0') || !Array.isArray(value.args) || value.args.some(arg => typeof arg !== 'string' || arg.includes('\0')) || (value.timeoutMs !== undefined && (!Number.isSafeInteger(value.timeoutMs) || Number(value.timeoutMs) <= 0))) throw new Error('Invalid command; use an executable and argument array, never a shell string');
}
function within(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}
const triageConfigProof = new WeakMap<Config, { path: string; digest: string }>();
export async function loadConfig(file: string): Promise<Config> {
  return readConfig(file, operatorStateDirectory);
}
async function readConfig(file: string, stateDirectory: (value: string) => string,
  capture?: (path: string, contents: string) => void): Promise<Config> {
  const configPath = await realpath(resolve(file));
  const contents = await readFile(configPath, 'utf8');
  const raw: unknown = JSON.parse(contents);
  if (!object(raw) || typeof raw.stateDir !== 'string' || !Array.isArray(raw.repos) || !raw.repos.length) throw new Error('Config requires stateDir and authorized repositories');
  if (raw.publish !== undefined && typeof raw.publish !== 'boolean') throw new Error('publish must be explicitly boolean');
  for (const key of ['intervalMs', 'concurrency'] as const) if (raw[key] !== undefined && (!Number.isSafeInteger(raw[key]) || Number(raw[key]) <= 0 || (key === 'concurrency' && Number(raw[key]) > 64))) throw new Error(`Invalid ${key}`);
  if (raw.tirion !== undefined && (typeof raw.tirion !== 'string' || !raw.tirion.trim())) throw new Error('Invalid worker executable');
  if (raw.scan !== undefined) checkCommand(raw.scan);
  if (raw.sonarUrl !== undefined && raw.sonarIntake === undefined) {
    if (typeof raw.sonarUrl !== 'string') throw new Error('Invalid Sonar URL');
    const url = new URL(raw.sonarUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid Sonar URL');
  }
  const stateDir = stateDirectory(raw.stateDir);
  const seen = new Set<string>();
  for (const repo of raw.repos) {
    if (!object(repo) || typeof repo.slug !== 'string' || !/^[a-z\d](?:[a-z\d-]{0,38})\/[a-z\d_.-]+$/i.test(repo.slug) || repo.slug.split('/')[1] === '.' || repo.slug.split('/')[1] === '..' || typeof repo.path !== 'string' || !isAbsolute(repo.path)) throw new Error('Invalid authorized GitHub slug or absolute checkout path');
    const key = repo.slug.toLowerCase();
    if (seen.has(key)) throw new Error('Duplicate repository authorization');
    seen.add(key);
    repo.path = await realpath(repo.path);
    if (!(await stat(repo.path as string)).isDirectory()) throw new Error('Checkout path must be a directory');
    if (within(repo.path as string, configPath) || within(repo.path as string, stateDir) || within(stateDir, repo.path as string)) throw new Error('Config and state must be outside target checkouts');
    if (repo.enabled !== undefined && (!Array.isArray(repo.enabled) || repo.enabled.some(kind => !kinds.includes(kind as Kind)))) throw new Error('Invalid source kind');
    for (const field of ['allowedPaths', 'uiPaths'] as const) {
      const paths = repo[field];
      if (paths !== undefined && (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !path || isAbsolute(path) || /^[a-z]:/i.test(path) || path.split(/[\\/]/).some(part => part === '..' || part === '.git') || path.includes('\0')))) throw new Error(`Invalid ${field}`);
    }
    for (const field of ['defaultBranch', 'sonarProject'] as const) if (repo[field] !== undefined && (typeof repo[field] !== 'string' || !repo[field])) throw new Error(`Invalid ${field}`);
    for (const field of ['allowPrRepairs', 'closeDuplicates'] as const) if (repo[field] !== undefined && typeof repo[field] !== 'boolean') throw new Error(`Invalid ${field}`);
    for (const field of ['repro', 'flake'] as const) if (repo[field] !== undefined) checkCommand(repo[field]);
    if (repo.checks !== undefined) { if (!Array.isArray(repo.checks)) throw new Error('checks must be an array'); repo.checks.forEach(checkCommand); }
    if (repo.browser !== undefined) {
      if (!object(repo.browser) || !Array.isArray(repo.browser.routes) || repo.browser.routes.some(route => typeof route !== 'string')) throw new Error('Invalid browser configuration');
      checkCommand(repo.browser.command);
    }
    if (repo.feeds !== undefined && (!object(repo.feeds) || Object.entries(repo.feeds).some(([kind, path]) => !['incident', 'alert', 'config'].includes(kind) || typeof path !== 'string' || !isAbsolute(path)))) throw new Error('Feeds require absolute file paths');
  }
  if (raw.pilot !== undefined) {
    const pilot = raw.pilot;
    if (!object(pilot) || Object.keys(pilot).some(key => !['repo', 'issue'].includes(key)) ||
        typeof pilot.repo !== 'string' || !seen.has(pilot.repo.toLowerCase()) ||
        !Number.isSafeInteger(pilot.issue) || Number(pilot.issue) < 1 || raw.publish === true) {
      throw new Error('Pilot requires an allowlisted repo and positive issue number; publishing must be disabled');
    }
  }
  const config = { ...raw, stateDir, publish: raw.publish === true } as Config;
  if (raw.sonarIntake !== undefined) validateSonarIntakeConfig(config);
  if (raw.triage !== undefined) {
    config.triage = validateTriageConfig(config);
    triageConfigProof.set(config, { path: configPath, digest: hashTriage(contents) });
  }
  capture?.(configPath, contents);
  return config;
}

async function pilotPublish(flags: string[], fixture?: PilotPublicationFixture) {
  const keys = ['pilot-config', 'config', 'base', 'candidate'];
  const values = new Map<string, string>();
  const usage = () => new Error('Usage: pilot-publish --pilot-config PATH --config PATH --base FULL_SHA --candidate FULL_SHA');
  if (flags.length !== 2 * keys.length) throw usage();
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i]!, key = flag.slice(2), value = flags[i + 1]!;
    if (!flag.startsWith('--') || !keys.includes(key) || values.has(key) || !value || value.startsWith('--')) throw usage();
    values.set(key, value);
  }
  async function load(key: string) {
    let path = '', fingerprint = '';
    const config = await readConfig(values.get(key)!, fixture ? trustedStateDirectory : operatorStateDirectory,
      (loadedPath, contents) => { path = loadedPath; fingerprint = hashTriage(contents); });
    return { config, path, binding: hashTriage(JSON.stringify([path, fingerprint, config])) };
  }
  try {
    const pilot = await load('pilot-config'), publisher = await load('config');
    if (pilot.path === publisher.path) return { status: 'blocked', reason: 'invalid-scope-or-pins' } as const;
    const assertConfig = async () => {
      if ((await load('pilot-config')).binding !== pilot.binding || (await load('config')).binding !== publisher.binding) {
        throw new Error('Publication configuration changed');
      }
    };
    return await loggedCommand(pilot.config.stateDir, 'pilot-publish', () =>
      publishPilot(pilot.config, publisher.config, { base: values.get('base')!, candidate: values.get('candidate')! }, { assertConfig, fixture }),
    pilot.config.pilot?.issue);
  } catch { return { status: 'blocked', reason: 'invalid-scope-or-pins' } as const; }
}

export async function main(args = process.argv.slice(2), options: { triagePorts?: TriagePorts; sonarIntakePorts?: SonarIntakePorts; pilotPublicationFixture?: PilotPublicationFixture; print?: (line: string) => void } = {}): Promise<void> {
  const print = options.print ?? console.log;
  const [action, ...flags] = args;
  if (action === 'fleet-export') {
    if (flags.length !== 2 || flags[0] !== '--run') throw new Error('Usage: fleet-export --run RUN_UUID');
    const store = new Store(operatorStateDirectory('fleet-control'));
    try { print(exportEvidence(store, flags[1]!)); } finally { store.close(); }
    return;
  }
  if (action === 'fleet-shift' || action === 'fleet-report') {
    if (flags.length) throw new Error(`Usage: ${action} (no path arguments)`);
    const report = await fleetCommand(action === 'fleet-report', loadConfig, event => print(redact(event)));
    print(redact({ time: new Date().toISOString(), event: 'fleet.report', ...report }));
    return;
  }
  if (action === 'case-run' || action === 'case-shift') {
    if (flags.length) throw new Error(`Usage: ${action} (no path arguments)`);
    const unattended = action === 'case-shift';
    const directory = operatorStateDirectory('serial-config');
    const names = ['triage.json', 'pilot.json', 'sonar.json'];
    if (unattended) names.push('publisher.json');
    const paths = names.map(name => resolve(directory, name));
    const pins = new Map<string, { path: string; digest: string }>();
    const load = (file: string) => readConfig(file, operatorStateDirectory, (path, text) => pins.set(file, { path, digest: hashTriage(text) }));
    const [triage, pilot, sonar, publisher] = await Promise.all(paths.map(async path => {
      if (await realpath(path) !== path) throw new Error('Serial configuration must not be redirected');
      if (unattended) {
        const entry = await lstat(path), uid = process.getuid?.();
        if (!entry.isFile() || entry.nlink !== 1 || uid === undefined || entry.uid !== uid || (entry.mode & 0o022)) {
          throw new Error('Shift requires protected operator files on Linux');
        }
      }
      return load(path);
    }));
    if (!triage || !pilot || !sonar || new Set(Array.from(pins.values(), pin => pin.path)).size !== paths.length) {
      throw new Error('Expected separate serial configurations');
    }
    if (unattended) {
      if (publisher?.publish !== true || publisher.stateDir !== pilot.stateDir) throw new Error('Missing matching shift publisher configuration');
      for (const name of [sonarRemediationPolicyFile, causeReceiptFile]) {
        const policy = resolve(pilot.stateDir, name);
        const entry = await lstat(policy);
        if (!entry.isFile() || entry.nlink !== 1 || entry.size > 1024 * 1024 || await realpath(policy) !== policy ||
            entry.uid !== process.getuid?.() || (entry.mode & 0o022)) throw new Error('Shift requires protected remediation and cause approvals');
        pins.set(policy, { path: policy, digest: hashTriage(await readFile(policy, 'utf8')) });
      }
    }
    const assertConfig = async () => {
      for (const [file, pin] of pins) {
        const path = await realpath(file);
        if (unattended) {
          const entry = await lstat(file);
          if (!entry.isFile() || entry.nlink !== 1 || entry.uid !== process.getuid?.() ||
              (entry.mode & 0o022) || entry.size > 1024 * 1024) throw new TriageFault('operator-config-changed');
        }
        if (path !== pin.path || pin.digest !== hashTriage(await readFile(path, 'utf8'))) throw new TriageFault('operator-config-changed');
      }
    };
    const target = pilot.pilot;
    if (!target || !triage.triage) throw new Error('Serial case requires a pinned issue');
    const entry = { issue: target.issue, base: triage.triage.commit };
    const execute = async (audit?: Audit) => {
      const end = performance.now() + (audit ? shiftMs : 0);
      do {
        const result = await runSerialCase({ triage, pilot, sonar, publisher,
          record: stage => audit?.record(entry, stage) }, assertConfig);
        const publication = result.publication;
        if (publication?.status === 'published') audit?.record(entry, 'published', { number: publication.pullRequest, head: publication.candidate });
        else if (result.status === 'no-repair' || result.status === 'held' || result.status === 'waiting') audit?.record(entry, result.status);
        print(redact({ time: new Date().toISOString(), event: 'case.tick', ...result }));
        const remaining = end - performance.now();
        if (!audit || remaining <= 0) break;
        await delay(Math.ceil(Math.min(60_000, remaining)));
      } while (performance.now() < end);
    };
    if (!unattended) return loggedCommand(pilot.stateDir, action, () => execute(), target.issue);
    const control = new Store(operatorStateDirectory('fleet-control'));
    try {
      // Legacy case-shift may triage other issues; associate their steps with their actual subjects.
      await auditedShift(control, target.repo, audit => audit.trace(entry, () => execute(audit), true));
    } finally { control.close(); }
    return;
  }
  if (action === 'pilot-publish') {
    print(redact({ time: new Date().toISOString(), event: 'pilot.publication-handoff', ...await pilotPublish(flags, options.pilotPublicationFixture) }));
    return;
  }
  if (action === 'pilot-handoff') {
    const [kind, ...rest] = flags;
    const keys = kind === 'approve' ? ['config', 'scenario', 'base', 'baseline'] :
      kind === 'record' ? ['config', 'handoff', 'base', 'candidate'] :
      kind === 'withdraw' ? ['config', 'handoff'] : [];
    const values: Record<string, string> = {};
    const usage = () => new Error('Use pilot-handoff approve, record or withdraw with exactly its documented options');
    if (!keys.length || rest.length !== 2 * keys.length) throw usage();
    for (let i = 0; i < rest.length; i += 2) {
      const name = rest[i]!.slice(2), value = rest[i + 1];
      if (!rest[i]!.startsWith('--') || !keys.includes(name) || Object.hasOwn(values, name) || !value || value.startsWith('--')) throw usage();
      values[name] = value;
    }
    const config = await loadConfig(values.config!);
    const { base, scenario, baseline, handoff, candidate } = values;
    if (kind === 'record' && process.stdin.isTTY) throw new Error('Supply the reviewed Tirion result-json on standard input');
    const status = await loggedCommand(config.stateDir, action, () => applyManualHandoff(config,
      kind === 'approve' ? { kind, base, scenario, baseline } :
        kind === 'record' ? { kind, base, handoff, candidate, result: process.stdin } : { kind: 'withdraw', handoff }), config.pilot?.issue);
    print(redact({ time: new Date().toISOString(), event: 'pilot.manual-handoff', ...status }));
    return;
  }
  if (action === 'local-triage') {
    const { values } = parseArgs({ args: flags, options: {
      snapshot: { type: 'string' }, 'state-dir': { type: 'string' }, doc: { type: 'string', multiple: true }, 'pause-after-detective': { type: 'boolean' },
    } });
    if (!values.snapshot || !values['state-dir']) throw new Error('Usage: local-triage --snapshot PATH --state-dir DIRECTORY [--doc REPO_PATH] [--pause-after-detective]');
    const checkout = await realpath(fileURLToPath(new URL('..', import.meta.url)));
    const session = localTriageSession(values['state-dir']);
    const stateDir = operatorLocalTriageDirectory();
    if (within(checkout, stateDir) || within(stateDir, checkout)) throw new Error('Local triage state must be outside the NightCrew checkout');
    const { note, ...status } = await loggedCommand(stateDir, action, () => localTriage({
      snapshot: resolve(values.snapshot!), stateDir, session, checkout, docs: values.doc ?? [], pause: values['pause-after-detective'] === true }));
    print(redact({ time: new Date().toISOString(), event: 'local-triage.result', ...status }));
    if (note) print(JSON.parse(redact(note)));
    return;
  }
  if (!['run', 'report', 'case-history'].includes(action ?? '')) throw new Error('Usage: run --config PATH [--once] | report --config PATH | case-history --config PILOT | case-run | case-shift | pilot-publish --pilot-config PATH --config PATH --base FULL_SHA --candidate FULL_SHA | pilot-handoff approve|record|withdraw | local-triage --snapshot PATH --state-dir DIRECTORY');
  let file: string | undefined;
  let once = false;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--config' && !file && flags[i + 1] && !flags[i + 1]!.startsWith('--')) file = flags[++i];
    else if (flags[i] === '--once' && action === 'run' && !once) once = true;
    else throw new Error('Invalid or duplicate CLI option');
  }
  if (!file) throw new Error('--config is required');
  // The executable never supplies ports. Fixture authority is an in-process capability,
  // not a field in the JSON config or a switch/environment setting.
  const config = options.triagePorts?.fixtureState === true || options.sonarIntakePorts?.fixtureState === true
    ? await readConfig(file, trustedStateDirectory)
    : await loadConfig(file);
  if (action === 'case-history') {
    if (!config.pilot) throw new Error('Case history requires a scoped pilot configuration');
    print(redact({ event: 'case.history', history: readCaseHistory(config.stateDir, config.pilot.repo, config.pilot.issue) ?? null }));
    return;
  }
  if (action === 'run') {
    const proof = triageConfigProof.get(config);
    const assertPolicy = proof ? async () => {
      try {
        const path = await realpath(resolve(file));
        if (path === proof.path && hashTriage(await readFile(path, 'utf8')) === proof.digest) return;
      } catch { /* An unreadable or replaced config revokes dispatch. */ }
      throw new TriageFault('operator-config-changed');
    } : undefined;
    await loggedCommand(config.stateDir, action, () => run(config, {
      once, triagePorts: { ...options.triagePorts, assertPolicy }, sonarIntakePorts: options.sonarIntakePorts }), config.pilot?.issue);
    return;
  }
  const time = new Date().toISOString();
  if (config.sonarIntake !== undefined) {
    print(redact({ time, event: 'morning.report', ...sonarIntakeReport(config) }));
    return;
  }
  if (config.triage) {
    print(redact({ time, event: 'morning.report', ...triageReport(config, options.triagePorts?.fixtureState) }));
    return;
  }
  if (config.pilot) {
    const project = config.repos.find(repo => repo.slug.toLowerCase() === config.pilot!.repo.toLowerCase())?.sonarProject;
    print(redact({ time, event: 'morning.report', pilot: readPilotOutcome(config.stateDir, config.pilot, project) }));
    return;
  }
  const store = new Store(config.stateDir);
  try { print(redact({ time, event: 'morning.report', entries: store.report() })); }
  finally { store.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(redact({ time: new Date().toISOString(), event: 'fatal', message: error instanceof Error ? error.message : String(error) })); process.exitCode = 1; });
}
