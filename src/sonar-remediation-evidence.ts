/**
 * Issue #4A: compare normalized, authenticated receipts to operator-owned scope.
 * This module performs no acquisition or verification of provenance: the adapter
 * must authenticate the service, reconstruct a coherent full-branch snapshot,
 * derive comparable context/policy identities and independently inspect the Git diff.
 * A positive result is scanner evidence only; it never authorizes a write.
 */
type Revision = { branch: string; sha: string };
type ScopeIdentity = { repository: string; instance: string; project: string };
type ScanIdentity = ScopeIdentity & Revision;
type FilePair = { before: string; after: string };
type Policy = { gate: string; profile: string; rules: string; coverage: string };
type FindingStatus = 'open' | 'accepted' | 'false-positive' | 'resolved';
export type TrustedScope = ScopeIdentity & {
  baseline: Revision; candidate: Revision; policy: Policy; rule: string; findingKey: string; contextScheme: string; files: FilePair[];
};
export type Finding = {
  key: string; rule: string; impact: string; component: string; path: string; line: number | null;
  /** Digest of normalized source context, comparable across the two revisions. Null means unavailable. */
  context: string | null; status: FindingStatus; version: string; ref: string;
};
export type SonarInventoryPage = { analysisId: string; index: number; pageSize: number; total: number; findings: Finding[] };
export type Scan = ScanIdentity & {
  id: string; taskId: string; ref: string; policy: Policy; ruleActive: boolean;
  snapshot: 'full-branch' | 'pr-diff' | 'unknown'; findingsScope: 'all-statuses' | 'open-only' | 'unknown';
  contextScheme: string; covered: string[]; pages: SonarInventoryPage[];
};
type DiffFact = 'absent' | 'present' | 'unknown';
export type EvidencePacket = {
  before: Scan; after: Scan;
  task: ScanIdentity & { id: string; analysisId: string | null; status: 'pending' | 'completed' | 'unavailable' | 'failed' };
  gate: ScanIdentity & { analysisId: string; policy: string; status: 'passed' | 'failed' | 'unknown' };
  current: ScanIdentity & { analysisId: string; finding: Finding | null; ref: string };
  reviewedDiff: {
    repository: string; base: string; candidate: string; ref: string; changes: FilePair[];
    suppression: DiffFact; scopeChanges: DiffFact; policyChanges: DiffFact;
    findingStatusChanges: DiffFact; weakenedTests: DiffFact;
  };
};

type Refs = Partial<Record<'baseline' | 'candidate' | 'finding' | 'current' | 'diff' | 'related', string>>;
type Outcome = 'verified' | 'blocked' | 'hold' | 'skip' | 'waiting' | 'retry';
type Reason = 'invalid-scope' | 'invalid-evidence' | 'invalid-baseline' | 'invalid-candidate' | 'invalid-task'
  | 'invalid-gate' | 'baseline-scope-mismatch' | 'candidate-scope-mismatch' | 'task-binding-mismatch'
  | 'task-analysis-mismatch' | 'analysis-identity-reused' | 'gate-analysis-mismatch' | 'policy-changed'
  | 'rule-disabled' | 'context-scheme-mismatch' | 'scan-pending' | 'scanner-unavailable' | 'scan-failed' | 'gate-incomplete'
  | 'original-gate-failed' | 'coverage-incomplete' | 'baseline-pages-incomplete' | 'candidate-pages-incomplete'
  | 'baseline-finding-missing' | 'finding-accepted' | 'finding-false-positive' | 'finding-externally-resolved'
  | 'finding-changed' | 'finding-status-snapshot-mismatch' | 'finding-outside-scope'
  | 'diff-incomplete' | 'diff-binding-mismatch' | 'diff-outside-scope' | 'disallowed-change'
  | 'finding-still-present' | 'finding-status-changed' | 'equivalent-finding' | 'new-relevant-finding'
  | 'ambiguous-finding-identity' | 'finding-disappeared';
export type RemediationDecision = Readonly<{
  outcome: Outcome; reason: Reason; refs: Readonly<Refs>;
  revisions?: Readonly<{ base: string; candidate: string }>;
}>;

const policyKeys = ['gate', 'profile', 'rules', 'coverage'] as const;
const shortcutKeys = ['suppression', 'scopeChanges', 'policyChanges', 'findingStatusChanges', 'weakenedTests'] as const;
const maxFindings = 10_000, maxPages = 100, maxPageSize = 500, maxFiles = 10_000, maxChanges = 100;
type Fields = Record<string, unknown>;
const object = (v: unknown): v is Fields => v !== null && typeof v === 'object' && !Array.isArray(v);
const token = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 160 && !/[^A-Za-z0-9_.:-]/u.test(v);
const hex = (v: unknown, n: number): v is string => typeof v === 'string' && v.length === n && !/[^a-f0-9]/u.test(v) && v !== '0'.repeat(n);
const evidenceRef = (v: unknown): v is string => typeof v === 'string' && v.length === 71 && v.startsWith('sha256:') && hex(v.slice(7), 64);
const path = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 240 &&
  !/[\\:\u0000-\u001f\u007f]/u.test(v) && v.split('/').every(s => s.length > 0 && s !== '.' && s !== '..');
const branch = (v: unknown): v is string => path(v) && !/[~^?*\[\]\s]/u.test(v) && !v.startsWith('-');
const rev = (v: unknown): v is Revision => object(v) && branch(v.branch) && hex(v.sha, 40);
const policy = (v: unknown): v is Policy => object(v) && policyKeys.every(k => hex(v[k], 64));
const samePolicy = (a: Policy, b: Policy) => policyKeys.every(k => a[k] === b[k]);
const scopeId = (v: unknown): boolean => object(v) && typeof v.repository === 'string' && v.repository.length <= 160 &&
  v.repository.split('/').length === 2 && v.repository.split('/').every(p => token(p) && p !== '.' && p !== '..') && token(v.instance) && token(v.project);

function pairs(input: unknown): input is FilePair[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > maxChanges) return false;
  const left = new Set<string>(), right = new Set<string>();
  for (const v of input) {
    if (!object(v) || !path(v.before) || !path(v.after) || left.has(v.before) || right.has(v.after)) return false;
    left.add(v.before); right.add(v.after);
  }
  return true;
}
function validScope(v: unknown): v is TrustedScope {
  return object(v) && scopeId(v) && rev(v.baseline) && rev(v.candidate) &&
    v.baseline.sha !== v.candidate.sha && v.baseline.branch !== v.candidate.branch &&
    token(v.rule) && token(v.findingKey) && token(v.contextScheme) && policy(v.policy) && pairs(v.files);
}
function sameScope(d: unknown, s: TrustedScope, revision: Revision): boolean {
  return object(d) && d.repository === s.repository && d.instance === s.instance && d.project === s.project &&
    d.branch === revision.branch && d.sha === revision.sha;
}
function scan(v: unknown): v is Scan {
  return object(v) && token(v.id) && token(v.taskId) && evidenceRef(v.ref) && policy(v.policy) &&
    typeof v.ruleActive === 'boolean' && token(v.contextScheme) &&
    (v.snapshot === 'full-branch' || v.snapshot === 'pr-diff' || v.snapshot === 'unknown');
}
function finding(v: unknown): v is Finding {
  return object(v) && token(v.key) && token(v.rule) && token(v.impact) && typeof v.component === 'string' && v.component.length <= 320 &&
    v.component.length > 0 && !/[^A-Za-z0-9_./:\[\]() -]/u.test(v.component) && path(v.path) &&
    (v.line === null || (typeof v.line === 'number' && Number.isSafeInteger(v.line) && v.line > 0)) &&
    (v.context === null || hex(v.context, 64)) && hex(v.version, 64) && evidenceRef(v.ref) &&
    (v.status === 'open' || v.status === 'accepted' || v.status === 'false-positive' || v.status === 'resolved');
}
function coverage(v: unknown): Set<string> | undefined {
  if (!Array.isArray(v) || v.length > maxFiles) return undefined;
  const result = new Set<string>();
  for (const p of v) {
    if (!path(p) || result.has(p)) return undefined;
    result.add(p);
  }
  return result;
}
/** Normalize one bounded page. Copy only typed fields, never raw provider messages. */
export function readSonarInventoryPage(v: unknown, analysisId: string): SonarInventoryPage | undefined {
  if (!object(v) || v.analysisId !== analysisId || typeof v.total !== 'number' || !Number.isInteger(v.total) ||
      v.total < 0 || v.total > maxFindings || typeof v.pageSize !== 'number' || !Number.isInteger(v.pageSize) ||
      v.pageSize < 1 || v.pageSize > maxPageSize || typeof v.index !== 'number' || !Number.isInteger(v.index) ||
      v.index < 1 || v.index > Math.max(1, Math.ceil(v.total / v.pageSize)) ||
      Math.ceil(v.total / v.pageSize) > maxPages ||
      !Array.isArray(v.findings) || v.findings.length !== Math.min(v.pageSize, v.total - (v.index - 1) * v.pageSize)) return undefined;
  const rows: Finding[] = [], keys = new Set<string>();
  for (const f of v.findings) {
    if (!finding(f) || keys.has(f.key)) return undefined;
    keys.add(f.key);
    const { key, rule, impact, component, path, line, context, status, version, ref } = f;
    rows.push({ key, rule, impact, component, path, line, context, status, version, ref });
  }
  return { analysisId, index: v.index, total: v.total, pageSize: v.pageSize, findings: rows };
}
function collect(s: Scan, covered: Set<string>): Finding[] | undefined {
  if (!Array.isArray(s.pages) || !s.pages.length || s.pages.length > maxPages) return undefined;
  const first = readSonarInventoryPage(s.pages[0], s.id);
  if (!first || s.pages.length !== Math.max(1, Math.ceil(first.total / first.pageSize))) return undefined;
  const rows: Finding[] = [], keys = new Set<string>();
  for (let i = 0; i < s.pages.length; i++) {
    const p = i === 0 ? first : readSonarInventoryPage(s.pages[i], s.id);
    if (!p || p.index !== i + 1 || p.pageSize !== first.pageSize || p.total !== first.total) return undefined;
    for (const f of p.findings) {
      if (!covered.has(f.path) || keys.has(f.key)) return undefined;
      keys.add(f.key); rows.push(f);
    }
  }
  return rows;
}

const ineligible: Record<Exclude<FindingStatus, 'open'>, Reason> = {
  accepted: 'finding-accepted', 'false-positive': 'finding-false-positive', resolved: 'finding-externally-resolved',
};
function sameFinding(a: Finding, b: Finding) {
  return a.key === b.key && a.rule === b.rule && a.impact === b.impact && a.component === b.component &&
    a.path === b.path && a.line === b.line && a.context === b.context && a.version === b.version;
}

type Comparison = { outcome: Outcome; reason: Reason; related?: string };
function compareFindings(selected: Finding, baseline: Finding[], candidate: Finding[], files: FilePair[]): Comparison {
  // Match unchanged unrelated findings once. A key is supporting evidence only; it
  // cannot override rule/context/file mismatch, or prove identity across branches.
  const beforePath = new Map(files.map(f => [f.after, f.before]));
  const edited = new Set(files.map(f => f.after));
  const old = baseline.filter(f => f.key !== selected.key && f.status === 'open' && f.context !== null);
  const byKey = new Map(old.map(f => [f.key, f]));
  // Bucket by canonical source identity to keep matching linear in scan size.
  const identity = (p: string, f: Finding) => JSON.stringify([p, f.rule, f.context]);
  const oldGroups = new Map<string, number>();
  for (const f of old) {
    const k = identity(f.path, f);
    oldGroups.set(k, (oldGroups.get(k) ?? 0) + 1);
  }
  const candidatePath = (f: Finding) => beforePath.get(f.path) ?? f.path;
  const relevant = candidate.filter(f => f.rule === selected.rule || (edited.has(f.path) && f.status === 'open'));
  const unmatched: Finding[] = [];
  for (const f of relevant) {
    const p = candidatePath(f);
    if (f.rule === selected.rule && f.context === selected.context) {
      // Another same-context finding might be unrelated, or the original might
      // have moved. Neither a repeated key nor a path can settle that ambiguity.
      const ambiguous = oldGroups.has(identity(p, f)) && f.status === 'open';
      return { outcome: ambiguous ? 'hold' : 'blocked',
        reason: ambiguous ? 'ambiguous-finding-identity' : 'equivalent-finding', related: f.ref };
    }
    if (f.context === null) return { outcome: 'hold', reason: 'ambiguous-finding-identity', related: f.ref };
    if (f.status !== 'open') continue;
    const previous = byKey.get(f.key);
    if (previous && previous.path === p && previous.context === f.context && previous.rule === f.rule && f.status === 'open') {
      const k = identity(p, f);
      oldGroups.set(k, (oldGroups.get(k) ?? 1) - 1);
    } else unmatched.push(f);
  }

  for (const f of unmatched) {
    const p = candidatePath(f), k = identity(p, f), available = oldGroups.get(k) ?? 0;
    if (available < 1) return { outcome: 'blocked', reason: 'new-relevant-finding', related: f.ref };
    oldGroups.set(k, available - 1);
  }
  return { outcome: 'verified', reason: 'finding-disappeared' };
}

export function decideSonarRemediation(scope: unknown, evidence: unknown): RemediationDecision {
  if (!validScope(scope)) return { outcome: 'hold', reason: 'invalid-scope', refs: {} };
  const refs: Refs = {};
  const result = (outcome: Outcome, reason: Reason): RemediationDecision => ({
    outcome, reason, refs: { ...refs }, revisions: { base: scope.baseline.sha, candidate: scope.candidate.sha },
  });
  if (!object(evidence)) return result('hold', 'invalid-evidence');
  const { before, after, task, gate, current, reviewedDiff } = evidence;
  if (!scan(before)) return result('hold', 'invalid-baseline');
  if (!sameScope(before, scope, scope.baseline)) return result('hold', 'baseline-scope-mismatch');
  refs.baseline = before.ref;
  if (!samePolicy(scope.policy, before.policy)) return result('blocked', 'policy-changed');
  if (!before.ruleActive) return result('blocked', 'rule-disabled');
  if (before.contextScheme !== scope.contextScheme) return result('hold', 'context-scheme-mismatch');
  const baseCoverage = coverage(before.covered);
  if (before.snapshot !== 'full-branch' || before.findingsScope !== 'all-statuses' || !baseCoverage) return result('hold', 'coverage-incomplete');
  const baseline = collect(before, baseCoverage);
  if (!baseline) return result('hold', 'baseline-pages-incomplete');
  const selected = baseline.find(row => row.key === scope.findingKey);
  if (!selected) return result('skip', 'baseline-finding-missing');
  if (selected.rule !== scope.rule || !scope.files.some(p => p.before === selected.path)) return result('blocked', 'finding-outside-scope');
  refs.finding = selected.ref;
  if (selected.status !== 'open') return result('skip', ineligible[selected.status]);
  if (!object(current) || !evidenceRef(current.ref) ||
      current.analysisId !== before.id || !sameScope(current, scope, scope.baseline)) return result('hold', 'finding-status-snapshot-mismatch');
  refs.current = current.ref;
  if (current.finding === null) return result('skip', 'finding-changed');
  if (!finding(current.finding)) return result('hold', 'finding-status-snapshot-mismatch');
  if (current.finding.key !== selected.key || current.finding.rule !== selected.rule) return result('skip', 'finding-changed');
  if (current.finding.status !== 'open') return result('skip', ineligible[current.finding.status]);
  if (!sameFinding(selected, current.finding)) return result('skip', 'finding-changed');
  if (!selected.context) return result('hold', 'ambiguous-finding-identity');

  if (!object(reviewedDiff) || !evidenceRef(reviewedDiff.ref) || !pairs(reviewedDiff.changes)) return result('hold', 'diff-incomplete');
  if (reviewedDiff.repository !== scope.repository || reviewedDiff.base !== scope.baseline.sha ||
      reviewedDiff.candidate !== scope.candidate.sha) return result('hold', 'diff-binding-mismatch');
  refs.diff = reviewedDiff.ref;
  if (!reviewedDiff.changes.every(pair => scope.files.some(f => f.before === pair.before && f.after === pair.after)) ||
      !reviewedDiff.changes.some(f => f.before === selected.path)) return result('blocked', 'diff-outside-scope');
  if (shortcutKeys.some(k => reviewedDiff[k] === 'present')) return result('blocked', 'disallowed-change');
  if (shortcutKeys.some(k => reviewedDiff[k] !== 'absent')) return result('hold', 'diff-incomplete');

  if (!object(task) || !token(task.id)) return result('hold', 'invalid-task');
  if (!sameScope(task, scope, scope.candidate)) return result('hold', 'task-binding-mismatch');
  if (task.status === 'pending') return result('waiting', 'scan-pending');
  if (task.status === 'unavailable') return result('retry', 'scanner-unavailable');
  if (task.status === 'failed') return result('blocked', 'scan-failed');
  if (task.status !== 'completed' || !token(task.analysisId)) return result('hold', 'invalid-task');
  if (!scan(after)) return result('hold', 'invalid-candidate');
  if (!sameScope(after, scope, scope.candidate)) return result('hold', 'candidate-scope-mismatch');
  if (before.id === after.id || before.taskId === after.taskId) return result('hold', 'analysis-identity-reused');
  if (task.id !== after.taskId) return result('hold', 'task-binding-mismatch');
  if (task.analysisId !== after.id) return result('hold', 'task-analysis-mismatch');
  refs.candidate = after.ref;
  if (!object(gate) || !hex(gate.policy, 64)) return result('hold', 'invalid-gate');
  if (gate.analysisId !== after.id || !sameScope(gate, scope, scope.candidate)) return result('hold', 'gate-analysis-mismatch');
  if (!samePolicy(scope.policy, after.policy) || scope.policy.gate !== gate.policy) return result('blocked', 'policy-changed');
  if (!after.ruleActive) return result('blocked', 'rule-disabled');
  if (after.contextScheme !== scope.contextScheme) return result('hold', 'context-scheme-mismatch');
  if (gate.status === 'failed') return result('blocked', 'original-gate-failed');
  if (gate.status !== 'passed') return result('hold', 'gate-incomplete');
  const headCoverage = coverage(after.covered);
  if (after.snapshot !== 'full-branch' || after.findingsScope !== 'all-statuses' || !headCoverage ||
      !reviewedDiff.changes.every(f => baseCoverage.has(f.before) && headCoverage.has(f.after))) return result('hold', 'coverage-incomplete');
  // A policy can stay unchanged even when the scanner omits a file. The
  // comparable universe is the actual baseline coverage plus reviewed renames.
  const renames = new Map(reviewedDiff.changes.map(pair => [pair.before, pair.after]));
  const expectedPaths = new Set([...baseCoverage].map(file => renames.get(file) ?? file));
  if (expectedPaths.size !== baseCoverage.size || headCoverage.size !== expectedPaths.size ||
      [...expectedPaths].some(file => !headCoverage.has(file))) return result('hold', 'coverage-incomplete');
  const candidate = collect(after, headCoverage);
  if (!candidate) return result('hold', 'candidate-pages-incomplete');
  const sameKey = candidate.find(f => f.key === selected.key);
  if (sameKey) {
    refs.related = sameKey.ref;
    return result('blocked', sameKey.status === 'open' ? 'finding-still-present' : 'finding-status-changed');
  }
  const comparison = compareFindings(selected, baseline, candidate, reviewedDiff.changes);
  if (comparison.related) refs.related = comparison.related;
  return result(comparison.outcome, comparison.reason);
}
