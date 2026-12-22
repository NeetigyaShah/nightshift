import type { Config } from './types.ts';
import { Store } from './store.ts';
import { operatorStateDirectory } from './state-path.ts';
import { fleetGitHub } from './fleet-github.ts';
import { loadFleet } from './fleet-config.ts';
import { fleetReport, scheduleFleet, type FleetPorts, type Tick } from './fleet-scheduler.ts';
import { runSerialCase } from './serial-case.ts';
import { readPilotPublication } from './pilot-outcome.ts';

type Manifest = Awaited<ReturnType<typeof loadFleet>>;
type Job = Awaited<ReturnType<Manifest['prepare']>>;

// Reconcile the independently validated publication receipt before doing any
// new triage. The issue may already be closed by a merge after a process crash.
function receipt(job: Job) {
  const { pilot } = job.plans;
  return readPilotPublication(pilot.stateDir, pilot.pilot!, pilot.repos[0]!.sonarProject!).publication;
}

export function fleetPorts(manifest: Manifest, github: ReturnType<typeof fleetGitHub>, emit: FleetPorts['emit'],
  runCase = runSerialCase, read = receipt): FleetPorts {
  const { config, prepare, assertConfig } = manifest;
  const base = () => github.base(config.repo, config.branch);
  return {
    assertConfig, emit,
    inspect: (entry, pull) => github.inspect(config.repo, config.branch, entry.issue, pull.number, pull.head),
    async tick(entry, guard, bind): Promise<Tick> {
      const job = await prepare(entry);
      await guard();
      bind(job.fingerprint);
      const previous = read(job);
      if (previous === null) return { status: 'held' };
      if (previous?.status === 'published' && previous.pullRequest) {
        return { status: 'published', pull: { number: previous.pullRequest, head: previous.candidate } };
      }
      if (previous && previous.status !== 'waiting') {
        const number = await github.recover(config.repo, config.branch, entry.issue, previous.candidate);
        if (number) return { status: 'published', pull: { number, head: previous.candidate } };
      }
      // A changed base invalidates a reviewed patch. A pending effect might have
      // reached GitHub, so never silently release its reservation on drift.
      if (await base() !== entry.base) return { status: previous ? 'held' : 'stale-base' };
      const check = async () => { await job.assertConfig(); await guard(); };
      await check();
      const result = await runCase(job.plans, check);
      const saved = read(job);
      if (saved?.status === 'published' && saved.pullRequest) {
        return { status: 'published', pull: { number: saved.pullRequest, head: saved.candidate } };
      }
      if (saved !== undefined) return { status: saved?.status === 'waiting' ? 'waiting' : 'held' };
      if (result.status === 'no-repair') return { status: 'no-repair' };
      if (result.status === 'blocked' && result.pilot && 'state' in result.pilot && result.pilot.state === 'done') return { status: 'rejected' };
      return { status: result.status === 'held' ? 'held' : 'waiting' };
    },
  };
}

export async function fleetCommand(report: boolean, load: (file: string) => Promise<Config>, emit: FleetPorts['emit']) {
  if (process.platform !== 'linux' && !report) throw new Error('Fleet requires a protected Linux worker');
  const store = new Store(operatorStateDirectory('fleet-control'));
  try {
    if (report) return fleetReport(store);
    const required = ['NIGHTCREW_TRIAGE_APP_KEY', 'NIGHTCREW_HISTORY_APP_KEY', 'NIGHTCREW_TRIAGE_WORKER_TOKEN',
      'NIGHTCREW_GITHUB_BOT_LOGIN', 'GH_TOKEN', 'SONAR_TOKEN'];
    if (required.some(key => !process.env[key]?.trim())) throw new Error('Fleet capabilities not provisioned');
    const manifest = await loadFleet(load);
    const github = fleetGitHub();
    await github.base(manifest.config.repo, manifest.config.branch);
    store.startRun();
    return await scheduleFleet(store, manifest.config, fleetPorts(manifest, github, emit));
  } finally { store.close(); }
}
