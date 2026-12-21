import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { requestJson } from './issue-triage-http.ts';
import type { AdmissionSnapshot, CauseReview } from './sonar-admission-evidence.ts';
import type { SonarCaseEvidence } from './sonar-case-admission.ts';
import { checkStateFile, stateIO, trustedStateDirectory } from './state-path.ts';
import { pilotCaseId, Store } from './store.ts';
import type { Config, Signal } from './types.ts';

/**
 * Issue #4 production case evidence. Authority is an operator-reviewed receipt in
 * `<stateDir>/sonar-cause.json`, bound to (a) the exact finding pin including its
 * version, (b) one authenticated GitHub issue read, and (c) one stored pilot case.
 * Issue text is only hashed, never interpreted. Everything is re-read on every call,
 * so editing or deleting the receipt, or any change in the issue or the stored case,
 * fails closed on the next read.
 *
 * Receipt (JSON object, exactly these keys, no others):
 *   version: 1
 *   reviewer: string                 operator id, [A-Za-z0-9_.:-]{1,160}
 *   reviewedAt: string               ISO-8601 timestamp (audit only)
 *   verdict: 'same-cause' | 'different-cause' | 'uncertain'
 *   repository: 'owner/repo'         must be a configured repo and equal the scan scope
 *   base: 40 lowercase hex           baseline commit of the scan
 *   canonicalCase: string            pilotCaseId(repository, issueNumber)
 *   caseSignalId: string             Signal.id of the stored case
 *   issueNumber: positive integer
 *   issueVersion: 64 hex             githubIssueDigests(...).version of the reviewed issue
 *   issueSourceRef: 'sha256:<64 hex>' githubIssueDigests(...).sourceRef
 *   finding: { instance, project, id, analysis, version (64 hex), sourceRef ('sha256:<64 hex>') }
 *   causeRef: 'sha256:<64 hex>'      digest of the reviewer's independent same-cause analysis;
 *                                    must differ from issueSourceRef and finding.sourceRef
 */
export const causeReceiptFile = 'sonar-cause.json';

type Fields = Record<string, unknown>;
type Pin = Parameters<SonarCaseEvidence['readCase']>[0];
type Observation = NonNullable<Awaited<ReturnType<SonarCaseEvidence['readCase']>>>;
type Verdict = 'same-cause' | 'different-cause' | 'uncertain';
type Receipt = Readonly<{
  verdict: Verdict; repository: string; base: string; canonicalCase: string; caseSignalId: string; issueNumber: number;
  issueVersion: string; issueSourceRef: string; causeRef: string;
  finding: Readonly<{ instance: string; project: string; id: string; analysis: string; version: string; sourceRef: string }>;
}>;
type IssueDigests = Readonly<{ open: boolean; order: number; version: string; sourceRef: string }>;

const origin = 'https://api.github.com';
const maxReceiptBytes = 16 * 1024, maxIssueBytes = 512 * 1024;
const receiptKeys = ['version', 'reviewer', 'reviewedAt', 'verdict', 'repository', 'base', 'canonicalCase', 'caseSignalId',
  'issueNumber', 'issueVersion', 'issueSourceRef', 'finding', 'causeRef'];
const findingKeys = ['instance', 'project', 'id', 'analysis', 'version', 'sourceRef'];
const object = (v: unknown): v is Fields => v !== null && typeof v === 'object' && !Array.isArray(v);
const sameKeys = (v: Fields, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/u.test(v);
const hex = (v: unknown, n: number): v is string => typeof v === 'string' && v.length === n && /^[a-f0-9]+$/u.test(v) && !/^0+$/u.test(v);
const ref = (v: unknown): v is string => typeof v === 'string' && v.startsWith('sha256:') && hex(v.slice(7), 64);
const repositoryName = (v: unknown): v is string => typeof v === 'string' && v.length <= 160 && v.split('/').length === 2 &&
  v.split('/').every(p => token(p) && p !== '.' && p !== '..');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Digests of one GitHub issue payload. Operators use the same function to fill the receipt. */
export function githubIssueDigests(repository: string, number: number, payload: unknown): IssueDigests | undefined {
  if (!object(payload) || payload.number !== number || Object.hasOwn(payload, 'pull_request') ||
      typeof payload.repository_url !== 'string' ||
      payload.repository_url.toLowerCase() !== `${origin}/repos/${repository}`.toLowerCase() ||
      (payload.state !== 'open' && payload.state !== 'closed') || typeof payload.title !== 'string' ||
      (payload.body !== null && typeof payload.body !== 'string') || typeof payload.updated_at !== 'string') return undefined;
  const order = Date.parse(payload.updated_at);
  if (!Number.isSafeInteger(order) || order < 1) return undefined;
  const user = object(payload.user) && typeof payload.user.login === 'string' ? payload.user.login : '';
  const labels = Array.isArray(payload.labels) ? payload.labels.map(l => object(l) ? l.name : l) : [];
  if (!labels.every(l => typeof l === 'string')) return undefined;
  const canonical = JSON.stringify(['nightcrew-sonar-issue-v1', repository.toLowerCase(), number, payload.state, payload.title,
    payload.body ?? '', payload.updated_at, user, labels.sort((a, b) => a < b ? -1 : Number(a > b))]);
  return { open: payload.state === 'open', order, version: sha256(canonical), sourceRef: `sha256:${sha256(`source\n${canonical}`)}` };
}

function parseReceipt(text: string, config: Config): Receipt | undefined {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return undefined; }
  if (!object(v) || !sameKeys(v, receiptKeys) || v.version !== 1 || !token(v.reviewer) ||
      typeof v.reviewedAt !== 'string' || !Number.isFinite(Date.parse(v.reviewedAt)) ||
      (v.verdict !== 'same-cause' && v.verdict !== 'different-cause' && v.verdict !== 'uncertain') ||
      !repositoryName(v.repository) || !config.repos.some(r => r.slug.toLowerCase() === (v.repository as string).toLowerCase()) ||
      !hex(v.base, 40) || !token(v.canonicalCase) || !token(v.caseSignalId) ||
      typeof v.issueNumber !== 'number' || !Number.isSafeInteger(v.issueNumber) || v.issueNumber < 1 ||
      v.canonicalCase !== pilotCaseId(v.repository, v.issueNumber) || !hex(v.issueVersion, 64) ||
      !ref(v.issueSourceRef) || !ref(v.causeRef) || !object(v.finding) || !sameKeys(v.finding, findingKeys)) return undefined;
  const f = v.finding;
  if (!token(f.instance) || !token(f.project) || !token(f.id) || !token(f.analysis) || !hex(f.version, 64) || !ref(f.sourceRef) ||
      new Set([v.issueSourceRef, f.sourceRef, v.causeRef]).size !== 3) return undefined;
  return { verdict: v.verdict, repository: v.repository, base: v.base, canonicalCase: v.canonicalCase,
    caseSignalId: v.caseSignalId, issueNumber: v.issueNumber, issueVersion: v.issueVersion,
    issueSourceRef: v.issueSourceRef, causeRef: v.causeRef,
    finding: { instance: f.instance, project: f.project, id: f.id, analysis: f.analysis, version: f.version, sourceRef: f.sourceRef } };
}

/** Bounded read of a regular, single-link, operator-owned file. Undefined when absent or unsafe. */
function readReceipt(config: Config): Receipt | undefined {
  try {
    const path = join(trustedStateDirectory(config.stateDir), causeReceiptFile);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return undefined;
    stateIO(() => checkStateFile(path));
    const uid = process.getuid?.();
    if (!entry.isFile() || entry.size > maxReceiptBytes || (uid !== undefined && (entry.uid !== uid || (entry.mode & 0o077)))) return undefined;
    const fd = openSync(path, 'r');
    try {
      const opened = fstatSync(fd);
      if (opened.ino !== entry.ino || opened.dev !== entry.dev || opened.size !== entry.size) return undefined;
      const buffer = Buffer.alloc(entry.size);
      let read = 0;
      while (read < buffer.length) {
        const n = readSync(fd, buffer, read, buffer.length - read, read);
        if (!n) return undefined;
        read += n;
      }
      return parseReceipt(new TextDecoder('utf-8', { fatal: true }).decode(buffer), config);
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

function matchesPin(receipt: Receipt, pin: Pin): boolean {
  const f = receipt.finding;
  return receipt.repository.toLowerCase() === pin.repository.toLowerCase() && receipt.base === pin.base &&
    f.instance === pin.instance && f.project === pin.project && f.id === pin.finding.id &&
    f.analysis === pin.finding.analysis && f.version === pin.finding.version && pin.finding.state === 'open' &&
    f.sourceRef === pin.sourceRef;
}

/** Test seam: the exported production reader fixes both to the process environment and global fetch. */
export function createCaseEvidence(config: Config, env: NodeJS.ProcessEnv, fetcher: typeof fetch): SonarCaseEvidence | undefined {
  const authentication = env.GH_TOKEN;
  if (!authentication || !/^[A-Za-z0-9_.-]{1,8192}$/u.test(authentication) || !readReceipt(config)) return undefined;

  async function issue(receipt: Receipt): Promise<IssueDigests | undefined> {
    try {
      const payload = await requestJson(fetcher, origin, `/repos/${receipt.repository}/issues/${receipt.issueNumber}`,
        authentication!, { github: true, max: maxIssueBytes });
      const digests = githubIssueDigests(receipt.repository, receipt.issueNumber, payload);
      return digests?.version === receipt.issueVersion && digests.sourceRef === receipt.issueSourceRef ? digests : undefined;
    } catch { return undefined; }
  }

  function storedCase(receipt: Receipt, base: string): { generation: number } | undefined {
    let store: Store | undefined;
    try {
      store = new Store(config.stateDir);
      const row = store.db.prepare('SELECT repo, generation, signal FROM cases WHERE id=?').get(receipt.canonicalCase);
      if (typeof row?.repo !== 'string' || row.repo.toLowerCase() !== receipt.repository.toLowerCase() ||
          typeof row.generation !== 'number' || !Number.isSafeInteger(row.generation) || typeof row.signal !== 'string') return undefined;
      const signal = JSON.parse(row.signal) as Partial<Signal> | null;
      if (signal?.kind !== 'issue' || signal.repo?.toLowerCase() !== receipt.repository.toLowerCase() ||
          signal.issue !== receipt.issueNumber || signal.id !== receipt.caseSignalId ||
          (signal.base !== undefined && signal.base !== base)) return undefined;
      return { generation: row.generation };
    } catch { return undefined; } finally { store?.close(); }
  }

  return {
    async readCase(pin) {
      const receipt = readReceipt(config);
      if (!receipt || !matchesPin(receipt, pin)) return undefined;
      const digests = await issue(receipt);
      const found = storedCase(receipt, pin.base);
      if (!digests || !found) return undefined;
      const observed: Observation = { repository: receipt.repository, base: receipt.base, canonicalCase: receipt.canonicalCase,
        generation: found.generation, issueNumber: receipt.issueNumber, caseSignalId: receipt.caseSignalId,
        issue: { id: `github-issue-${receipt.issueNumber}`, version: digests.version, open: digests.open, order: digests.order },
        issueSourceRef: digests.sourceRef };
      return observed;
    },
    async reviewSameCause(snapshot: AdmissionSnapshot, sources): Promise<CauseReview | undefined> {
      const receipt = readReceipt(config);
      if (!receipt) return undefined;
      const f = receipt.finding, s = snapshot;
      if (receipt.repository.toLowerCase() !== s.repository.toLowerCase() || receipt.base !== s.base ||
          receipt.canonicalCase !== s.canonicalCase || f.id !== s.finding.id || f.analysis !== s.finding.analysis ||
          f.version !== s.finding.version || receipt.issueVersion !== s.issue.version ||
          s.issue.id !== `github-issue-${receipt.issueNumber}` ||
          sources.issueSourceRef !== receipt.issueSourceRef || sources.findingSourceRef !== f.sourceRef) return undefined;
      // A fresh authenticated read must still match what the operator reviewed.
      if (!await issue(receipt) || !storedCase(receipt, s.base)) return undefined;
      return { verdict: receipt.verdict, snapshot: s, issueSourceRef: receipt.issueSourceRef,
        findingSourceRef: f.sourceRef, causeRef: receipt.causeRef };
    },
  };
}

/** Undefined (no authority) without GH_TOKEN or a valid, protected receipt in the state directory. */
export function productionCaseEvidence(config: Config): SonarCaseEvidence | undefined {
  return createCaseEvidence(config, process.env, globalThis.fetch);
}
