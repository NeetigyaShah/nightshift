import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withoutCredentials } from './triage-model.ts';

export const classifications = ['bug', 'docs', 'feature', 'proposal', 'question', 'intended', 'invalid', 'undetermined'] as const;
const labelGroups = ['type', 'area', 'priority', 'platform'] as const;
export type Classification = typeof classifications[number];
export type LabelGroup = typeof labelGroups[number];
export type Excerpt = { id: string; path: string; startLine: number; text: string };
export type IssueTriagePacket = {
  version: 1;
  repository: { id: string; slug: string };
  issue: { number: number; url: string; revision: string; title: string; body: string };
  commit: string;
  excerpts: Excerpt[];
  policy: { version: string; labels: Record<LabelGroup, string[]>; allowReply: boolean };
  providerRoute: string;
};

type Binding = {
  version: 1; repository: IssueTriagePacket['repository']; issue: number; url: string; revision: string;
  commit: string; policyVersion: string; providerRoute: string; packetSha256: string;
};
export type Citation = {
  excerptId: string; path: string; startLine: number; endLine: number;
  offset: number; length: number; quoteSha256: string;
};
type Claim<T extends string = string> = { value: T; citations: Citation[] };
type Proposal = { classification: Claim<Classification>; labels: Claim[]; answer: Claim | null };
export type WorkerFailure = 'confinement-unavailable' | 'provider-failed' | 'invalid-output';
type Blocked = WorkerFailure | 'invalid-packet' | 'invalid-checkpoint' | 'insufficient-evidence' | 'reused-context';
export type DetectiveOutcome =
  | { status: 'completed'; binding: Binding; contextSha256: string; proposal: Proposal }
  | { status: 'blocked'; binding: Binding | null; reason: Blocked };
export type TriageDecision = {
  status: 'recommended' | 'abstained';
  binding: Binding | null;
  classification: Claim<Classification>;
  confidence: { level: 'supported' | 'insufficient'; rationale: string };
  labels: (Claim & { group: LabelGroup })[];
  answer: Claim | null;
  abstention: Blocked | 'unconfirmed-classification' | 'no-supported-recommendations' | null;
};

export type AskRequest = { role: 'detective' | 'investigator'; packet: IssueTriagePacket; proposal?: Proposal };
export type AskResult = { status: 'completed'; contextSha256: string; output: unknown } |
  { status: 'blocked'; reason: WorkerFailure };
/** A trusted, confined transport; never constructed from issue content or made available to the model. */
export type TriageWorker = { ask(request: AskRequest): Promise<AskResult> };

const sha256 = /^[a-f0-9]{64}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const unsafeControls = /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;
const activeReplyText = /[\r\n\t<>{}`@[\]]|:\/\/|\b(?:data|javascript|mailto|tel):|\bwww\.|#\d|^\//i;
type Fields = Record<string, unknown>;

function object(value: unknown, keys: readonly string[]): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function text(value: unknown, max: number, min = 1): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max &&
    !unsafeControls.test(value) && withoutCredentials(value);
}
function singleLine(value: unknown, max: number): value is string {
  return text(value, max) && value.trim() === value && !/[\n\t]/.test(value);
}
function matches(value: unknown, expression: RegExp): value is string {
  return typeof value === 'string' && expression.test(value) && !/[\r\n]/.test(value);
}
function boundedNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

// Copy only allowed fields in a fixed order. Never hash or pass through unknown input fields.
function normalizePacket(value: unknown): IssueTriagePacket | undefined {
  if (!object(value, ['version', 'repository', 'issue', 'commit', 'excerpts', 'policy', 'providerRoute']) || value.version !== 1 ||
      !matches(value.commit, /^[a-f0-9]{40}$/) || !matches(value.providerRoute, identifier) || !withoutCredentials(value.providerRoute)) return;
  const { repository, issue, policy } = value;
  if (!object(repository, ['id', 'slug']) || !matches(repository.id, /^[1-9][0-9]{0,19}$/) ||
      !matches(repository.slug, /^[a-z\d](?:[a-z\d-]{0,38})\/[a-z\d_.-]{1,100}$/i) || !withoutCredentials(repository.slug) ||
      repository.slug.split('/').slice(1).some(part => part === '.' || part === '..')) return;
  if (!object(issue, ['number', 'url', 'revision', 'title', 'body']) || !boundedNumber(issue.number, 1, Number.MAX_SAFE_INTEGER) ||
      issue.url !== `https://github.com/${repository.slug}/issues/${issue.number}` || !matches(issue.revision, sha256) ||
      !singleLine(issue.title, 240) || !text(issue.body, 4_000, 0)) return;
  if (!object(policy, ['version', 'labels', 'allowReply']) || !matches(policy.version, identifier) || !withoutCredentials(policy.version) ||
      typeof policy.allowReply !== 'boolean' || !object(policy.labels, labelGroups)) return;
  const labels: IssueTriagePacket['policy']['labels'] = { type: [], area: [], priority: [], platform: [] };
  const names = new Set<string>();
  for (const group of labelGroups) {
    const values = policy.labels[group];
    if (!Array.isArray(values) || values.length > 20) return;
    for (const name of values) {
      if (!singleLine(name, 50) || names.has(name)) return;
      labels[group].push(name);
      names.add(name);
    }
  }
  if (!Array.isArray(value.excerpts) || value.excerpts.length > 12) return;
  const excerpts: Excerpt[] = [];
  const ids = new Set<string>();
  for (const item of value.excerpts) {
    if (!object(item, ['id', 'path', 'startLine', 'text']) || !matches(item.id, identifier) || !withoutCredentials(item.id) || ids.has(item.id) ||
        !singleLine(item.path, 240) || !/^[\p{L}\p{N}._/ -]+$/u.test(item.path) ||
        item.path.split('/').some(part => !part.trim() || ['.', '..', '.git'].includes(part.toLowerCase())) ||
        !boundedNumber(item.startLine, 1, 10_000_000) || !text(item.text, 2_000)) return;
    ids.add(item.id);
    excerpts.push({ id: item.id, path: item.path, startLine: item.startLine, text: item.text });
  }
  return { version: 1, repository: { id: repository.id, slug: repository.slug },
    issue: { number: issue.number, url: issue.url, revision: issue.revision, title: issue.title, body: issue.body },
    commit: value.commit, excerpts, policy: { version: policy.version, labels, allowReply: policy.allowReply }, providerRoute: value.providerRoute };
}

function bind(packet: IssueTriagePacket): Binding {
  return { version: 1, repository: packet.repository, issue: packet.issue.number, url: packet.issue.url,
    revision: packet.issue.revision, commit: packet.commit, policyVersion: packet.policy.version,
    providerRoute: packet.providerRoute, packetSha256: digest(JSON.stringify(packet)) };
}

function locate(excerpt: Excerpt, offset: number, length: number): Citation {
  const quote = excerpt.text.slice(offset, offset + length);
  const startLine = excerpt.startLine + excerpt.text.slice(0, offset).split('\n').length - 1;
  return { excerptId: excerpt.id, path: excerpt.path, startLine, endLine: startLine + quote.split('\n').length - 1,
    offset, length, quoteSha256: digest(quote) };
}

function citation(raw: unknown, packet: IssueTriagePacket, saved: boolean): Citation | undefined {
  const keys = saved ? ['excerptId', 'path', 'startLine', 'endLine', 'offset', 'length', 'quoteSha256'] : ['excerptId', 'quote'];
  if (!object(raw, keys)) return;
  const excerpt = packet.excerpts.find(entry => entry.id === raw.excerptId);
  if (!excerpt) return;
  if (saved) {
    if (!boundedNumber(raw.offset, 0, excerpt.text.length - 1) || !boundedNumber(raw.length, 12, 320) || raw.offset + raw.length > excerpt.text.length) return;
    const result = locate(excerpt, raw.offset, raw.length);
    if (isDeepStrictEqual(raw, result)) return result;
    return;
  }
  if (!text(raw.quote, 320, 12) || raw.quote.trim() !== raw.quote || raw.quote.trim().length < 12) return;
  const offset = excerpt.text.indexOf(raw.quote);
  if (offset >= 0 && offset === excerpt.text.lastIndexOf(raw.quote)) return locate(excerpt, offset, raw.quote.length);
}

const undetermined = (): Claim<Classification> => ({ value: 'undetermined', citations: [] });
const groupOf = (packet: IssueTriagePacket, name: string) => labelGroups.find(group => packet.policy.labels[group].includes(name));
const workerFailures: readonly string[] = ['confinement-unavailable', 'provider-failed', 'invalid-output'];

function parseProposal(raw: unknown, packet: IssueTriagePacket, saved = false): Proposal | undefined {
  if (!object(raw, saved ? ['classification', 'labels', 'answer'] : ['classification', 'labels', 'answers']) ||
      !Array.isArray(raw.labels) || raw.labels.length > 12) return;
  const answers = saved ? raw.answer === null ? [] : [raw.answer] : raw.answers;
  if (!Array.isArray(answers) || answers.length > 1) return;
  const claimShape = (value: unknown) => object(value, ['value', 'citations']) && typeof value.value === 'string' &&
    Array.isArray(value.citations) && value.citations.length <= 3 && (saved || value.citations.every(source =>
      object(source, ['excerptId', 'quote']) && typeof source.excerptId === 'string' && typeof source.quote === 'string'));
  if (!claimShape(raw.classification) || !raw.labels.every(claimShape) || !answers.every(claimShape)) return;
  function claim(value: unknown, max: number): Claim | undefined {
    if (!object(value, ['value', 'citations']) || !singleLine(value.value, max) || !Array.isArray(value.citations) || value.citations.length > 3) return;
    const citations: Citation[] = [];
    for (const source of value.citations) {
      const found = citation(source, packet, saved);
      if (!found || citations.some(existing => isDeepStrictEqual(existing, found))) return;
      citations.push(found);
    }
    return { value: value.value, citations };
  }
  const candidate = claim(raw.classification, 20);
  const value = classifications.find(kind => kind === candidate?.value);
  const classification: Claim<Classification> = candidate && value && value !== 'undetermined' && candidate.citations.length
    ? { value, citations: candidate.citations } : undetermined();
  const labels: Claim[] = [];
  if (classification.value !== 'undetermined') {
    for (const item of raw.labels) {
      const label = claim(item, 50);
      if (label?.citations.length && groupOf(packet, label.value) && !labels.some(existing => existing.value === label.value)) labels.push(label);
    }
  }
  const answer = claim(answers[0], 360);
  return { classification, labels, answer: classification.value === 'question' && packet.policy.allowReply &&
    answer?.citations.length && !activeReplyText.test(answer.value) ? answer : null };
}

async function ask(worker: TriageWorker, request: AskRequest): Promise<AskResult> {
  try {
    const result = await worker.ask(request);
    if (result?.status === 'completed' && matches(result.contextSha256, sha256)) return result;
    if (result?.status === 'blocked' && workerFailures.includes(result.reason)) {
      return { status: 'blocked', reason: result.reason };
    }
    return { status: 'blocked', reason: 'invalid-output' };
  } catch { return { status: 'blocked', reason: 'provider-failed' }; }
}

/** Consult only the pinned evidence. Result is safe to checkpoint, not an authorization. */
export async function runDetective(input: unknown, worker: TriageWorker): Promise<DetectiveOutcome> {
  const packet = normalizePacket(input);
  if (!packet) return { status: 'blocked', binding: null, reason: 'invalid-packet' };
  const binding = bind(packet);
  if (!packet.excerpts.length) return { status: 'blocked', binding, reason: 'insufficient-evidence' };
  const result = await ask(worker, { role: 'detective', packet });
  if (result.status === 'blocked') return { ...result, binding };
  const proposal = parseProposal(result.output, packet);
  return proposal ? { status: 'completed', binding, contextSha256: result.contextSha256, proposal } :
    { status: 'blocked', binding, reason: 'invalid-output' };
}

function abstain(binding: Binding | null, reason: Blocked | 'unconfirmed-classification'): TriageDecision {
  return { status: 'abstained', binding, classification: undetermined(),
    confidence: { level: 'insufficient', rationale: 'No classification was independently supported on the pinned evidence.' },
    labels: [], answer: null, abstention: reason };
}

/** Resume with the same packet and a JSON round-trip of a completed Detective outcome. */
export async function runInvestigator(input: unknown, detective: unknown, worker: TriageWorker): Promise<TriageDecision> {
  const packet = normalizePacket(input);
  if (!packet) return abstain(null, 'invalid-packet');
  const binding = bind(packet);
  if (object(detective, ['status', 'binding', 'reason']) && detective.status === 'blocked' &&
      isDeepStrictEqual(detective.binding, binding) && typeof detective.reason === 'string' &&
      (workerFailures.includes(detective.reason) || detective.reason === 'insufficient-evidence')) {
    return abstain(binding, detective.reason as WorkerFailure | 'insufficient-evidence');
  }
  if (!object(detective, ['status', 'binding', 'contextSha256', 'proposal']) || detective.status !== 'completed' ||
      !isDeepStrictEqual(detective.binding, binding) || !matches(detective.contextSha256, sha256)) return abstain(binding, 'invalid-checkpoint');
  const proposal = parseProposal(detective.proposal, packet, true);
  if (!proposal || !isDeepStrictEqual(proposal, detective.proposal)) return abstain(binding, 'invalid-checkpoint');
  if (!packet.excerpts.length) return abstain(binding, 'insufficient-evidence');
  const result = await ask(worker, { role: 'investigator', packet, proposal });
  if (result.status === 'blocked') return abstain(binding, result.reason);
  if (result.contextSha256 === detective.contextSha256) return abstain(binding, 'reused-context');
  const review = parseProposal(result.output, packet);
  if (!review) return abstain(binding, 'invalid-output');
  if (review.classification.value === 'undetermined' || review.classification.value !== proposal.classification.value) {
    return abstain(binding, 'unconfirmed-classification');
  }
  const agreed = review.labels.filter(label => proposal.labels.some(candidate => candidate.value === label.value))
    .map(label => ({ ...label, group: groupOf(packet, label.value)! }));
  // Type and priority are exclusive. Conflicting recommendations in either group are all withheld.
  const labels = agreed.filter(({ group }) => group !== 'type' && group !== 'priority' || agreed.filter(label => label.group === group).length === 1);
  const answer = review.answer?.value === proposal.answer?.value ? review.answer : null;
  return { status: labels.length || answer ? 'recommended' : 'abstained', binding, classification: review.classification,
    confidence: { level: 'supported', rationale: 'Both roles supported the same classification with citations to the pinned evidence.' },
    labels, answer, abstention: labels.length || answer ? null : 'no-supported-recommendations' };
}
