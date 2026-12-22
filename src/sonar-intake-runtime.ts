import { createHash } from 'node:crypto';
import { advanceSonarInventory as advance, beginSonarInventory as begin, restoreSonarInventory as restore,
  selectSonarFinding, type IntakeState } from './sonar-intake-evidence.ts';
import { reviewSonarCase, saveSonarCaseLink, type CaseLink, type CaseLinkRefusal, type SonarCaseEvidence } from './sonar-case-admission.ts';
import { productionCaseEvidence } from './sonar-case-reader.ts';
import { linkedPilotInspection } from './sonar-pilot-inspection.ts';
import type { Finding } from './sonar-remediation-evidence.ts';
import { Store } from './store.ts';
import type { Config } from './types.ts';
import { step } from './workflow-log.ts';

export type SonarIntakePorts = { fetch?: typeof fetch; env?: NodeJS.ProcessEnv; fixtureState?: boolean;
  caseEvidence?: SonarCaseEvidence };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/u.test(v);
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{40}$/u.test(v) && !/^0+$/u.test(v);
const path = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max &&
  v.split('/').every(p => /^[A-Za-z0-9_.-]+$/u.test(p) && !['.', '..', '.git'].includes(p.toLowerCase()));
// Repository file paths may hold spaces and brackets (route files such as `[id].ts`); repo and
// branch names keep the strict `path` grammar. Only separators, traversal and control bytes are refused.
const filePath = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max &&
  !/[\\:\u0000-\u001f\u007f]/u.test(v) &&
  v.split('/').every(p => p.length > 0 && p.trim() === p && !['.', '..', '.git'].includes(p.toLowerCase()));
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
class Fault extends Error {
  readonly status: number;
  constructor(reason: string, status = 0) { super(reason); this.status = status; }
}
const invalid = (): never => { throw new Fault('provider-evidence-invalid'); };
export function validateSonarIntakeConfig(config: Config) {
  const mode = config.sonarIntake;
  const repo = config.repos[0];
  const base = typeof config.sonarUrl === 'string' ? URL.parse(config.sonarUrl) : null;
  if (!object(mode) || Object.keys(mode).some(k => !['branch', 'baselineSha', 'rule', 'path'].includes(k)) ||
      !path(mode.branch, 160) || !filePath(mode.path, 240) || !sha(mode.baselineSha) || !token(mode.rule) ||
      !/^[\w.-]+:[\w.-]+$/u.test(mode.rule) || /security/i.test(mode.rule.split(':')[0]!) ||
      config.publish === true || config.pilot !== undefined || config.triage !== undefined ||
      Object.keys(config).some(k => !['sonarIntake', 'repos', 'stateDir', 'publish', 'intervalMs', 'sonarUrl'].includes(k)) ||
      config.repos.length !== 1 || !repo || !path(repo.slug, 160) || repo.slug.split('/').length !== 2 || !token(repo.sonarProject) ||
      Object.keys(repo).some(k => !['path', 'slug', 'sonarProject', 'enabled'].includes(k)) ||
      (repo.enabled !== undefined && (!Array.isArray(repo.enabled) || repo.enabled.length !== 0)) ||
      !base || base.protocol !== 'https:' || base.username || base.password || base.href.includes('?') || base.href.includes('#')) {
    throw new Error('Invalid exclusive read-only Sonar intake configuration');
  }
  const identity = { repository: repo.slug, instance: digest([base.origin, base.pathname.replace(/\/$/, '')]),
    project: repo.sonarProject, branch: mode.branch, sha: mode.baselineSha };
  return { base, identity, rule: mode.rule, path: mode.path, key: digest(['sonar-intake-v1', identity, mode.rule, mode.path]) };
}
type Scope = ReturnType<typeof validateSonarIntakeConfig>;
type Anchor = NonNullable<IntakeState['anchor']>;
const pageSize = 100;
const eligibleImpacts = ['CODE_SMELL', 'MAINTAINABILITY', 'CODE_SMELL:MAINTAINABILITY'];
// Keep the existing checkpoint fingerprint order independent of provider order and locale.
const impactOrder = ['MAINTAINABILITY', 'RELIABILITY', 'SECURITY'];

async function readBody(response: Response, max: number): Promise<string> {
  if (!response.body || Number(response.headers.get('content-length')) > max) {
    void response.body?.cancel().catch(() => {});
    throw new Fault('response-size-or-format');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > max) throw new Fault('response-size-or-format');
      chunks.push(chunk.value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    void reader.cancel().catch(() => {});
    throw new Fault('response-size-or-format');
  } finally { reader.releaseLock(); }
}

function normalizeStatus(row: Record<string, unknown>): Finding['status'] {
  const map = (s: unknown): Finding['status'] | undefined => {
    switch (s) {
      case 'OPEN': case 'CONFIRMED': case 'REOPENED': return 'open';
      case 'ACCEPTED': case 'WONTFIX': return 'accepted';
      case 'FALSE_POSITIVE': case 'FALSE-POSITIVE': return 'false-positive';
      case 'FIXED': case 'REMOVED': return 'resolved';
      default: return undefined;
    }
  };
  const legacy = row.status === 'RESOLVED' || row.status === 'CLOSED' ? map(row.resolution) : map(row.status);
  const modern = map(row.issueStatus);
  const status = modern ?? legacy;
  if (!status || (row.issueStatus !== undefined && !modern) || (row.status !== undefined && (!legacy || legacy !== status)) ||
      (row.resolution !== undefined && row.resolution !== null && map(row.resolution) !== status)) return invalid();
  return status;
}

function client(scope: Scope, ports: SonarIntakePorts) {
  const fetcher = ports.fetch ?? fetch;
  const auth = (ports.env ?? process.env).SONAR_TOKEN;
  async function get(endpoint: string, params: Record<string, string>, raw = false): Promise<unknown> {
    if (!auth || !/^[A-Za-z0-9_.-]{1,8192}$/u.test(auth)) throw new Fault('authentication-unavailable');
    const url = new URL(scope.base.href);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/api/${endpoint}`;
    url.search = new URLSearchParams(params).toString();
    const signal = AbortSignal.timeout(10_000);
    try {
      const response = await fetcher(url, { method: 'GET', redirect: 'error', cache: 'no-store', signal,
        headers: { authorization: `Bearer ${auth}`, accept: raw ? 'text/plain' : 'application/json' } });
      if (response.status !== 200 || response.redirected) {
        void response.body?.cancel().catch(() => {});
        throw new Fault('provider-refused', response.redirected ? 0 : response.status);
      }
      const text = await readBody(response, raw ? 512 * 1024 : 1024 * 1024);
      if (raw) return text;
      try { return JSON.parse(text) as unknown; } catch { return invalid(); }
    } catch (err) {
      if (signal.aborted) throw new Fault('provider-timeout');
      throw err instanceof Fault ? err : new Fault('transport-unavailable');
    }
  }
  const { project, branch } = scope.identity;
  return {
    async latest(): Promise<Anchor> {
      const doc = await get('project_analyses/search', { project, branch, p: '1', ps: '1' });
      if (!object(doc) || !Array.isArray(doc.analyses) || doc.analyses.length !== 1) return invalid();
      const row: unknown = doc.analyses[0];
      if (!object(row) || !token(row.key) || !sha(row.revision)) return invalid();
      if (row.revision !== scope.identity.sha) throw new Fault('baseline-sha-mismatch');
      return { ...scope.identity, analysisId: row.key };
    },
    async issues(anchor: Anchor, index: number, exact?: string) {
      const size = exact ? 1 : pageSize;
      const doc = await get('issues/search', { componentKeys: project, branch, p: String(index), ps: String(size),
        ...(exact ? { issues: exact } : { rules: scope.rule }) });
      if (!object(doc) || !object(doc.paging) || doc.paging.pageIndex !== index || doc.paging.pageSize !== size ||
          typeof doc.paging.total !== 'number' || !Number.isInteger(doc.paging.total) || doc.paging.total < 0 ||
          doc.paging.total > (exact ? 1 : 10_000) || !Array.isArray(doc.issues) || !Array.isArray(doc.components) ||
          (doc.total !== undefined && doc.total !== doc.paging.total) ||
          doc.issues.length !== Math.min(size, doc.paging.total - (index - 1) * size)) return invalid();
      const components = new Map<string, Record<string, unknown>>();
      for (const c of doc.components as unknown[]) {
        if (!object(c) || typeof c.key !== 'string' || components.has(c.key)) return invalid();
        components.set(c.key, c);
      }
      let source: string[] | undefined;
      const findings: Finding[] = [];
      for (const row of doc.issues as unknown[]) {
        if (!object(row) || !token(row.key) || !token(row.rule) || typeof row.component !== 'string' || row.project !== project ||
            (row.branch !== undefined && row.branch !== branch) || (exact ? row.key !== exact : row.rule !== scope.rule) ||
            typeof row.updateDate !== 'string' || row.updateDate.length > 35 || !Number.isFinite(Date.parse(row.updateDate))) return invalid();
        const component = row.component, file = components.get(component)?.path;
        if (!filePath(file, 240) || component !== `${project}:${file}` || component.length > 320) return invalid();
        const line = row.line === undefined || row.line === null ? null : row.line;
        if (line !== null && (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1)) return invalid();
        const type = row.type;
        if (type !== undefined && (!token(type) || !['CODE_SMELL', 'BUG', 'VULNERABILITY', 'SECURITY_HOTSPOT'].includes(type))) return invalid();
        const impacts = new Map<string, string>();
        if (row.impacts !== undefined) {
          if (!Array.isArray(row.impacts) || row.impacts.length > 3) return invalid();
          for (const i of row.impacts as unknown[]) {
            if (!object(i) || !token(i.softwareQuality) || !impactOrder.includes(i.softwareQuality) ||
                !token(i.severity) || impacts.has(i.softwareQuality)) return invalid();
            impacts.set(i.softwareQuality, i.severity);
          }
        }
        const qualities = impactOrder.filter(quality => impacts.has(quality));
        const impact = [type, ...qualities].filter(Boolean).join(':');
        if (!impact || (row.severity !== undefined && !token(row.severity))) return invalid();
        const status = normalizeStatus(row);
        let context: string | null = null;
        if (file === scope.path && row.rule === scope.rule && eligibleImpacts.includes(impact) && line !== null) {
          if (!source) {
            const raw = await get('sources/raw', { key: component, branch }, true);
            if (typeof raw !== 'string') return invalid();
            source = raw.split(/\r\n|\n|\r/u);
            if (source.at(-1) === '') source.pop();
          }
          if (line > source.length) return invalid();
          context = digest(source.slice(Math.max(0, line - 3), line + 2));
        }
        const version = digest([row.key, row.rule, impact, component, file, line, context, status,
          row.status ?? null, row.issueStatus ?? null, row.resolution ?? null, row.severity ?? null,
          qualities.map(quality => [quality, impacts.get(quality)]), new Date(row.updateDate).toISOString()]);
        findings.push({ key: row.key, rule: row.rule, impact, component, path: file, line, context, status, version,
          ref: `sha256:${digest([anchor, version])}` });
      }
      return { analysisId: anchor.analysisId, index, pageSize: size, total: doc.paging.total, findings };
    },
  };
}

const handoffMissing = 'separate-repair-and-publication-approval-required';
type Excluded = { ref: string; reason: string };
const maxExcluded = 100;
// Bounded, deterministic (sorted by ref) so a restart replay reproduces the same report.
function exclusions(excluded: readonly Excluded[] = []) {
  const byReason: Record<string, number> = {};
  for (const e of excluded) byReason[e.reason] = (byReason[e.reason] ?? 0) + 1;
  const items = excluded.map(({ ref, reason }) => ({ ref, reason })).sort((a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0)
    .slice(0, maxExcluded);
  return { total: excluded.length, truncated: excluded.length > items.length,
    byReason: Object.fromEntries(Object.entries(byReason).sort(([a], [b]) => a < b ? -1 : 1)), items };
}
function report(scope: Scope, state?: IntakeState, reason = 'not-run', selected?: Finding, terminal = false,
  caseLink: CaseLink | null = null, caseLinkRefusal: CaseLinkRefusal | null = selected ? 'evidence-unavailable' : null,
  excluded?: readonly Excluded[]) {
  const first = state?.pages[0];
  return { mode: 'sonar-intake-read-only', authority: 'none', status: state?.status === 'collecting' && reason === 'ready-for-page' ||
    state?.status === 'confirming' && reason === 'awaiting-final-snapshot' ? 'collecting' : 'held', reason, terminal,
    blockers: caseLink ? [handoffMissing] : ['independent-same-cause-and-canonical-authority-unavailable', handoffMissing],
    identity: { ...scope.identity, analysisId: state?.anchor?.analysisId ?? null, rule: scope.rule, path: scope.path },
    coverage: { query: 'approved-rule-all-statuses', confirmed: state?.status === 'complete' && (reason === 'no-eligible-finding' || !!selected),
      pagesSaved: state?.pages.length ?? 0, findingsSaved: state?.pages.reduce((n, p) => n + p.findings.length, 0) ?? 0,
      total: first?.total ?? null, nextPage: state?.nextPage ?? null },
    selected: selected ? { key: selected.key, line: selected.line, ref: selected.ref, version: selected.version } : null,
    caseLink, caseLinkRefusal, exclusions: exclusions(excluded) };
}
type Report = ReturnType<typeof report>;
export function sonarIntakeReport(config: Config) {
  const scope = validateSonarIntakeConfig(config);
  const store = new Store(config.stateDir);
  try {
    const saved = store.sonarIntake<Report>(scope.key)?.report;
    if (!saved) return report(scope);
    // A reported link is only a claim: it must still match its durable pin for this exact finding ref.
    const pinned = saved.caseLink && saved.selected && !!store.db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sonar_case_link'").get() &&
      !!store.db.prepare(`SELECT 1 FROM sonar_case_link WHERE instance=? AND project=? AND finding_key=? AND finding_ref=? AND case_id=?`)
        .get(scope.identity.instance, scope.identity.project, saved.selected.key, saved.selected.ref, saved.caseLink.canonicalCase);
    const caseLink = pinned ? saved.caseLink : null;
    const pilotInspection = caseLink && linkedPilotInspection(config.stateDir, scope.identity.project, {
      repository: scope.identity.repository, issue: caseLink.issueNumber, caseId: caseLink.canonicalCase, base: scope.identity.sha,
    });
    const handoff = pilotInspection?.status === 'local-inspection-recorded' && pilotInspection.publication;
    const reason = handoff ? `publication-${handoff.status}` : saved.reason;
    const blockers = caseLink ? [handoffMissing] : ['independent-same-cause-and-canonical-authority-unavailable', handoffMissing];
    return { ...saved, caseLink, exclusions: saved.exclusions ?? exclusions(), reason,
      status: handoff && handoff.status === 'published' ? 'published' : saved.status,
      blockers: handoff ? (handoff.status === 'published' ? [] : [reason]) : blockers,
      caseLinkRefusal: caseLink ? null : saved.caseLink ? 'canonical-case-unverified'
        : saved.caseLinkRefusal ?? (saved.selected ? 'evidence-unavailable' : null),
      ...(pilotInspection ? { pilotInspection } : {}) };
  }
  finally { store.close(); }
}

type IntakeStep = 'sonar-intake-preflight' | 'sonar-intake-inventory-page' | 'sonar-intake-coverage' | 'sonar-intake-selection' |
  'sonar-intake-exact-finding-check';
// Faults that need a different input, not a retry.
const blockedFaults = ['snapshot-changed', 'baseline-sha-mismatch', 'selected-finding-changed', 'selected-finding-missing',
  'authentication-unavailable'];

async function tick(store: Store, scope: Scope, ports: SonarIntakePorts, config: Config): Promise<void> {
  const saved = store.sonarIntake<Report>(scope.key);
  if (saved?.report.terminal) { step('sonar-intake-terminal', 'skipped'); return; }
  let state = saved?.checkpoint ? restore({ ...scope.identity, analysisId: saved.report.identity.analysisId }, saved.checkpoint) : undefined;
  if (state?.retryAt != null && state.retryAt > Date.now()) { step('sonar-intake-retry-backoff', 'waiting'); return; }
  if (state?.status === 'collecting' && state.nextPage !== null) step('sonar-intake-inventory-page', 'resumed');
  else if (state?.status === 'confirming') step('sonar-intake-coverage', 'resumed');
  let excluded: readonly Excluded[] | undefined;
  // One recorded step per executed phase. A waiting retry is reported only when the stored state will actually back off.
  const traced = async <T>(name: IntakeStep, run: () => Promise<T>, finish: (v: T) => 'completed' | 'blocked' = () => 'completed'): Promise<T> => {
    step(name, 'started');
    try { const v = await run(); step(name, finish(v)); return v; } catch (err) {
      step(name, !(err instanceof Fault) ? 'failed' : state && (err.status === 429 || err.status >= 500) ? 'waiting'
        : blockedFaults.includes(err.message) ? 'blocked' : 'failed');
      throw err;
    }
  };
  const save = (reason: string, selected?: Finding, terminal = false, refusal?: CaseLinkRefusal) => {
    store.saveSonarIntake(scope.key, saved?.generation, state ? JSON.stringify(state) : null,
      report(scope, state, reason, selected, terminal, null, refusal, excluded));
  };
  const sonar = client(scope, ports);
  try {
    if (state?.status === 'held') { step('sonar-intake-preflight', 'blocked'); save(state.reason, undefined, true); return; }
    const { before, begun } = await traced('sonar-intake-preflight', async () => {
      const before = await sonar.latest();
      const begun = state ?? begin(before);
      if (begun.anchor?.analysisId !== before.analysisId) throw new Fault('snapshot-changed');
      return { before, begun };
    });
    state = begun;
    if (state.nextPage !== null) {
      const index = state.nextPage, current = state;
      await traced('sonar-intake-inventory-page', async () => {
        const page = await sonar.issues(before, index);
        const next = advance(current, { kind: 'page', before, page, after: await sonar.latest() }, Date.now());
        // save() persists the enclosing state, so advance it before saving.
        state = next;
        save(next.reason, undefined, next.status === 'held');
        return next;
      }, next => next.status === 'held' ? 'blocked' : 'completed');
      return;
    }
    const complete = await traced('sonar-intake-coverage', async () => advance(state!, { kind: 'confirm', current: before }, Date.now()),
      s => s.status === 'complete' ? 'completed' : 'blocked');
    const covered = complete.status === 'complete';
    if (covered) step('sonar-intake-selection', 'started'); else step('sonar-intake-selection', 'skipped');
    const selection = selectSonarFinding(complete, before, { rules: [scope.rule], impacts: eligibleImpacts, paths: [scope.path] });
    if (covered) step('sonar-intake-selection', selection.status === 'held' ? 'blocked' : 'completed');
    if (selection.status === 'held') { save(selection.reason); return; }
    const selected = selection.selected;
    excluded = selection.excluded;
    if (selected) {
      const recheckFinding = async () => {
        const current = (await sonar.issues(before, 1, selected.key)).findings[0];
        const after = await sonar.latest();
        if (after.analysisId !== before.analysisId) throw new Fault('snapshot-changed');
        if (!current) throw new Fault('selected-finding-missing');
        if (current.version !== selected.version || current.ref !== selected.ref || current.status !== 'open') {
          throw new Fault('selected-finding-changed');
        }
      };
      await traced('sonar-intake-exact-finding-check', recheckFinding);
      // Only a fixture run may inject evidence, and it never falls back to the production reader.
      const evidence = ports.fixtureState === true ? ports.caseEvidence : productionCaseEvidence(config);
      if (saved && evidence) {
        const reviewed = await reviewSonarCase(store, { repository: before.repository, base: before.sha,
          instance: before.instance, project: before.project, sourceRef: selected.ref,
          finding: { id: selected.key, analysis: before.analysisId, version: selected.version, state: 'open', order: saved.generation } },
        evidence, recheckFinding);
        state = complete;
        if ('reason' in reviewed) save(handoffMissing, selected, false, reviewed.reason);
        else saveSonarCaseLink(store, scope.key, saved.generation, JSON.stringify(complete), reviewed,
          (link, refusal) => report(scope, complete, handoffMissing, selected, false, link, refusal, excluded));
        return;
      }
      step('sonar-case-admission', 'skipped');
    }
    state = complete;
    save(selected ? handoffMissing : 'no-eligible-finding', selected ?? undefined);
  } catch (err) {
    if (!(err instanceof Fault)) throw err;
    excluded = undefined; // A revoked or interrupted inventory reports no exclusions.
    if (state && (err.status === 429 || err.status >= 500)) {
      state = advance(state, { kind: 'provider-error', status: err.status }, Date.now());
      save(state.reason, undefined, state.status === 'held');
    } else save(err.message, undefined, !!state && ['snapshot-changed', 'baseline-sha-mismatch'].includes(err.message));
  }
}

export async function runSonarIntake(config: Config, once: boolean, ports: SonarIntakePorts = {}): Promise<void> {
  const scope = validateSonarIntakeConfig(config);
  const store = new Store(config.stateDir);
  try {
    do {
      await tick(store, scope, ports, config);
      if (!once) await new Promise(resolve => setTimeout(resolve, config.intervalMs ?? 60_000));
    } while (!once);
  } finally { store.close(); }
}
