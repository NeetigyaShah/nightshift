import { join } from 'node:path';
import { createWorkQueue, createWorkQueueSqliteEventStore } from '@future-agi/omega-core';
import { run, type Services } from '../../src/crew.ts';
import { Store } from '../../src/store.ts';
import type { Config, Signal } from '../../src/types.ts';

const [root, phase] = process.argv.slice(2);
if (!root || (phase !== 'interrupt' && phase !== 'resume')) throw new Error('Invalid test worker invocation');
const stateDir = join(root, 'state');
const repo = { slug: 'fixture/local', path: root, sonarProject: 'fixture' };
const config: Config = { stateDir, repos: [repo], pilot: { repo: repo.slug, issue: 1 }, publish: false, concurrency: 1 };
const signal: Signal = { kind: 'issue', id: '1', issue: 1, repo: repo.slug, title: 'Fixture issue', detail: 'Functional test fixture', evidence: ['local test'] };
const base = 'a'.repeat(40), sha = 'b'.repeat(40);
const forbidden = (): never => { throw new Error('Completed or forbidden stage ran on resume'); };
const store = new Store(stateDir);
const now = phase === 'interrupt' ? Date.now : () => Date.now() + 180_000;
const eventStore = createWorkQueueSqliteEventStore({ databasePath: join(stateDir, 'queue.sqlite') });
const queue = createWorkQueue({ eventStore, now });
const services: Services = {
  preflightPilot: async () => {},
  discover: async () => ({ signals: [signal], errors: [] }),
  history: phase === 'resume' ? forbidden : async () => ({ related: [], merges: [], priorFixes: [] }),
  assess: phase === 'resume' ? forbidden : async () => ({ disposition: 'repair', reason: 'Fixture failure', rootCause: 'Fixture cause',
    acceptance: { base, expected: 'new', observed: 'old', scenario: 'fixture' }, evidence: ['fixture'], allowedPaths: ['src/example.ts'] }),
  repair: phase === 'resume' ? forbidden : async () => ({ base, sha, worktree: root,
    vortex: { candidate: sha, project: 'fixture', diffSha256: 'c'.repeat(64), status: 'passed', evidenceRef: `sha256:${'d'.repeat(64)}` } }),
  verify: async (_config, _repo, _signal, _assessment, candidate) => {
    if (candidate.sha !== sha) throw new Error('Candidate changed across restart');
    if (phase === 'interrupt') {
      process.send?.('inspector-started');
      await new Promise<void>(() => { setInterval(() => {}, 1000).unref(); process.on('message', () => {}); });
    }
    return { passed: true, reason: 'Fixture verification', evidence: [sha] };
  },
  publish: forbidden,
};
try { await run(config, { once: true, store, queue, services }); }
finally { eventStore.close?.(); store.close(); }
