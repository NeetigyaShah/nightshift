import { readSonarInventoryPage, type SonarInventoryPage } from './sonar-remediation-evidence.ts';

/**
 * #4B: local, deterministic pagination and recheck core. No HTTP, storage or queue.
 * The scoped adapter must independently read the authenticated current analysis
 * before and after each page, and once after the last page. Identity in a response
 * is not authority. Save the returned checkpoint atomically with its page receipt.
 * A completed inventory still grants no authority and must be rechecked before use.
 */
type Identity = {
  repository: string; instance: string; project: string; branch: string; sha: string; analysisId: string;
};
type Reason = 'ready-for-page' | 'awaiting-final-snapshot' | 'complete' | 'retry-later'
  | 'invalid-scope' | 'snapshot-changed' | 'invalid-page' | 'page-gap' | 'conflicting-replay'
  | 'inventory-shape-changed' | 'duplicate-finding' | 'final-check-too-early'
  | 'provider-refused' | 'retry-exhausted' | 'invalid-clock' | 'invalid-checkpoint';
export type IntakeState = Readonly<{
  anchor: Identity | null;
  status: 'collecting' | 'confirming' | 'backoff' | 'complete' | 'held';
  reason: Reason;
  pages: readonly SonarInventoryPage[];
  failures: number;
  retryAt: number | null;
  nextPage: number | null;
}>;
export type IntakeEvent = Readonly<
  { kind: 'page'; before: unknown; after: unknown; page: unknown } |
  { kind: 'confirm'; current: unknown } |
  { kind: 'provider-error'; status: number; retryAfterMs?: number }
>;

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const token = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 160 && !/[^A-Za-z0-9_.:-]/u.test(v);
function identify(v: unknown): Identity | undefined {
  if (!object(v)) return undefined;
  const { repository, instance, project, branch, sha, analysisId } = v;
  const safePath = (s: unknown) => typeof s === 'string' && s.length <= 160 &&
    s.split('/').every(part => token(part) && part !== '.' && part !== '..');
  if (typeof repository !== 'string' || repository.split('/').length !== 2 || !safePath(repository) ||
      !token(instance) || !token(project) || typeof branch !== 'string' || !safePath(branch) ||
      typeof sha !== 'string' || sha.length !== 40 || /[^a-f0-9]/u.test(sha) || sha === '0'.repeat(40) ||
      !token(analysisId)) return undefined;
  return { repository, instance, project, branch, sha, analysisId };
}
function same(v: unknown, expected: Identity) {
  const found = identify(v);
  return !!found && found.repository === expected.repository && found.instance === expected.instance &&
    found.project === expected.project && found.branch === expected.branch && found.sha === expected.sha &&
    found.analysisId === expected.analysisId;
}
const held = (state: IntakeState, reason: Reason): IntakeState => ({
  ...state, status: 'held', reason, retryAt: null, nextPage: null,
});
export function beginSonarInventory(expected: unknown): IntakeState {
  const anchor = identify(expected);
  const empty: IntakeState = { anchor: anchor ?? null, status: 'collecting', reason: 'ready-for-page',
    pages: [], failures: 0, retryAt: null, nextPage: 1 };
  return anchor ? empty : held(empty, 'invalid-scope');
}

/**
 * Recover from protected local storage, not provider input. Like Tide's exact-head
 * checks, a prior success cannot authorize work on a different revision. Replay
 * validates the saved shape, and even a finished checkpoint must be reconfirmed.
 */
export function restoreSonarInventory(expected: unknown, json: string): IntakeState {
  const initial = beginSonarInventory(expected);
  if (!initial.anchor) return initial;
  const invalid = () => held(initial, 'invalid-checkpoint');
  if (typeof json !== 'string' || json.length > 12_000_000) return invalid();
  let saved: unknown;
  try { saved = JSON.parse(json); } catch { return invalid(); }
  if (!object(saved) || !same(saved.anchor, initial.anchor) || !Array.isArray(saved.pages) ||
      saved.pages.length > 100) return invalid();
  let state = initial;
  for (const [index, page] of saved.pages.entries()) {
    if (!object(page) || page.index !== index + 1) return invalid();
    // Replaying protected receipts checks structure only, not provider freshness.
    state = advanceSonarInventory(state, { kind: 'page', before: initial.anchor, after: initial.anchor, page }, 0);
    if (state.status === 'held') return invalid();
  }
  if (saved.status === 'held') return invalid(); // Never resurrect terminal evidence.
  if (saved.nextPage !== state.nextPage) return invalid();
  if (saved.status === 'backoff') {
    const { failures, retryAt } = saved;
    if (typeof failures !== 'number' || !Number.isInteger(failures) || failures < 1 || failures > 5 ||
        typeof retryAt !== 'number' || !Number.isSafeInteger(retryAt) || retryAt < 1) return invalid();
    return { ...state, status: 'backoff', reason: 'retry-later', failures, retryAt };
  }
  if (saved.failures !== 0 || saved.retryAt !== null ||
      (saved.status !== state.status && !(saved.status === 'complete' && state.status === 'confirming'))) return invalid();
  return state;
}

export function advanceSonarInventory(state: IntakeState, event: IntakeEvent, now: number): IntakeState {
  if (!state.anchor || state.status === 'held') return state;
  if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - 60_000) return held(state, 'invalid-clock');
  if (event.kind === 'page' && (!same(event.before, state.anchor) || !same(event.after, state.anchor))) return held(state, 'snapshot-changed');
  if (event.kind === 'confirm' && !same(event.current, state.anchor)) return held(state, 'snapshot-changed');
  if (state.status === 'complete') {
    // Completed inventories are immutable, but a later contradictory receipt
    // invalidates them. An identical delivery remains harmless.
    if (event.kind !== 'page') return state;
    const replay = readSonarInventoryPage(event.page, state.anchor.analysisId);
    if (!replay) return held(state, 'invalid-page');
    const recorded = state.pages[replay.index - 1];
    return recorded && JSON.stringify(recorded) === JSON.stringify(replay)
      ? state : held(state, 'conflicting-replay');
  }
  if (state.retryAt !== null && now < state.retryAt) return state;
  if (event.kind === 'provider-error') {
    if (event.status !== 429 && (!Number.isInteger(event.status) || event.status < 500 || event.status > 599)) return held(state, 'provider-refused');
    // Renovate-style bounded retry: a temporary provider outage defers work
    // rather than laundering incomplete pages into an empty successful scan.
    const retries = state.failures + 1, retryAfter = event.retryAfterMs ?? 0;
    if (retries > 5 || !Number.isInteger(retryAfter) || retryAfter < 0 || retryAfter > 60_000) return held(state, 'retry-exhausted');
    return { ...state, failures: retries, status: 'backoff', reason: 'retry-later',
      retryAt: now + Math.max(1000 * 2 ** (retries - 1), retryAfter) };
  }
  if (event.kind === 'confirm') {
    if (state.nextPage !== null) return held(state, 'final-check-too-early');
    return { ...state, status: 'complete', reason: 'complete', retryAt: null, failures: 0 };
  }
  const page = readSonarInventoryPage(event.page, state.anchor.analysisId);
  if (!page) return held(state, 'invalid-page');
  // Persist each receipt with its cursor. Replayed delivery is harmless only
  // if the normalized evidence is identical; otherwise the snapshot is suspect.
  const recorded = state.pages[page.index - 1];
  if (recorded) return JSON.stringify(page) === JSON.stringify(recorded) ? state : held(state, 'conflicting-replay');
  if (page.index !== state.nextPage) return held(state, 'page-gap');
  const first = state.pages[0];
  if (first && (first.total !== page.total || first.pageSize !== page.pageSize)) return held(state, 'inventory-shape-changed');
  const keys = new Set(state.pages.flatMap(p => p.findings.map(f => f.key)));
  if (page.findings.some(f => keys.has(f.key))) return held(state, 'duplicate-finding');
  const next = page.index < Math.max(1, Math.ceil(page.total / page.pageSize)) ? page.index + 1 : null;
  return { ...state, pages: [...state.pages, page], failures: 0, retryAt: null, nextPage: next,
    status: next === null ? 'confirming' : 'collecting', reason: next === null ? 'awaiting-final-snapshot' : 'ready-for-page' };
}

/** Expose pages only after a separate authenticated conclusion check. */
export function completedSonarInventory(state: IntakeState): readonly SonarInventoryPage[] | undefined {
  return state.status === 'complete' ? structuredClone(state.pages) : undefined;
}

export type IntakeEligibility = Readonly<{
  /** Explicit operator-reviewed rules, in priority order, restricted to behavior-preserving work. */
  rules: readonly string[];
  impacts: readonly string[];
  paths: readonly string[];
}>;
type Exclusion = 'not-open' | 'rule-not-approved' | 'impact-not-approved' | 'path-not-approved' | 'missing-source-context';
type Selection = { status: 'held'; reason: 'inventory-unproven' | 'snapshot-changed' | 'invalid-selection-policy' } |
  { status: 'ready'; selected: SonarInventoryPage['findings'][number] | null;
    excluded: readonly Readonly<{ ref: string; reason: Exclusion }>[] };

/** Select at most one finding. This is a lead, not admission or permission to repair. */
export function selectSonarFinding(state: IntakeState, current: unknown, expected: IntakeEligibility): Selection {
  if (state.status !== 'complete' || !state.anchor) return { status: 'held', reason: 'inventory-unproven' };
  if (!same(current, state.anchor)) return { status: 'held', reason: 'snapshot-changed' };
  const safePath = (p: unknown): p is string => typeof p === 'string' && p.length <= 240 &&
    !/[\\:\u0000-\u001f\u007f]/u.test(p) && p.split('/').every(s => !!s && s !== '.' && s !== '..');
  const valid = (v: unknown, limit: number, check: (x: unknown) => boolean) => Array.isArray(v) &&
    v.length > 0 && v.length <= limit && new Set(v).size === v.length && v.every(check);
  if (!expected || !valid(expected.rules, 100, token) || !valid(expected.impacts, 20, token) ||
      !valid(expected.paths, 10_000, safePath)) return { status: 'held', reason: 'invalid-selection-policy' };
  const ranks = (values: readonly string[]) => new Map(values.map((value, index) => [value, index]));
  const rules = ranks(expected.rules), impacts = ranks(expected.impacts), paths = new Set(expected.paths);
  const excluded: { ref: string; reason: Exclusion }[] = [];
  type Ranked = { f: SonarInventoryPage['findings'][number]; rule: number; impact: number };
  let selected: Ranked | undefined;
  for (const page of state.pages) for (const f of page.findings) {
    const rule = rules.get(f.rule), impact = impacts.get(f.impact);
    const reject = (reason: Exclusion) => excluded.push({ ref: f.ref, reason });
    if (f.status !== 'open') { reject('not-open'); continue; }
    if (rule === undefined) { reject('rule-not-approved'); continue; }
    if (impact === undefined) { reject('impact-not-approved'); continue; }
    if (!paths.has(f.path)) { reject('path-not-approved'); continue; }
    if (f.context === null) { reject('missing-source-context'); continue; }
    // Compare stable ASCII keys, not page order or the host locale. Replaying
    // the same inventory after a restart should pick the same finding.
    if (!selected || rule < selected.rule || (rule === selected.rule &&
        (impact < selected.impact || (impact === selected.impact && f.key < selected.f.key)))) selected = { f, rule, impact };
  }
  return { status: 'ready', selected: selected ? { ...selected.f } : null, excluded };
}
