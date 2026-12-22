import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pilotPublicationStage, readPilotPublication, type PilotApproval, type PilotPublicationReceipt } from './pilot-outcome.ts';
import { publish, publisherCapabilities } from './publisher.ts';
import { confirmLinkedCase, linkedRemediation } from './linked-remediation.ts';
import { productionCaseEvidence } from './sonar-case-reader.ts';
import { approvedScan, remediationReader } from './sonar-remediation-reader.ts';
import type { SonarCaseEvidence } from './sonar-case-admission.ts';
import { assertPilotBinding } from './repair.ts';
import { trustedStateDirectory } from './state-path.ts';
import { Store } from './store.ts';
import { step } from './workflow-log.ts';
import type { Config, RepoConfig, Signal } from './types.ts';

// The executable never supplies fixture ports. Even tests use the real guarded publisher.
export type PilotPublicationFixture = {
  capabilities: NonNullable<Parameters<typeof publish>[8]>;
  assertPilotBinding: typeof assertPilotBinding;
  caseEvidence?: SonarCaseEvidence;
};
type Pins = { base: string; candidate: string };
type Refusal = 'invalid-scope-or-pins' | 'approval-unavailable' | 'case-busy' | 'authority-changed' | 'publisher-blocked' | 'handoff-unavailable';
type Outcome = { status: 'waiting'; base: string; candidate: string } |
  { status: 'published'; base: string; candidate: string; pullRequest: number } |
  { status: 'blocked'; reason: Refusal };
const blocked = (reason: Refusal): Outcome => ({ status: 'blocked', reason });
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = /^[a-f0-9]{40}(?![\s\S])/;
const proofRef = /^proof:[a-f0-9]{64}(?![\s\S])/;
const leaseMs = 120_000;
const publisherKeys = ['stateDir', 'repos', 'publish', 'scan', 'sonarUrl'];
const repoKeys = ['slug', 'path', 'defaultBranch', 'sonarProject', 'allowedPaths', 'checks'];

function inside(parent: string, child: string) {
  const path = relative(parent, child);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

function scope(pilotConfig: Config, config: Config, pins: Pins) {
  const pilot = pilotConfig.pilot;
  const pilotRepo = pilot && pilotConfig.repos.find(repo => repo.slug.toLowerCase() === pilot.repo.toLowerCase());
  const [repo] = config.repos;
  if (!pilot || !pilotRepo || pilotConfig.triage !== undefined || pilotConfig.publish !== false ||
      !Number.isSafeInteger(pilot.issue) || pilot.issue < 1 || (pilotRepo.enabled && !pilotRepo.enabled.includes('issue')) ||
      config.publish !== true || config.repos.length !== 1 || !repo || !Object.keys(config).every(key => publisherKeys.includes(key)) ||
      !Object.keys(repo).every(key => repoKeys.includes(key)) || repo.slug !== pilotRepo.slug || repo.path !== pilotRepo.path ||
      !repo.sonarProject?.trim() || repo.sonarProject !== pilotRepo.sonarProject || !repo.allowedPaths?.length ||
      !repo.checks?.length || !isDeepStrictEqual(repo.checks, pilotRepo.checks) || !config.scan || !config.sonarUrl ||
      config.stateDir !== pilotConfig.stateDir || !isAbsolute(repo.path) || inside(repo.path, config.stateDir) || inside(config.stateDir, repo.path) ||
      !sha.test(pins.base) || !sha.test(pins.candidate) || /^0+$/.test(pins.base) || /^0+$/.test(pins.candidate) || pins.base === pins.candidate) return;
  return { pilot, pilotRepo, repo, project: repo.sonarProject };
}

async function canonicalDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path) !== path) throw new Error('Noncanonical checkout');
}

async function assertCheckout(state: string, repo: RepoConfig, approval: PilotApproval) {
  const repairRoot = join(trustedStateDirectory(state), 'repair');
  const repoRoot = join(repairRoot, digest(repo.slug).slice(0, 24));
  const worktree = join(repoRoot, `case-${approval.caseId}-r${approval.round}`);
  if (worktree !== approval.repair.worktree) throw new Error('Checkout does not belong to the approved round');
  for (const dir of [repo.path, repairRoot, repoRoot, worktree, join(worktree, '.git')]) await canonicalDirectory(dir);
  const checkpoint = worktree + '.json';
  const stat = await lstat(checkpoint);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 131072) throw new Error('Unsafe ready checkout receipt');
  const proofs = approval.assessment.evidence.filter(entry => proofRef.test(entry));
  if (proofs.length !== 1 || !isDeepStrictEqual(JSON.parse(await readFile(checkpoint, 'utf8')), {
    phase: 'ready', key: proofs[0]!.slice('proof:'.length), worktree, sha: approval.repair.sha, vortex: approval.repair.vortex,
  })) throw new Error('Ready checkout receipt does not match the approved round');
}

/** Operator action only: nothing in the pilot run or its report calls this service. */
export async function publishPilot(pilotConfig: Config, config: Config, pins: Pins,
  options: { assertConfig: () => Promise<void>; fixture?: PilotPublicationFixture; preapprovedPatch?: true }): Promise<Outcome> {
  try {
    const selected = scope(pilotConfig, config, pins);
    if (!selected) { step('pilot-publication-scope', 'blocked'); return blocked('invalid-scope-or-pins'); }
    const { pilot, pilotRepo, repo, project } = selected;
    step('pilot-publication-scope', 'confirmed', pilot.issue);
    const read = () => readPilotPublication(config.stateDir, pilot, project);
    const { approval, publication } = read();
    if (!approval || approval.repair.base !== pins.base || approval.repair.sha !== pins.candidate ||
        publication === null) { step('pilot-publication-approval', 'blocked', pilot.issue); return blocked('approval-unavailable'); }
    step('pilot-publication-approval', 'confirmed', pilot.issue);

    const store = new Store(config.stateDir);
    try {
      const readLink = () => linkedRemediation(store, config, pilot, pins.base);
      const link = readLink();
      if (options.preapprovedPatch && !link) { step('pilot-publication-approval', 'blocked', pilot.issue); return blocked('approval-unavailable'); }
      const publisher = digest(link ? [config, link] : config);
      if (publication && publication.publisher !== publisher) { step('pilot-publication-authority', 'blocked', pilot.issue); return blocked('authority-changed'); }
      const lease = store.claim(`${repo.slug.toLowerCase()}:issue:${pilot.issue}`, approval.caseId, leaseMs);
      if (!lease) { step('pilot-publication-lease', 'blocked', pilot.issue); return blocked('case-busy'); }
      step('pilot-publication-lease', 'confirmed', pilot.issue);
      let alive = true;
      const timer = setInterval(() => { try { lease.renew(); } catch { alive = false; } }, leaseMs / 3);
      const assertOwned = () => {
        if (!alive) throw new Error('Pilot publication lease lost');
        lease.assert();
      };
      let saved = publication;
      const assertSnapshot = () => {
        assertOwned();
        const current = read();
        if (!isDeepStrictEqual(readLink(), link) || current.approval?.fingerprint !== approval.fingerprint || !isDeepStrictEqual(current.publication, saved)) {
          throw new Error('Pilot publication approval changed');
        }
        assertOwned();
      };
      let vetoed = false, authorityConfirmed = false;
      const beforeWrite = async () => {
        try {
          assertSnapshot();
          await options.assertConfig();
          await (options.fixture?.assertPilotBinding ?? assertPilotBinding)(pilotConfig, pilotRepo, approval.scenario, approval.assessment.allowedPaths);
          await assertCheckout(config.stateDir, repo, approval);
          if (link) {
            const reader = options.fixture ? options.fixture.caseEvidence : productionCaseEvidence(config);
            if (!reader) throw new Error('Missing independent cause review');
            await confirmLinkedCase(link, reader, pilot.issue, store.signal(approval.caseId).id);
          }
          assertSnapshot();
          // The publisher repeats this check before every write; trace only the first confirmation.
          if (!authorityConfirmed) { authorityConfirmed = true; step('pilot-publication-authority', 'confirmed', pilot.issue); }
        } catch { vetoed = true; step('pilot-publication-authority', 'blocked', pilot.issue); throw new Error('Pilot publication authority changed or could not be revalidated'); }
      };
      const record = (status: PilotPublicationReceipt['status'], pullRequest?: number) => {
        assertSnapshot();
        const next = { approval: approval.fingerprint, publisher, base: pins.base, candidate: pins.candidate, status,
          ...(pullRequest === undefined ? {} : { pullRequest }) };
        store.save(approval.caseId, pilotPublicationStage, next);
        saved = next;
        step('pilot-publication-receipt', status === 'pending' ? 'started' : status === 'published' ? 'completed' : status === 'waiting' ? 'waiting' : 'blocked', pilot.issue);
      };
      try {
        await beforeWrite();
        if (saved?.status === 'published' && saved.pullRequest) {
          step('pilot-publication-receipt', 'skipped', pilot.issue);
          return { status: 'published', base: pins.base, candidate: pins.candidate, pullRequest: saved.pullRequest };
        }
        if (!saved) {
          store.db.exec('BEGIN IMMEDIATE');
          try { record('pending'); store.db.exec('COMMIT'); }
          catch (error) { store.db.exec('ROLLBACK'); throw error; }
        }
        // These exact-SHA entries come from the two validated scenario observations,
        // not from operator pins or an imported/assumed pass. Retain inspector evidence.
        const { before, after, assessment } = approval;
        const verification = { ...approval.verification, evidence: [...approval.verification.evidence,
          `${before.sha} ${before.id}: ${before.outcome} [${before.evidenceRef}]`,
          `${after.sha} ${after.id}: ${after.outcome} [${after.evidenceRef}]`] };
        const signal: Signal = { id: approval.caseId, kind: link ? 'sonar' : 'issue', issue: pilot.issue, repo: repo.slug,
          base: before.sha, title: `Issue #${pilot.issue}`, detail: '', evidence: [] };
        const capabilities = options.fixture?.capabilities ?? publisherCapabilities();
        const ports = { ...capabilities };
        if (link) {
          const finding = link.pin.finding;
          if (options.preapprovedPatch) {
            ports.approveScan = anchor => anchor.baseBranch === link.branch &&
              approvedScan(config, anchor, approval.repair.vortex.diffSha256, link.rule);
          }
          signal.data = { key: finding.id, version: finding.version };
          const acquire = options.fixture ? capabilities.remediation : remediationReader(config,
            options.preapprovedPatch ? { inspectedPatch: approval.repair.vortex.diffSha256 } : undefined);
          ports.remediation = async anchor => {
            const packet = await acquire?.(anchor);
            if (!packet || packet.scope.instance !== link.pin.instance || packet.scope.rule !== link.rule ||
                anchor.baseBranch !== link.branch || packet.evidence.before.id !== finding.analysis ||
                packet.evidence.current.finding?.path !== link.path) return;
            return packet;
          };
        }
        // The policy permits a path itself or descendants; the publisher spells
        // subtree rules with a trailing slash and intersects them with its own allowlist.
        step('pilot-publication-publisher', 'started', pilot.issue);
        const result = await publish(config, repo, signal, { ...assessment, allowedPaths: assessment.allowedPaths.flatMap(path => [path, `${path}/`]) },
          approval.caseId, assertOwned, approval.repair, verification, ports, beforeWrite);
        step('pilot-publication-publisher', result.status === 'published' ? 'completed' : result.status === 'waiting' ? 'waiting' : 'blocked', pilot.issue);
        if (result.status === 'published') {
          const prefix = `https://github.com/${repo.slug}/pull/`;
          const number = result.url?.startsWith(prefix) ? result.url.slice(prefix.length) : '';
          const pullRequest = Number(number);
          if (/^[1-9][0-9]*$/u.test(number) && Number.isSafeInteger(pullRequest) && String(pullRequest) === number) {
            record('published', pullRequest);
            return { status: 'published', base: pins.base, candidate: pins.candidate, pullRequest };
          }
        }
        if (result.status === 'waiting') {
          record('waiting');
          return { status: 'waiting', base: pins.base, candidate: pins.candidate };
        }
        record('blocked');
        return blocked(vetoed ? 'authority-changed' : 'publisher-blocked');
      } catch { if (!vetoed) step('pilot-publication-handoff', 'failed', pilot.issue); return blocked(vetoed ? 'authority-changed' : 'handoff-unavailable'); }
      finally { clearInterval(timer); lease.release(); }
    } finally { store.close(); }
  } catch { step('pilot-publication-handoff', 'failed'); return blocked('handoff-unavailable'); }
}
