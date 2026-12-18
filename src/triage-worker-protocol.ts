import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { fixedAskArgs, limits, protocol } from './issue-triage-tirion.ts';

export type Runner = (stdin: string, deadline: number, signal: AbortSignal) => Promise<{ code: number; stdout: string }>;
const unavailable = { status: 503, body: { error: 'worker-unavailable' } };
const invalid = { status: 400, body: { error: 'invalid-request' } };
const stale = { status: 409, body: { error: 'lease-unavailable' } };
const ok = (body: object) => ({ status: 200, body });
const exact = (value: unknown, ...keys: string[]): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const noncePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = (value: string) => createHash('sha256').update(value).digest();
const probePrompt = 'Read-only worker readiness check. Use no tools. Return structured output with classification value undetermined and empty citations, labels and answers.';

type Lease = {
  nonce: string; expires: number; spent: boolean; stopped: boolean;
  controller?: AbortController; pending?: Promise<{ code: number; stdout: string }>;
};

export function createWorkerProtocol(options: { token: string; route: string; runner: Runner; now?: () => number }) {
  const { token, route, runner, now = Date.now } = options;
  if (!/^[A-Za-z0-9_.-]{16,4096}$/.test(token) || !route) throw new Error('Invalid worker configuration');
  const secret = digest(`Bearer ${token}`);
  const leases = new Map<string, Lease>();
  const probes = new Set<AbortController>();
  const args = fixedAskArgs();
  let readyUntil = 0, poisoned = false;
  const healthy = () => !poisoned && readyUntil > now();
  const authorize = (header: string | undefined) => timingSafeEqual(secret, digest(header ?? ''));
  const proof = { protocol, providerRoute: route, freshContext: true, noCheckout: true, noTools: true,
    noHostSecrets: true, providerOnlyEgress: true, privateEphemeralState: true, enforcedLimits: true };
  const sweep = () => {
    for (const [id, lease] of leases) {
      if (lease.expires <= now()) lease.controller?.abort();
      // Retain nonce-bound tombstones for bounded idempotent retries.
      if (!lease.pending && lease.expires + 120_000 <= now()) leases.delete(id);
    }
  };
  const active = () => probes.size + [...leases.values()].filter(l => l.pending !== undefined || (!l.spent && l.expires > now())).length;
  async function execute(stdin: string, budget: number, controller: AbortController, disconnect?: AbortSignal) {
    const cancel = () => controller.abort();
    disconnect?.addEventListener('abort', cancel, { once: true });
    if (disconnect?.aborted) cancel();
    const timeout = setTimeout(cancel, budget);
    try { return await runner(stdin, now() + budget, controller.signal); }
    catch { poisoned = true; throw new Error('Worker cleanup or isolation failed'); }
    finally { clearTimeout(timeout); disconnect?.removeEventListener('abort', cancel); }
  }
  async function handle(path: string, auth: string | undefined, input: unknown, disconnect?: AbortSignal) {
    if (!authorize(auth)) return { status: 401, body: { error: 'unauthorized' } };
    sweep();
    if (path === '/v1/preflight' || path === '/v1/leases') {
      const preflight = path === '/v1/preflight';
      const keys = ['protocol', 'nonce', 'providerRoute', ...(preflight ? [] : ['role', 'limits'])];
      if (!exact(input, ...keys) || input.protocol !== protocol || input.providerRoute !== route ||
          typeof input.nonce !== 'string' || !noncePattern.test(input.nonce)) return invalid;
      const { nonce } = input;
      if (preflight) {
        if (poisoned || active() >= 4 || probes.size > 0) return unavailable;
        const controller = new AbortController();
        probes.add(controller);
        try {
          const result = await execute(probePrompt, limits.wallTimeMs, controller, disconnect);
          if (controller.signal.aborted || poisoned || result.code !== 0 || Buffer.byteLength(result.stdout) > limits.stdoutBytes) return unavailable;
          const output = terminal(result.stdout);
          if (!exact(output, 'classification', 'labels', 'answers') || !empty(output.labels) || !empty(output.answers) ||
              !exact(output.classification, 'value', 'citations') || output.classification.value !== 'undetermined' ||
              !empty(output.classification.citations)) return unavailable;
          readyUntil = now() + 300_000;
          return ok({ nonce, providerReady: true, proof });
        } catch { return unavailable; }
        finally { probes.delete(controller); }
      }
      const requested = input.limits;
      if ((input.role !== 'detective' && input.role !== 'investigator') || !exact(requested, ...Object.keys(limits)) ||
          Object.entries(limits).some(([key, value]) => requested[key] !== value)) return invalid;
      if (!healthy() || active() >= 4 || leases.size >= 256) return unavailable;
      if ([...leases.values()].some(l => l.nonce === nonce)) return stale;
      const leaseId = randomUUID(), expires = now() + 90_000;
      leases.set(leaseId, { nonce, expires, spent: false, stopped: true });
      return ok({ nonce, leaseId, expiresAt: new Date(expires).toISOString(), proof: { ...proof, role: input.role } });
    }
    const match = /^\/v1\/leases\/([a-f0-9-]{36})\/(run|release)$/.exec(path);
    if (!match) return { status: 404, body: { error: 'not-found' } };
    const release = match[2] === 'release';
    if (!exact(input, ...(release ? ['nonce'] : ['nonce', 'args', 'stdin']))) return invalid;
    const lease = leases.get(match[1]!);
    if (!lease || lease.nonce !== input.nonce) return stale;
    if (release) {
      lease.spent = true;
      lease.controller?.abort();
      try { await lease.pending; } catch { return unavailable; }
      return lease.stopped ? ok({ released: true, treeStopped: true }) : unavailable;
    }
    if (lease.spent || lease.expires <= now()) return stale;
    if (!healthy()) return unavailable;
    const supplied = input.args;
    if (!Array.isArray(supplied) || supplied.length !== args.length || args.some((arg, i) => supplied[i] !== arg) ||
        typeof input.stdin !== 'string' || Buffer.byteLength(input.stdin) > limits.stdoutBytes) return invalid;
    lease.spent = true;
    lease.stopped = false;
    const controller = new AbortController();
    lease.controller = controller;
    lease.pending = execute(input.stdin, Math.min(lease.expires - now(), limits.wallTimeMs), controller, disconnect)
      .then(result => { lease.stopped = true; return result; });
    try {
      const { code, stdout } = await lease.pending;
      const completed = !controller.signal.aborted && code === 0 && Buffer.byteLength(stdout) <= limits.stdoutBytes &&
        Buffer.byteLength(JSON.stringify(stdout)) <= 500 * 1024 && !!terminal(stdout);
      return ok({ nonce: lease.nonce, providerRoute: route, treeStopped: true,
        code: completed ? 0 : 1, stdout: completed ? stdout : '' });
    } catch { return unavailable; }
    finally { lease.pending = undefined; lease.controller = undefined; }
  }
  return { authorize, handle, sweep, stop() {
    poisoned = true;
    for (const probe of probes) probe.abort();
    for (const lease of leases.values()) lease.controller?.abort();
  } };
}

const empty = (value: unknown) => Array.isArray(value) && value.length === 0;
function terminal(stdout: string): object | undefined {
  try {
    const receipt = JSON.parse(stdout);
    const output = receipt?.structured_output;
    if (receipt?.outcome?.status === 'completed' && receipt.exit_classification === 'success' &&
        typeof receipt.session_id === 'string' && /^sess_[a-zA-Z0-9_-]{4,100}$/.test(receipt.session_id) &&
        !/[\r\n]/.test(receipt.session_id) && output && typeof output === 'object' && !Array.isArray(output)) return output;
  } catch { /* malformed receipt */ }
  return undefined;
}
