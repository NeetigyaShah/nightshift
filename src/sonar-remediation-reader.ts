/**
 * Issue #4 production adapter for the publisher's `remediation` capability.
 *
 * Authority comes from two places only: a protected, operator-reviewed policy
 * file under `stateDir` (scope, policy identities, reviewed diff facts) and the
 * authenticated Sonar API (live baseline and candidate snapshots). Signal text,
 * model output and the case row are never evidence. Every call re-reads both
 * sources; nothing is cached, so a restart can never reuse a stale proof.
 * The packet is returned only when `decideSonarRemediation` verifies it.
 *
 * Operator file: `<stateDir>/sonar-remediation-policy.json`, one regular,
 * single-link file owned by the service user (POSIX: no group/world write;
 * Windows deployments must provision a private ACL). Schema:
 * {
 *   "version": 1,
 *   "scopes": [{                       // reviewed once per finding at the baseline
 *     "repository": "owner/repo", "sonarUrl": "https://sonar.example/", "project": "key",
 *     "baseBranch": "main", "base": "<40 hex>", "rule": "ts:S1234",
 *     "findingKey": "<sonar issue key>", "findingVersion": "<64 hex, intake version>",
 *     "contextScheme": "sonar-source-span-v1",
 *     "policy": { "gate": "<64 hex>", "profile": "<64 hex>", "rules": "<64 hex>", "coverage": "<64 hex>" },
 *     "files": [{ "before": "src/a.ts", "after": "src/a.ts" }]
 *   }],
 *   "diffs": [{                        // reviewed once per candidate, after the diff exists
 *     "caseId": "...", "signalId": "...", "repository": "owner/repo", "project": "key",
 *     "base": "<40 hex>", "branch": "nightcrew/...", "candidate": "<40 hex>",
 *     "reviewedBy": "token", "reviewedAt": "<ISO-8601>",
 *     "changes": [{ "before": "src/a.ts", "after": "src/a.ts" }],
 *     "suppression": "absent", "scopeChanges": "absent", "policyChanges": "absent",
 *     "findingStatusChanges": "absent", "weakenedTests": "absent"   // absent | present | unknown
 *   }]
 * }
 * Unknown keys, duplicate or ambiguous matches and any pin mismatch refuse.
 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { PublisherCapabilities } from './publisher.ts';
import { decideSonarRemediation, type EvidencePacket, type Finding, type RemediationDecision, type Scan,
  type SonarInventoryPage, type TrustedScope } from './sonar-remediation-evidence.ts';
import { checkStateFile, trustedStateDirectory } from './state-path.ts';
import type { Config } from './types.ts';
import { step } from './workflow-log.ts';

type Remediation = NonNullable<PublisherCapabilities['remediation']>;
type Anchor = Parameters<Remediation>[0];
export type SonarRemediationPorts = { fetch?: typeof fetch; env?: NodeJS.ProcessEnv; now?: () => number; inspectedPatch?: string };
export type SonarRemediationRead =
  | { status: 'ready'; scope: TrustedScope; evidence: EvidencePacket; decision: RemediationDecision }
  | { status: 'refused'; reason: string };

/** Comparable context identity: digest of the five source lines around the finding, as in intake. */
export const sonarContextScheme = 'sonar-source-span-v1';
export const sonarRemediationPolicyFile = 'sonar-remediation-policy.json';

type Fields = Record<string, unknown>;
type Revision = { branch: string; sha: string };
type Policy = TrustedScope['policy'];
type FilePair = { before: string; after: string };
type DiffFact = 'absent' | 'present' | 'unknown';
const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/u.test(v);
const sha1 = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{40}$/u.test(v) && !/^0+$/u.test(v);
const sha256 = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v) && !/^0+$/u.test(v);
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const exactKeys = (v: Fields, keys: readonly string[]) => Object.keys(v).length === keys.length && keys.every(k => k in v);
const maxFindings = 10_000, issuePageSize = 100, filePageSize = 500, maxSourceFiles = 500, maxActivityPages = 20;
const eligibleImpacts = ['CODE_SMELL', 'MAINTAINABILITY', 'CODE_SMELL:MAINTAINABILITY'];
const impactOrder = ['MAINTAINABILITY', 'RELIABILITY', 'SECURITY'];
const settingKeys = ['sonar.coverage.exclusions', 'sonar.cpd.exclusions', 'sonar.exclusions', 'sonar.inclusions',
  'sonar.sources', 'sonar.test.exclusions', 'sonar.test.inclusions', 'sonar.tests'];
const shortcutKeys = ['suppression', 'scopeChanges', 'policyChanges', 'findingStatusChanges', 'weakenedTests'] as const;

class Refusal extends Error {}
const refuse = (reason: string): never => { throw new Refusal(reason); };
const need = (ok: unknown, reason: string): void => { if (!ok) refuse(reason); };

type RemediationStep = 'sonar-remediation-scan-approval' | 'sonar-remediation-preflight' | 'sonar-remediation-analysis-pin' |
  'sonar-remediation-policy-read' | 'sonar-remediation-task-check' | 'sonar-remediation-gate-read' |
  'sonar-remediation-baseline-coverage' | 'sonar-remediation-candidate-coverage' |
  'sonar-remediation-baseline-page' | 'sonar-remediation-candidate-page' | 'sonar-remediation-finding-selection' |
  'sonar-remediation-exact-finding-check' | 'sonar-remediation-snapshot-recheck';
/** One recorded step around an executed phase: a refusal blocks, anything else fails. */
async function traced<T>(name: RemediationStep, run: () => Promise<T> | T): Promise<T> {
  step(name, 'started');
  try { const v = await run(); step(name, 'completed'); return v; } catch (error) {
    step(name, error instanceof Refusal ? 'blocked' : 'failed');
    throw error;
  }
}

// ---- operator policy -------------------------------------------------------------

type ScopeRow = Omit<TrustedScope, 'instance' | 'baseline' | 'candidate'> & { sonarUrl: string; baseBranch: string; base: string; findingVersion: string };
type DiffRow = { caseId: string; signalId: string; repository: string; project: string; base: string; branch: string; candidate: string;
  reviewedBy: string; reviewedAt: string; changes: FilePair[] } & Record<typeof shortcutKeys[number], DiffFact>;

function filePairs(v: unknown): FilePair[] {
  need(Array.isArray(v) && v.length > 0 && v.length <= 100, 'policy-invalid');
  return (v as unknown[]).map(p => {
    need(object(p) && exactKeys(p, ['before', 'after']) && typeof p.before === 'string' && typeof p.after === 'string', 'policy-invalid');
    const { before, after } = p as FilePair;
    return { before, after };
  });
}
function parseScope(v: unknown): ScopeRow {
  need(object(v) && exactKeys(v, ['repository', 'sonarUrl', 'project', 'baseBranch', 'base', 'rule', 'findingKey', 'findingVersion',
    'contextScheme', 'policy', 'files']), 'policy-invalid');
  const s = v as Fields;
  need(typeof s.repository === 'string' && typeof s.sonarUrl === 'string' && token(s.project) && typeof s.baseBranch === 'string' &&
    sha1(s.base) && token(s.rule) && token(s.findingKey) && sha256(s.findingVersion) && token(s.contextScheme) &&
    object(s.policy) && exactKeys(s.policy, ['gate', 'profile', 'rules', 'coverage']) &&
    (['gate', 'profile', 'rules', 'coverage'] as const).every(k => sha256((s.policy as Fields)[k])), 'policy-invalid');
  const p = s.policy as Policy;
  return { repository: s.repository as string, sonarUrl: s.sonarUrl as string, project: s.project as string, baseBranch: s.baseBranch as string,
    base: s.base as string, rule: s.rule as string, findingKey: s.findingKey as string, findingVersion: s.findingVersion as string,
    contextScheme: s.contextScheme as string, policy: { gate: p.gate, profile: p.profile, rules: p.rules, coverage: p.coverage },
    files: filePairs(s.files) };
}
function parseDiff(v: unknown, now: number): DiffRow {
  need(object(v) && exactKeys(v, ['caseId', 'signalId', 'repository', 'project', 'base', 'branch', 'candidate', 'reviewedBy', 'reviewedAt',
    'changes', ...shortcutKeys]), 'policy-invalid');
  const d = v as Fields;
  need(typeof d.caseId === 'string' && d.caseId.length > 0 && d.caseId.length <= 512 && typeof d.signalId === 'string' && d.signalId.length > 0 &&
    d.signalId.length <= 512 && typeof d.repository === 'string' && token(d.project) && sha1(d.base) && typeof d.branch === 'string' &&
    sha1(d.candidate) && token(d.reviewedBy) && typeof d.reviewedAt === 'string' && Date.parse(d.reviewedAt) <= now + 300_000 &&
    Number.isFinite(Date.parse(d.reviewedAt)) &&
    shortcutKeys.every(k => d[k] === 'absent' || d[k] === 'present' || d[k] === 'unknown'), 'policy-invalid');
  return { caseId: d.caseId as string, signalId: d.signalId as string, repository: d.repository as string, project: d.project as string,
    base: d.base as string, branch: d.branch as string, candidate: d.candidate as string, reviewedBy: d.reviewedBy as string,
    reviewedAt: d.reviewedAt as string, changes: filePairs(d.changes), suppression: d.suppression as DiffFact,
    scopeChanges: d.scopeChanges as DiffFact, policyChanges: d.policyChanges as DiffFact,
    findingStatusChanges: d.findingStatusChanges as DiffFact, weakenedTests: d.weakenedTests as DiffFact };
}

function readPolicyFile(stateDir: string, now: number, candidate: string) {
  let text: string;
  try {
    const dir = trustedStateDirectory(stateDir), file = join(dir, sonarRemediationPolicyFile);
    checkStateFile(file);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry?.isFile() || entry.size > 1024 * 1024) return refuse('policy-unavailable');
    const uid = process.getuid?.();
    if (uid !== undefined && (entry.uid !== uid || (entry.mode & 0o022))) return refuse('policy-unprotected');
    const fd = openSync(file, 'r');
    try {
      const open = fstatSync(fd);
      if (open.ino !== entry.ino || open.size !== entry.size || open.nlink !== 1) return refuse('policy-unprotected');
      const buffer = Buffer.alloc(open.size);
      let at = 0;
      while (at < buffer.length) {
        const n = readSync(fd, buffer, at, buffer.length - at, at);
        if (n === 0) return refuse('policy-unavailable');
        at += n;
      }
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } finally { closeSync(fd); }
  } catch (error) { return error instanceof Refusal ? refuse(error.message) : refuse('policy-unavailable'); }
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return refuse('policy-invalid'); }
  need(object(doc) && exactKeys(doc, doc.patches === undefined ? ['version', 'scopes', 'diffs'] : ['version', 'scopes', 'diffs', 'patches']) &&
    doc.version === 1 && Array.isArray(doc.scopes) && Array.isArray(doc.diffs) &&
    doc.scopes.length <= 1000 && doc.diffs.length <= 1000, 'policy-invalid');
  const policy = doc as { scopes: unknown[]; diffs: unknown[]; patches?: unknown[] };
  const patches = policy.patches === undefined ? [] : policy.patches;
  if (!Array.isArray(patches) || patches.length > 1000) return refuse('policy-invalid');
  return { scopes: policy.scopes.map(parseScope), diffs: policy.diffs.map(v => parseDiff(v, now)),
    patches: patches.map((value: unknown) => {
      if (!object(value) || Object.hasOwn(value, 'candidate') || !sha256(value.patchSha256)) return refuse('policy-invalid');
      const { patchSha256, ...fields } = value;
      return { ...parseDiff({ ...fields, candidate }, now), patchSha256 };
    }) };
}

// ---- Sonar client ------------------------------------------------------------------

async function readBody(response: Response, max: number): Promise<string> {
  if (!response.body || Number(response.headers.get('content-length')) > max) {
    void response.body?.cancel().catch(() => {});
    return refuse('response-size-or-format');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > max) throw new Error('size');
      chunks.push(chunk.value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    void reader.cancel().catch(() => {});
    return refuse('response-size-or-format');
  } finally { reader.releaseLock(); }
}

type Api = (endpoint: string, params: Record<string, string>, raw?: boolean) => Promise<unknown>;
function client(base: URL, ports: SonarRemediationPorts): Api {
  const fetcher = ports.fetch ?? fetch;
  const auth = (ports.env ?? process.env).SONAR_TOKEN;
  return async (endpoint, params, raw = false) => {
    if (!auth || !/^[A-Za-z0-9_.-]{1,8192}$/u.test(auth)) return refuse('authentication-unavailable');
    const url = new URL(base.href);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/api/${endpoint}`;
    url.search = new URLSearchParams(params).toString();
    const signal = AbortSignal.timeout(10_000);
    let response: Response;
    try {
      response = await fetcher(url, { method: 'GET', redirect: 'error', cache: 'no-store', signal,
        headers: { authorization: `Bearer ${auth}`, accept: raw ? 'text/plain' : 'application/json' } });
    } catch { return refuse(signal.aborted ? 'provider-timeout' : 'transport-unavailable'); }
    if (response.status !== 200 || response.redirected) {
      void response.body?.cancel().catch(() => {});
      return refuse('provider-refused');
    }
    const text = await readBody(response, raw ? 512 * 1024 : 1024 * 1024);
    if (raw) return text;
    try { return JSON.parse(text) as unknown; } catch { return refuse('provider-evidence-invalid'); }
  };
}
const invalid = (): never => refuse('provider-evidence-invalid');

type Identity = { repository: string; instance: string; project: string; branch: string; sha: string };

async function latest(api: Api, id: Identity, branch: string): Promise<{ key: string; revision: string }> {
  const doc = await api('project_analyses/search', { project: id.project, branch, p: '1', ps: '1' });
  if (!object(doc) || !Array.isArray(doc.analyses) || doc.analyses.length !== 1) return invalid();
  const row: unknown = doc.analyses[0];
  if (!object(row) || !token(row.key) || !sha1(row.revision)) return invalid();
  return { key: row.key, revision: row.revision };
}

/** Files of the branch: the comparable universe. Fails closed above the provider's 10,000-row window. */
async function listFiles(api: Api, project: string, branch: string): Promise<string[]> {
  const files: string[] = [];
  for (let index = 1; ; index++) {
    const doc = await api('components/tree', { component: project, branch, qualifiers: 'FIL,UTS', strategy: 'all',
      p: String(index), ps: String(filePageSize) });
    if (!object(doc) || !object(doc.paging) || doc.paging.pageIndex !== index || doc.paging.pageSize !== filePageSize ||
        typeof doc.paging.total !== 'number' || !Number.isInteger(doc.paging.total) || doc.paging.total < 0 ||
        doc.paging.total > maxFindings || !Array.isArray(doc.components) ||
        doc.components.length !== Math.min(filePageSize, doc.paging.total - (index - 1) * filePageSize)) return invalid();
    for (const c of doc.components as unknown[]) {
      if (!object(c) || typeof c.path !== 'string' || c.key !== `${project}:${c.path}`) return invalid();
      files.push(c.path);
    }
    if (files.length >= doc.paging.total) return files;
  }
}

function normalizeStatus(row: Fields): Finding['status'] {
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

type BranchReader = { page: (index: number, exact?: string) => Promise<SonarInventoryPage>; all: () => Promise<SonarInventoryPage[]> };
/** Reads a branch's findings. Context digests use the same five-line window and version fingerprint as intake. */
function branchReader(api: Api, id: Identity, analysisId: string, pageStep: Extract<RemediationStep, `${string}-page`>): BranchReader {
  const sources = new Map<string, string[]>();
  const anchor = { repository: id.repository, instance: id.instance, project: id.project, branch: id.branch, sha: id.sha, analysisId };
  async function context(component: string, file: string, line: number): Promise<string> {
    let lines = sources.get(file);
    if (!lines) {
      need(sources.size < maxSourceFiles, 'too-many-source-files');
      const raw = await api('sources/raw', { key: component, branch: id.branch }, true);
      if (typeof raw !== 'string') return invalid();
      lines = raw.split(/\r\n|\n|\r/u);
      if (lines.at(-1) === '') lines.pop();
      sources.set(file, lines);
    }
    if (line > lines.length) return invalid();
    return digest(lines.slice(Math.max(0, line - 3), line + 2));
  }
  async function page(index: number, exact?: string): Promise<SonarInventoryPage> {
    const size = exact ? 1 : issuePageSize;
    const doc = await api('issues/search', { componentKeys: id.project, branch: id.branch, p: String(index), ps: String(size),
      ...(exact ? { issues: exact } : {}) });
    if (!object(doc) || !object(doc.paging) || doc.paging.pageIndex !== index || doc.paging.pageSize !== size ||
        typeof doc.paging.total !== 'number' || !Number.isInteger(doc.paging.total) || doc.paging.total < 0 ||
        doc.paging.total > (exact ? 1 : maxFindings) || !Array.isArray(doc.issues) || !Array.isArray(doc.components) ||
        (doc.total !== undefined && doc.total !== doc.paging.total) ||
        doc.issues.length !== Math.min(size, doc.paging.total - (index - 1) * size)) return invalid();
    const components = new Map<string, Fields>();
    for (const c of doc.components as unknown[]) {
      if (!object(c) || typeof c.key !== 'string' || components.has(c.key)) return invalid();
      components.set(c.key, c);
    }
    const findings: Finding[] = [];
    for (const row of doc.issues as unknown[]) {
      if (!object(row) || !token(row.key) || !token(row.rule) || typeof row.component !== 'string' || row.project !== id.project ||
          (row.branch !== undefined && row.branch !== id.branch) || (exact && row.key !== exact) ||
          typeof row.updateDate !== 'string' || row.updateDate.length > 35 || !Number.isFinite(Date.parse(row.updateDate))) return invalid();
      const component = row.component, file = components.get(component)?.path;
      if (typeof file !== 'string' || file.length === 0 || file.length > 240 || component !== `${id.project}:${file}` || component.length > 320) return invalid();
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
      const ctx = line === null ? null : await context(component, file, line);
      const version = digest([row.key, row.rule, impact, component, file, line, ctx, status,
        row.status ?? null, row.issueStatus ?? null, row.resolution ?? null, row.severity ?? null,
        qualities.map(quality => [quality, impacts.get(quality)]), new Date(row.updateDate).toISOString()]);
      findings.push({ key: row.key, rule: row.rule, impact, component, path: file, line, context: ctx, status, version,
        ref: `sha256:${digest([anchor, version])}` });
    }
    return { analysisId, index, pageSize: size, total: doc.paging.total, findings };
  }
  return { page, async all(): Promise<SonarInventoryPage[]> {
    const pages = [await traced(pageStep, () => page(1))];
    for (let index = 2; index <= Math.ceil(pages[0]!.total / issuePageSize); index++) pages.push(await traced(pageStep, () => page(index)));
    return pages;
  } };
}

// ---- live policy identities --------------------------------------------------------

type GateRead = { status: 'passed' | 'failed' | 'unknown'; digest: string };
async function readGate(api: Api, analysisId: string): Promise<GateRead> {
  const doc = await api('qualitygates/project_status', { analysisId });
  const status = object(doc) && object(doc.projectStatus) ? doc.projectStatus : invalid() as never;
  if (!Array.isArray(status.conditions) || status.conditions.length > 100) return invalid();
  const rows = (status.conditions as unknown[]).map(c => {
    if (!object(c) || !token(c.metricKey) || !token(c.comparator) || !['OK', 'WARN', 'ERROR', 'NO_VALUE', 'NOT_COMPUTED'].includes(String(c.status)) ||
        (c.errorThreshold !== undefined && typeof c.errorThreshold !== 'string')) return invalid() as never;
    return { metric: c.metricKey, comparator: c.comparator, threshold: c.errorThreshold ?? null, status: c.status as string };
  });
  const conditions = rows.map(r => [r.metric, r.comparator, r.threshold]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const passed = status.status === 'OK' && rows.length > 0 && rows.every(r => r.status === 'OK' || r.status === 'NOT_COMPUTED');
  return { status: passed ? 'passed' : status.status === 'ERROR' ? 'failed' : 'unknown', digest: digest(['gate-v1', conditions]) };
}

type LivePolicy = { profile: string; rules: string; coverage: string; ruleActive: boolean };
async function readLivePolicy(api: Api, project: string, rule: string): Promise<LivePolicy> {
  const profiles = await api('qualityprofiles/search', { project });
  if (!object(profiles) || !Array.isArray(profiles.profiles) || profiles.profiles.length === 0 || profiles.profiles.length > 100) return invalid();
  const keys = new Set<string>();
  const profileRows = (profiles.profiles as unknown[]).map(p => {
    if (!object(p) || !token(p.key) || typeof p.name !== 'string' || typeof p.language !== 'string' ||
        (p.rulesUpdatedAt !== undefined && typeof p.rulesUpdatedAt !== 'string')) return invalid() as never;
    keys.add(p.key);
    return [p.key, p.name, p.language, p.rulesUpdatedAt ?? null];
  }).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const shown = await api('rules/show', { key: rule, actives: 'true' });
  if (!object(shown) || !object(shown.rule) || shown.rule.key !== rule || typeof shown.rule.status !== 'string' ||
      !Array.isArray(shown.actives) || shown.actives.length > 200) return invalid();
  const actives = (shown.actives as unknown[]).flatMap(a => {
    if (!object(a) || typeof a.qProfile !== 'string' || typeof a.severity !== 'string') return invalid() as never;
    if (!keys.has(a.qProfile)) return [];
    const params = Array.isArray(a.params) ? (a.params as unknown[]).map(p => object(p) ? [String(p.key), String(p.value)] : invalid() as never)
      .sort((x, y) => x[0]!.localeCompare(y[0]!)) : [];
    return [[a.qProfile, a.severity, params]];
  }).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const settings = await api('settings/values', { component: project, keys: settingKeys.join(',') });
  if (!object(settings) || !Array.isArray(settings.settings)) return invalid();
  const values = (settings.settings as unknown[]).map(s => {
    if (!object(s) || typeof s.key !== 'string' || !settingKeys.includes(s.key)) return invalid() as never;
    return [s.key, s.value ?? null, s.values ?? null, s.fieldValues ?? null];
  }).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return { profile: digest(['profile-v1', profileRows]), rules: digest(['rules-v1', rule, shown.rule.status, actives]),
    coverage: digest(['coverage-v1', values]), ruleActive: shown.rule.status !== 'REMOVED' && actives.length > 0 };
}

async function baselineTask(api: Api, id: Identity, analysisId: string): Promise<string> {
  for (let p = 1; p <= maxActivityPages; p++) {
    const doc = await api('ce/activity', { component: id.project, type: 'REPORT', status: 'SUCCESS', ps: '100', p: String(p) });
    if (!object(doc) || !Array.isArray(doc.tasks) || doc.tasks.length > 100) return invalid();
    for (const t of doc.tasks as unknown[]) {
      if (!object(t) || t.analysisId !== analysisId) continue;
      need(token(t.id) && t.componentKey === id.project && t.branch === id.branch, 'baseline-task-mismatch');
      return t.id as string;
    }
    if (doc.tasks.length < 100) break;
  }
  return refuse('baseline-task-unavailable');
}

// ---- assembly ----------------------------------------------------------------------

const normalizedUrl = (u: URL) => `${u.origin}${u.pathname.replace(/\/$/, '')}`;

type ScanAnchor = Omit<Anchor, 'taskId' | 'analysisId'>;
function matchPolicy(config: Config, anchor: ScanAnchor, now: number, inspectedPatch?: string) {
  need(typeof anchor.sonarUrl === 'string' && typeof config.sonarUrl === 'string', 'sonar-config');
  const base = URL.parse(config.sonarUrl!), pinned = URL.parse(anchor.sonarUrl);
  need(base && pinned && base.protocol === 'https:' && !base.username && !base.password && !base.search && !base.hash &&
    normalizedUrl(base) === normalizedUrl(pinned), 'sonar-config');
  const repo = config.repos.find(r => r.slug === anchor.repository);
  need(repo && repo.sonarProject === anchor.project && token(anchor.project), 'sonar-config');
  need(sha1(anchor.base) && sha1(anchor.candidate) && anchor.base !== anchor.candidate && anchor.baseBranch !== anchor.branch &&
    token(anchor.findingKey) && sha256(anchor.findingVersion), 'anchor-invalid');
  const policy = readPolicyFile(config.stateDir, now, anchor.candidate);
  const url = normalizedUrl(base!);
  const scopes = policy.scopes.filter(s => s.repository === anchor.repository && s.project === anchor.project &&
    s.baseBranch === anchor.baseBranch && s.base === anchor.base && s.findingKey === anchor.findingKey);
  need(scopes.length === 1, scopes.length ? 'policy-ambiguous' : 'policy-scope-missing');
  const scope = scopes[0]!;
  need(scope.findingVersion === anchor.findingVersion && URL.parse(scope.sonarUrl) && normalizedUrl(URL.parse(scope.sonarUrl)!) === url,
    'policy-scope-mismatch');
  const authorized = inspectedPatch === undefined ? policy.diffs : policy.patches.filter(d => d.patchSha256 === inspectedPatch);
  const diffs = authorized.filter(d => d.caseId === anchor.caseId && d.signalId === anchor.signalId && d.repository === anchor.repository &&
    d.project === anchor.project && d.base === anchor.base && d.branch === anchor.branch && d.candidate === anchor.candidate);
  need(diffs.length === 1, diffs.length ? 'policy-ambiguous' : 'policy-diff-missing');
  const others = authorized.filter(d => d.repository === anchor.repository && d.project === anchor.project && d.candidate === anchor.candidate);
  need(others.length === 1, 'policy-ambiguous');
  return { base: base!, instance: digest([base!.origin, base!.pathname.replace(/\/$/, '')]), scope, diff: diffs[0]! };
}

// The scanner uploads code. Check the protected patch before submission, and
// independently re-read the policy with the resulting analysis before publication.
export function approvedScan(config: Config, anchor: ScanAnchor, inspectedPatch: string, rule: string): boolean {
  step('sonar-remediation-scan-approval', 'started');
  if (!sha256(inspectedPatch)) { step('sonar-remediation-scan-approval', 'blocked'); return false; }
  try {
    const { scope, diff } = matchPolicy(config, anchor, Date.now(), inspectedPatch);
    const approved = scope.rule === rule && shortcutKeys.every(key => diff[key] === 'absent');
    step('sonar-remediation-scan-approval', approved ? 'completed' : 'blocked');
    return approved;
  } catch (error) {
    step('sonar-remediation-scan-approval', error instanceof Refusal ? 'blocked' : 'failed');
    if (error instanceof Refusal) return false;
    throw error;
  }
}

export async function collectSonarRemediation(config: Config, anchor: Anchor, ports: SonarRemediationPorts = {}): Promise<SonarRemediationRead> {
  try {
    const { base, instance, scope: row, diff } = await traced('sonar-remediation-preflight', () => {
      need(token(anchor.taskId) && token(anchor.analysisId), 'anchor-invalid');
      const now = (ports.now ?? Date.now)();
      return matchPolicy(config, anchor, now, ports.inspectedPatch);
    });
    const scope: TrustedScope = { repository: row.repository, instance, project: row.project, rule: row.rule, findingKey: row.findingKey,
      contextScheme: row.contextScheme, baseline: { branch: row.baseBranch, sha: row.base },
      candidate: { branch: anchor.branch, sha: anchor.candidate }, policy: row.policy, files: row.files };
    const api = client(base, ports);
    const id = (r: Revision): Identity => ({ repository: scope.repository, instance, project: scope.project, ...r });
    const beforeId = id(scope.baseline), afterId = id(scope.candidate);

    // Pin both snapshots to the exact analyses before and after every read.
    const pins = async () => {
      const b = await latest(api, beforeId, scope.baseline.branch), a = await latest(api, afterId, scope.candidate.branch);
      need(b.revision === scope.baseline.sha, 'baseline-stale');
      need(a.revision === scope.candidate.sha && a.key === anchor.analysisId && b.key !== a.key, 'candidate-stale');
      return { before: b.key, after: a.key };
    };
    const first = await traced('sonar-remediation-analysis-pin', pins);
    const livePolicy = await traced('sonar-remediation-policy-read', () => readLivePolicy(api, scope.project, scope.rule));

    const baseTaskId = await traced('sonar-remediation-task-check', async () => {
      const task = (await api('ce/task', { id: anchor.taskId })) as unknown;
      const t = object(task) && object(task.task) ? task.task : invalid() as never;
      need(t.id === anchor.taskId && t.componentKey === scope.project && t.branch === scope.candidate.branch &&
        t.analysisId === anchor.analysisId, 'task-mismatch');
      need(t.status === 'SUCCESS', 'task-not-completed');
      return baselineTask(api, beforeId, first.before);
    });

    const [gateBefore, gateAfter] = await traced('sonar-remediation-gate-read', async () =>
      [await readGate(api, first.before), await readGate(api, first.after)] as const);
    const side = async (identity: Identity, analysisId: string, taskId: string, gate: GateRead,
      steps: { coverage: 'sonar-remediation-baseline-coverage' | 'sonar-remediation-candidate-coverage';
        page: 'sonar-remediation-baseline-page' | 'sonar-remediation-candidate-page' }): Promise<{ scan: Scan; reader: BranchReader }> => {
      const files = await traced(steps.coverage, () => listFiles(api, identity.project, identity.branch));
      const reader = branchReader(api, identity, analysisId, steps.page);
      const pages = await reader.all();
      const policy: Policy = { gate: gate.digest, profile: livePolicy.profile, rules: livePolicy.rules, coverage: livePolicy.coverage };
      const ref = `sha256:${digest(['sonar-remediation-scan-v1', identity, analysisId, taskId, policy, livePolicy.ruleActive, sonarContextScheme, files,
        pages.flatMap(p => p.findings.map(f => f.ref))])}`;
      return { reader, scan: { ...identity, id: analysisId, taskId, ref, policy, ruleActive: livePolicy.ruleActive, snapshot: 'full-branch',
        findingsScope: 'all-statuses', contextScheme: sonarContextScheme, covered: files, pages } };
    };
    const before = await side(beforeId, first.before, baseTaskId, gateBefore,
      { coverage: 'sonar-remediation-baseline-coverage', page: 'sonar-remediation-baseline-page' });
    const after = await side(afterId, first.after, anchor.taskId, gateAfter,
      { coverage: 'sonar-remediation-candidate-coverage', page: 'sonar-remediation-candidate-page' });

    await traced('sonar-remediation-finding-selection', () => {
      const selected = before.scan.pages.flatMap(p => p.findings).find(f => f.key === scope.findingKey);
      need(selected, 'finding-missing');
      need(selected!.version === anchor.findingVersion && selected!.rule === scope.rule && eligibleImpacts.includes(selected!.impact) &&
        !/security/i.test(scope.rule.split(':')[0]!), 'finding-pin-mismatch');
    });
    const current = await traced('sonar-remediation-exact-finding-check',
      async () => (await before.reader.page(1, scope.findingKey)).findings[0] ?? null);

    // Nothing may have moved while the pages were read.
    await traced('sonar-remediation-snapshot-recheck', async () => {
      const second = await pins();
      need(second.before === first.before && second.after === first.after, 'snapshot-changed');
      const again = await readLivePolicy(api, scope.project, scope.rule);
      need(again.profile === livePolicy.profile && again.rules === livePolicy.rules && again.coverage === livePolicy.coverage &&
        again.ruleActive === livePolicy.ruleActive, 'policy-changed-during-read');
    });

    const diffRef = `sha256:${digest(['sonar-remediation-diff-v1', diff])}`;
    const evidence: EvidencePacket = {
      before: before.scan, after: after.scan,
      task: { ...afterId, id: anchor.taskId, analysisId: anchor.analysisId, status: 'completed' },
      gate: { ...afterId, analysisId: first.after, policy: gateAfter.digest, status: gateAfter.status },
      current: { ...beforeId, analysisId: first.before, finding: current,
        ref: `sha256:${digest(['sonar-remediation-current-v1', beforeId, first.before, current?.version ?? null])}` },
      reviewedDiff: { repository: diff.repository, base: diff.base, candidate: diff.candidate, ref: diffRef, changes: diff.changes,
        suppression: diff.suppression, scopeChanges: diff.scopeChanges, policyChanges: diff.policyChanges,
        findingStatusChanges: diff.findingStatusChanges, weakenedTests: diff.weakenedTests },
    };
    const decision = decideSonarRemediation(scope, evidence);
    if (decision.outcome !== 'verified' || decision.reason !== 'finding-disappeared') {
      step('sonar-remediation-decision', 'blocked');
      return { status: 'refused', reason: `decision-${decision.reason}` };
    }
    step('sonar-remediation-decision', 'completed');
    return { status: 'ready', scope, evidence, decision };
  } catch (error) {
    if (error instanceof Refusal) return { status: 'refused', reason: error.message };
    throw error;
  }
}

/** Publisher capability: a verified packet from operator policy and live Sonar, or undefined (the publisher refuses). */
export function remediationReader(config: Config, ports: SonarRemediationPorts = {}): Remediation {
  return async anchor => {
    const read = await collectSonarRemediation(config, anchor, ports);
    return read.status === 'ready' ? { scope: read.scope, evidence: read.evidence } : undefined;
  };
}

/** Provisioning aid: the live policy identities an operator reviews and pins in a `scopes` entry. */
export async function describeSonarRemediationBaseline(config: Config, input: { project: string; branch: string; rule: string },
  ports: SonarRemediationPorts = {}): Promise<{ contextScheme: string; analysisId: string; revision: string; policy: Policy }> {
  const base = URL.parse(config.sonarUrl ?? '');
  need(base && base.protocol === 'https:' && !base.username && !base.password && !base.search && !base.hash &&
    config.repos.some(r => r.sonarProject === input.project) && token(input.project) && token(input.rule), 'sonar-config');
  const api = client(base!, ports);
  const id: Identity = { repository: '', instance: '', project: input.project, branch: input.branch, sha: '' };
  const analysis = await latest(api, id, input.branch);
  const live = await readLivePolicy(api, input.project, input.rule), gate = await readGate(api, analysis.key);
  return { contextScheme: sonarContextScheme, analysisId: analysis.key, revision: analysis.revision,
    policy: { gate: gate.digest, profile: live.profile, rules: live.rules, coverage: live.coverage } };
}
