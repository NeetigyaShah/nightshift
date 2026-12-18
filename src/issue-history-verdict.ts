import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { id, record } from './issue-triage-config.ts';
import { withoutCredentials } from './triage-model.ts';
import type { HistoryRecord } from './issue-history-candidates.ts';

type Repository = HistoryRecord['repository'];
type Relation = 'same-cause' | 'same-request';
type Pin = Readonly<{ number: number; revision: string }>;
export type HistoryVerdictPair = Readonly<{ repository: Repository; subject: Pin; candidate: Pin & Readonly<{ kind: 'issue' | 'pull' }> }>;
type Pair = HistoryVerdictPair;
type Side = 'subject' | 'candidate';
type Carrier = Readonly<{ id: string; text: string }>;
type Authority = Readonly<{
  side: 'authority'; sourceId: string; revision: string; relation: Relation;
  stance: 'corroborates' | 'contradicts'; pair: Pair;
} & ({ kind: 'maintainer-comment'; actorId: string } | { kind: 'independent-finding' })>;
export type HistoryVerdictEvidence = Carrier & (
  | Readonly<{ side: Side; pin: Pin } & ({ kind: 'body' } | { kind: 'comment'; sourceId: string; revision: string })>
  | Authority
  | Readonly<{ side: 'change'; kind: 'pr-change'; pin: Pin; commit: string }>
);
/** Built by the trusted caller from authorized reads, never directly from report or worker JSON. */
export type HistoryVerdictPacket = Readonly<{ version: 1; pair: Pair; evidence: readonly HistoryVerdictEvidence[] }>;
type Citation = Readonly<{ excerptId: string; offset: number; length: number; quoteSha256: string }>;
type Support = Readonly<{ relation: Relation; subject: Citation; candidate: Citation; authority: Citation; change: Citation | null }>;
type Binding = Readonly<{ version: 1; capability: string; packetSha256: string }>;
type Role = 'detective' | 'investigator';
type Request = Readonly<{ role: Role; requestId: string; capability: string; packet: HistoryVerdictPacket } &
  ({ role: 'detective' } | { role: 'investigator'; proposal: Support })>;

/** The trusted adapter attests a fresh, confined, read-only context via the envelope, not via model output. */
export type HistoryVerdictWorker = Readonly<{
  ask(request: Request): Promise<{
    status: 'completed'; requestId: string; capability: string; fresh: true; contextSha256: string; output: unknown;
  } | { status: 'unavailable' }>;
}>;
export type HistoryVerdictServices = Readonly<{
  capability: string;
  /** Protected host key, at least 32 bytes; stable across resume and never sent to the worker. */
  checkpointKey: Uint8Array;
  worker: HistoryVerdictWorker;
}>;
type Reason = 'invalid-packet' | 'worker-unavailable' | 'unknown-context' | 'reused-context' | 'unsupported-evidence' |
  'conflicting-evidence' | 'invalid-checkpoint' | 'disagreement';
type Abstention = Readonly<{ status: 'abstained'; reason: Reason }>;
type Completed = Readonly<{ status: 'completed'; binding: Binding; contextSha256: string; proposal: Support }>;
export type HistoryDetectiveResult = (Completed & Readonly<{ seal: string }>) | Abstention;
export type HistoryVerdict = Abstention | Readonly<{
  status: 'supported'; relation: Relation; pair: Pair; packetSha256: string;
  evidence: Readonly<{ detective: Omit<Support, 'relation' | 'change'>; investigator: Omit<Support, 'relation' | 'change'> }>;
  /** Exact, short explanatory excerpt locators; does not assert merge, applicability, shipment or regression. */
  prChange?: Readonly<{ commit: string; evidence: Citation }>;
}>;

const abstain = (reason: Reason): Abstention => ({ status: 'abstained', reason });
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha256 = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v) && v.length === 64;
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{40}$/u.test(v) && v.length === 40;
const identifier = (v: unknown): v is string => typeof v === 'string' && v.length <= 80 && /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/u.test(v) && withoutCredentials(v);
const relation = (v: unknown): v is Relation => v === 'same-cause' || v === 'same-request';
const safeNumber = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
function canonicalId(value: unknown): string | undefined {
  const parsed = id(value);
  return parsed && String(Number(parsed)) === parsed ? parsed : undefined;
}
const controls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u;
type Fields = Record<string, unknown>;
function shape(value: unknown, names: readonly string[]): value is Fields {
  const fields = record(value);
  return !!fields && Object.keys(fields).length === names.length && names.every(name => Object.hasOwn(fields, name));
}
function pin(value: unknown, candidate = false): Pin | undefined {
  if (!shape(value, candidate ? ['number', 'revision', 'kind'] : ['number', 'revision']) ||
      !safeNumber(value.number) || !sha256(value.revision)) return;
  return { number: value.number, revision: value.revision };
}
const samePin = (a: Pin, b: Pin) => a.number === b.number && a.revision === b.revision;
function pair(value: unknown): Pair | undefined {
  if (!shape(value, ['repository', 'subject', 'candidate']) || !shape(value.repository, ['id', 'slug'])) return;
  const { slug } = value.repository, repositoryId = canonicalId(value.repository.id);
  const subject = pin(value.subject), candidate = pin(value.candidate, true), kind = record(value.candidate)?.kind;
  if (!repositoryId || typeof slug !== 'string' || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/iu.test(slug) ||
      /[\r\n]/u.test(slug) || ['.', '..'].includes(slug.split('/')[1]!) || !withoutCredentials(slug) ||
      !subject || !candidate || subject.number === candidate.number || (kind !== 'issue' && kind !== 'pull')) return;
  return { repository: { id: repositoryId, slug: slug.toLowerCase() }, subject, candidate: { ...candidate, kind } };
}
function samePair(a: Pair, b: Pair) {
  return a.repository.id === b.repository.id && a.repository.slug === b.repository.slug && samePin(a.subject, b.subject) &&
    samePin(a.candidate, b.candidate) && a.candidate.kind === b.candidate.kind;
}
function evidenceEntry(value: unknown, expected: Pair): HistoryVerdictEvidence | undefined {
  const raw = record(value);
  if (!raw || typeof raw.id !== 'string' || raw.id.length > 3 || !/^E[1-9]\d?$/u.test(raw.id) || /[\r\n]/u.test(raw.id) ||
      typeof raw.text !== 'string' || raw.text.length > 4_000 || !raw.text.trim() || controls.test(raw.text) || !withoutCredentials(raw.text)) return;
  const base = { id: raw.id, text: raw.text }, keys = ['id', 'text', 'side', 'kind'];
  if (raw.side === 'subject' || raw.side === 'candidate') {
    const p = pin(raw.pin);
    if (!p || !samePin(p, expected[raw.side])) return;
    const side: Side = raw.side;
    const bound = { ...base, side, pin: p };
    if (raw.kind === 'body' && shape(raw, [...keys, 'pin'])) return { ...bound, kind: 'body' };
    const sourceId = canonicalId(raw.sourceId);
    if (raw.kind === 'comment' && shape(raw, [...keys, 'pin', 'sourceId', 'revision']) && sourceId && sha256(raw.revision)) {
      return { ...bound, kind: 'comment', sourceId, revision: raw.revision };
    }
  } else if (raw.side === 'authority') {
    const anchor = pair(raw.pair), sourceId = canonicalId(raw.sourceId);
    if (!anchor || !samePair(anchor, expected) || !sourceId || !sha256(raw.revision) || !relation(raw.relation) ||
        (raw.stance !== 'corroborates' && raw.stance !== 'contradicts')) return;
    const stance: Authority['stance'] = raw.stance;
    const bound = { ...base, side: 'authority' as const, sourceId, revision: raw.revision, pair: anchor, relation: raw.relation, stance };
    const authorityKeys = [...keys, 'sourceId', 'revision', 'pair', 'relation', 'stance'];
    if (raw.kind === 'independent-finding' && shape(raw, authorityKeys)) return { ...bound, kind: 'independent-finding' };
    const actorId = canonicalId(raw.actorId);
    if (raw.kind === 'maintainer-comment' && shape(raw, [...authorityKeys, 'actorId']) && actorId) return { ...bound, kind: 'maintainer-comment', actorId };
  } else if (raw.side === 'change' && raw.kind === 'pr-change' && expected.candidate.kind === 'pull' && shape(raw, [...keys, 'pin', 'commit'])) {
    const p = pin(raw.pin);
    if (p && samePin(p, expected.candidate) && sha(raw.commit)) return { ...base, side: 'change', kind: 'pr-change', pin: p, commit: raw.commit };
  }
}

function packetFor(input: unknown, current: Pair): HistoryVerdictPacket | undefined {
  if (!shape(input, ['version', 'pair', 'evidence']) || input.version !== 1 || !Array.isArray(input.evidence) || input.evidence.length > 16) return;
  const expected = pair(current), supplied = pair(input.pair);
  if (!expected || !supplied || !samePair(expected, supplied)) return;
  const evidence: HistoryVerdictEvidence[] = [], ids = new Set<string>(), sources = new Set<string>();
  for (const raw of input.evidence) {
    const item = evidenceEntry(raw, expected);
    if (!item || ids.has(item.id)) return;
    const source = item.kind === 'comment' || item.kind === 'maintainer-comment' ? `comment:${item.sourceId}`
      : item.kind === 'independent-finding' ? `finding:${item.sourceId}` : item.side;
    if (sources.has(source)) return;
    ids.add(item.id);
    sources.add(source);
    evidence.push(item);
  }
  evidence.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { version: 1, pair: expected, evidence };
}

/** Worker returns one decision with verbatim spans or abstains. It must assess cause/behavior, not rank or wording. */
export type HistoryVerdictProposal = Readonly<{ decision: 'abstain' } | {
  decision: Relation;
  subject: QuoteSpan;
  candidate: QuoteSpan;
  authority: QuoteSpan;
  change: QuoteSpan | null;
}>;
type QuoteSpan = Readonly<{ excerptId: string; offset: number; quote: string }>;

function cite(value: unknown, packet: HistoryVerdictPacket, side: HistoryVerdictEvidence['side'], saved: boolean): Citation | undefined {
  if (!shape(value, saved ? ['excerptId', 'offset', 'length', 'quoteSha256'] : ['excerptId', 'offset', 'quote'])) return;
  const excerpt = packet.evidence.find(item => item.id === value.excerptId && item.side === side);
  const offset = value.offset, length = saved ? value.length : typeof value.quote === 'string' ? value.quote.length : undefined;
  if (!excerpt || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
      !safeNumber(length) || length < 20 || length > (side === 'change' ? 240 : 320) || offset + length > excerpt.text.length) return;
  // A citation may not split a UTF-16 surrogate pair or use a shared token as its entire support.
  const insidePair = (i: number) => /[\ud800-\udbff]/u.test(excerpt.text.charAt(i - 1)) && /[\udc00-\udfff]/u.test(excerpt.text.charAt(i));
  if (insidePair(offset) || insidePair(offset + length)) return;
  const quote = excerpt.text.slice(offset, offset + length);
  if (quote.trim() !== quote || new Set(quote.toLowerCase().match(/[\p{L}\p{N}]+/gu)).size < 4) return;
  const quoteSha256 = createHash('sha256').update(quote).digest('hex');
  if (saved ? quoteSha256 !== value.quoteSha256 : quote !== value.quote) return;
  return { excerptId: excerpt.id, offset, length, quoteSha256 };
}

function support(value: unknown, packet: HistoryVerdictPacket, saved = false): Support | undefined {
  const key = saved ? 'relation' : 'decision';
  if (!shape(value, [key, 'subject', 'candidate', 'authority', 'change'])) return;
  const selected = value[key];
  if (!relation(selected)) return;
  const subject = cite(value.subject, packet, 'subject', saved), candidate = cite(value.candidate, packet, 'candidate', saved);
  const authority = cite(value.authority, packet, 'authority', saved), change = cite(value.change, packet, 'change', saved);
  if (!subject || !candidate || !authority || (value.change !== null && !change)) return;
  const anchor = packet.evidence.find(item => item.id === authority.excerptId);
  if (anchor?.side !== 'authority' || anchor.relation !== selected || anchor.stance !== 'corroborates') return;
  return { relation: selected, subject, candidate, authority, change: change ?? null };
}

const contradicts = (packet: HistoryVerdictPacket, claim: Support) => packet.evidence.some(item =>
  item.side === 'authority' && item.relation === claim.relation && item.stance === 'contradicts');
const seal = (body: Completed, key: Uint8Array) => createHmac('sha256', key).update(JSON.stringify(body)).digest('hex');
function prepare(input: unknown, current: Pair, services: HistoryVerdictServices) {
  const packet = packetFor(input, current);
  if (!packet) return abstain('invalid-packet');
  if (!identifier(services?.capability) || !(services.checkpointKey instanceof Uint8Array) ||
      services.checkpointKey.length < 32 || services.checkpointKey.length > 64 || typeof services.worker?.ask !== 'function') return abstain('worker-unavailable');
  const binding: Binding = { version: 1, capability: services.capability, packetSha256: digest(packet) };
  return { packet, binding, worker: services.worker, key: Buffer.from(services.checkpointKey) };
}

type Prepared = Exclude<ReturnType<typeof prepare>, Abstention>;
async function ask(prepared: Prepared, proposal?: Support) {
  const { packet, binding, worker } = prepared;
  const requestId = randomUUID(), capability = binding.capability;
  const request: Request = proposal
    ? { role: 'investigator', requestId, capability, packet, proposal }
    : { role: 'detective', requestId, capability, packet };
  try {
    // Never let a port mutate the host's validated evidence or the sealed proposal.
    const result = await worker.ask(structuredClone(request));
    if (!result || result.status === 'unavailable') return abstain('worker-unavailable');
    if (result.status !== 'completed' || result.fresh !== true || result.requestId !== requestId ||
        result.capability !== capability || !sha256(result.contextSha256)) return abstain('unknown-context');
    return { status: 'completed' as const, contextSha256: result.contextSha256, output: result.output };
  } catch { return abstain('worker-unavailable'); }
}

/** Call with freshly authenticated evidence and the trusted current pair. Completed results contain no report text. */
export async function runHistoryDetective(input: unknown, current: Pair, services: HistoryVerdictServices): Promise<HistoryDetectiveResult> {
  const prepared = prepare(input, current, services);
  if ('status' in prepared) return prepared;
  const { packet, binding, key } = prepared;
  if (!(['subject', 'candidate', 'authority'] as const).every(side => packet.evidence.some(item => item.side === side &&
      (item.side !== 'authority' || item.stance === 'corroborates')))) return abstain('unsupported-evidence');
  const result = await ask(prepared);
  if (result.status !== 'completed') return result;
  const proposal = support(result.output, packet);
  if (!proposal) return abstain('unsupported-evidence');
  if (contradicts(packet, proposal)) return abstain('conflicting-evidence');
  const body: Completed = { status: 'completed', binding, contextSha256: result.contextSha256, proposal };
  return { ...body, seal: seal(body, key) };
}

function restore(raw: unknown, { packet, binding, key }: Prepared): Completed | undefined {
  if (!shape(raw, ['status', 'binding', 'contextSha256', 'proposal', 'seal']) || raw.status !== 'completed' ||
      !shape(raw.binding, ['version', 'capability', 'packetSha256']) || raw.binding.version !== binding.version ||
      raw.binding.capability !== binding.capability || raw.binding.packetSha256 !== binding.packetSha256 ||
      !sha256(raw.contextSha256) || !sha256(raw.seal)) return;
  const proposal = support(raw.proposal, packet, true);
  if (!proposal || contradicts(packet, proposal)) return;
  const body: Completed = { status: 'completed', binding, contextSha256: raw.contextSha256, proposal };
  if (timingSafeEqual(Buffer.from(raw.seal, 'hex'), Buffer.from(seal(body, key), 'hex'))) return body;
}

/** Resume only the Investigator step. The caller owns durable step admission and a post-call revision recheck. */
export async function runHistoryInvestigator(input: unknown, current: Pair, checkpoint: unknown,
  services: HistoryVerdictServices): Promise<HistoryVerdict> {
  const prepared = prepare(input, current, services);
  if ('status' in prepared) return prepared;
  const detective = restore(checkpoint, prepared);
  if (!detective) return abstain('invalid-checkpoint');
  const { packet, binding } = prepared;
  const result = await ask(prepared, detective.proposal);
  if (result.status !== 'completed') return result;
  if (result.contextSha256 === detective.contextSha256) return abstain('reused-context');
  if (shape(result.output, ['decision']) && result.output.decision === 'abstain') return abstain('disagreement');
  const review = support(result.output, packet);
  if (!review) return abstain('unsupported-evidence');
  if (contradicts(packet, review)) return abstain('conflicting-evidence');
  if (review.relation !== detective.proposal.relation || digest(review.authority) !== digest(detective.proposal.authority)) return abstain('disagreement');
  const { change } = review;
  const item = packet.evidence.find(entry => entry.id === change?.excerptId);
  const prChange = change && item?.side === 'change' && digest(change) === digest(detective.proposal.change)
    ? { commit: item.commit, evidence: change } : undefined;
  const sides = ({ subject, candidate, authority }: Support) => ({ subject, candidate, authority });
  return { status: 'supported', relation: review.relation, pair: packet.pair, packetSha256: binding.packetSha256,
    evidence: { detective: sides(detective.proposal), investigator: sides(review) }, ...(prChange ? { prChange } : {}) };
}