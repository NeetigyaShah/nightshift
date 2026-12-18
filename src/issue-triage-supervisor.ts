import { randomUUID } from 'node:crypto';
import { record, utc, type TriageConfig } from './issue-triage-config.ts';
import { requestJson, TriageFault } from './issue-triage-http.ts';
import { createTirionIssueWorker, historyOpinion, type ConfinedTirionSupervisor } from './issue-triage-tirion.ts';

const protocol = 'nightcrew-issue-ask-v1';
const flags = ['freshContext', 'noCheckout', 'noTools', 'noHostSecrets', 'providerOnlyEgress', 'privateEphemeralState', 'enforcedLimits'] as const;
type Lease = NonNullable<Awaited<ReturnType<ConfinedTirionSupervisor['prepare']>>>;

export function createIssueSupervisor(settings: TriageConfig['worker'], secret: string | undefined, fetcher: typeof fetch = fetch) {
  if (!secret || !/^[A-Za-z0-9_.-]{16,4096}$/.test(secret)) throw new TriageFault('worker-credential-unavailable');
  const token = secret;
  const rejected = () => new TriageFault('worker-proof-unavailable');
  const post = (path: string, input: unknown, max = 8192, timeout = 10_000) =>
    requestJson(fetcher, settings.origin, path, token, { method: 'POST', input, max, timeout });
  const proven = (proof: Record<string, unknown> | undefined) => proof?.protocol === protocol &&
    proof.providerRoute === settings.route && flags.every(flag => proof[flag] === true);
  let refreshAt = 0;
  let probe: Promise<void> | undefined;
  async function checkReadiness() {
    const nonce = randomUUID();
    const reply = record(await post('/v1/preflight', { protocol, nonce, providerRoute: settings.route }, 8192, 55_000));
    if (reply?.nonce !== nonce || reply.providerReady !== true || !proven(record(reply.proof))) throw rejected();
    refreshAt = Date.now() + 240_000;
  }
  function preflight() {
    if (Date.now() < refreshAt) return Promise.resolve();
    probe ??= checkReadiness().finally(() => { probe = undefined; });
    return probe;
  }
  const supervisor: ConfinedTirionSupervisor = {
    async prepare(scope) {
      if (scope.protocol !== protocol || scope.providerRoute !== settings.route) throw rejected();
      await preflight();
      const nonce = randomUUID();
      const response = record(await post('/v1/leases', { ...scope, nonce }));
      const proof = record(response?.proof), lease = response?.leaseId;
      if (typeof lease !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(lease)) throw rejected();
      const release = async () => {
        const reply = record(await post(`/v1/leases/${lease}/release`, { nonce }));
        if (reply?.released !== true || reply.treeStopped !== true) throw rejected();
      };
      const ttl = Date.parse(utc(response?.expiresAt) ?? '') - Date.now();
      if (response?.nonce !== nonce || !proof || !proven(proof) || proof.role !== scope.role ||
          !Number.isFinite(ttl) || ttl < scope.limits.wallTimeMs || ttl > 120_000) {
        await release();
        throw rejected();
      }
      return { proof: proof as Lease['proof'], release,
        async run(command) {
          const receipt = record(await post(`/v1/leases/${lease}/run`, { nonce, ...command }, 512 * 1024, scope.limits.wallTimeMs + 5_000));
          if (!receipt || receipt.nonce !== nonce || receipt.providerRoute !== settings.route || receipt.treeStopped !== true ||
              typeof receipt.stdout !== 'string' || typeof receipt.code !== 'number' || !Number.isSafeInteger(receipt.code)) throw rejected();
          return { providerRoute: settings.route, treeStopped: true, code: receipt.code, stdout: receipt.stdout };
        },
      };
    },
  };
  const contexts = new Set<string>();
  async function opinion(role: 'detective' | 'investigator', prompt: string) {
    const result = await historyOpinion(supervisor, settings.route, role, prompt);
    if (contexts.has(result.context)) throw rejected();
    contexts.add(result.context);
    if (contexts.size > 256) contexts.delete(contexts.values().next().value!);
    return result.value;
  }
  return { worker: createTirionIssueWorker(supervisor), preflight, opinion };
}
