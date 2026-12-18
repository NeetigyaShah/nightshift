/**
 * Read-only inventory of an operator's redacted Issue #3 review packet. References such as
 * "ref:12" are local labels, not paths or URLs. Neither the references nor the claimed
 * approvals are verified. No result grants permission to execute, repair, scan or publish.
 */
type Identity = Readonly<{ repoRef: string; caseRef: string; base: string; candidate: string }>;
const sections = ['target', 'scenario', 'expected', 'observed', 'environment', 'scanner'] as const;
type Section = (typeof sections)[number];
type Fields = Record<string, unknown>;
type Shape = Readonly<{ refs: readonly string[]; tags?: Readonly<Record<string, string>> }>;

const claims: Record<Section, Shape> = {
  target: { refs: ['ownerRef', 'scopeRef', 'approvalRef'], tags: { authority: 'current', scope: 'non-employer' } },
  scenario: { refs: ['approvalRef', 'descriptionRef'], tags: { kind: 'ordinary-non-ui-functional' } },
  expected: { refs: ['evidenceRef', 'sourceRef'] },
  observed: { refs: ['evidenceRef', 'sourceRef'] },
  environment: {
    refs: ['environmentRef', 'approvalRef', 'isolationEvidenceRef', 'modelTransportEvidenceRef'],
    tags: { platform: 'linux' },
  },
  scanner: { refs: ['projectRef', 'bindingRef', 'vortexProjectBindingRef'] },
};

type Gap = Readonly<{
  section: Section | 'packet' | 'identity';
  reason: 'invalid-packet' | 'missing-record' | 'invalid-record' | 'invalid-identity'
    | 'identity-mismatch' | 'evidence-not-independent';
}>;
export type Issue3EvidencePreflight =
  | Readonly<{ status: 'incomplete'; gaps: readonly Gap[] }>
  | Readonly<{ status: 'ready-for-human-review'; gaps: readonly [] }>;

const fields = (v: unknown): v is Fields => v !== null && typeof v === 'object' && !Array.isArray(v);
function exact(v: Fields, keys: readonly string[]) {
  return Object.keys(v).length === keys.length && keys.every(key => Object.hasOwn(v, key));
}
// Numeric aliases keep raw logs, URLs, private paths and command text out of reference slots.
function ref(v: unknown): boolean {
  return typeof v === 'string' && v.length >= 5 && v.length <= 13 && v.startsWith('ref:')
    && v[4] !== '0' && !/[^0-9]/u.test(v.slice(4));
}
function revision(v: unknown): boolean {
  return typeof v === 'string' && v.length === 40 && !/[^a-f0-9]/u.test(v) && v !== '0'.repeat(40);
}
function identity(v: unknown): v is Identity {
  return fields(v) && exact(v, ['repoRef', 'caseRef', 'base', 'candidate'])
    && ref(v.repoRef) && ref(v.caseRef) && revision(v.base) && revision(v.candidate) && v.base !== v.candidate;
}
function same(a: Identity, b: Identity) {
  return a.repoRef === b.repoRef && a.caseRef === b.caseRef && a.base === b.base && a.candidate === b.candidate;
}
function check(section: Section, packet: Fields, intended: Identity | undefined): Gap | undefined {
  if (!Object.hasOwn(packet, section)) return { section, reason: 'missing-record' };
  const claim = packet[section];
  const { refs, tags = {} } = claims[section];
  if (!fields(claim) || !exact(claim, ['identity', ...refs, ...Object.keys(tags)])
      || !refs.every(key => ref(claim[key])) || !Object.entries(tags).every(([key, value]) => claim[key] === value)) {
    return { section, reason: 'invalid-record' };
  }
  if (!identity(claim.identity)) return { section, reason: 'invalid-identity' };
  if (intended && !same(claim.identity, intended)) return { section, reason: 'identity-mismatch' };
  return undefined;
}
const invalidPacket = (): Issue3EvidencePreflight => ({
  status: 'incomplete', gaps: [{ section: 'packet', reason: 'invalid-packet' }],
});

/**
 * Input is bounded JSON data, never a live object or a path. The packet has one intended
 * identity plus six named records; each record repeats the identity and supplies the
 * references and literal tags listed in claims above. Expected and observed evidence must
 * cite different artifacts and sources. Distinct labels do not prove actual independence.
 * Output contains only fixed diagnostic codes; input data is never echoed.
 */
export function classifyIssue3Evidence(json: string): Issue3EvidencePreflight {
  if (typeof json !== 'string' || json.length > 16_384) return invalidPacket();
  let packet: unknown;
  try { packet = JSON.parse(json); } catch { return invalidPacket(); }
  if (!fields(packet)) return invalidPacket();
  const allowed: readonly string[] = ['identity', ...sections];
  if (Object.keys(packet).some(key => !allowed.includes(key))) return invalidPacket();

  const intended = Object.hasOwn(packet, 'identity') && identity(packet.identity) ? packet.identity : undefined;
  const gaps: Gap[] = [];
  if (!intended) gaps.push({ section: 'identity', reason: 'invalid-identity' });
  for (const section of sections) {
    const gap = check(section, packet, intended);
    if (gap) gaps.push(gap);
  }

  const { expected, observed } = packet;
  if (!gaps.some(gap => gap.section === 'expected' || gap.section === 'observed') && fields(expected) && fields(observed)) {
    const expectedRefs = [expected.evidenceRef, expected.sourceRef];
    if (expectedRefs.includes(observed.evidenceRef) || expectedRefs.includes(observed.sourceRef)) {
      gaps.push({ section: 'observed', reason: 'evidence-not-independent' });
    }
  }
  return gaps.length ? { status: 'incomplete', gaps } : { status: 'ready-for-human-review', gaps: [] };
}

const sectionLabel: Record<Gap['section'], string> = {
  packet: 'Review packet', identity: 'Case and revisions', target: 'Target authorization',
  scenario: 'Functional scenario', expected: 'Expected behavior', observed: 'Observed behavior',
  environment: 'Isolated Linux environment', scanner: 'Scanner and project binding',
};
const reasonLabel: Record<Gap['reason'], string> = {
  'invalid-packet': 'Provide a bounded JSON review packet with only the supported fields.',
  'missing-record': 'Supply the missing evidence record.',
  'invalid-record': 'Use the required evidence fields and redacted reference format.',
  'invalid-identity': 'Supply one case and distinct pinned base and candidate revisions.',
  'identity-mismatch': 'This evidence must refer to the same target, case and revisions as the packet.',
  'evidence-not-independent': 'Use different evidence and source references for the two observations.',
};

/** A fixed-text handoff for a human reviewer. Never prints input values or performs actions. */
export function renderIssue3EvidenceReview(json: string): readonly string[] {
  const evidence = classifyIssue3Evidence(json);
  if (evidence.status === 'ready-for-human-review') {
    return ['Issue 3: ready for human review. Evidence claims are unverified; no action is authorized.'];
  }
  return [
    'Issue 3: blocked before execution. No repair or publication was attempted by this check.',
    ...evidence.gaps.map(gap => `${sectionLabel[gap.section]}: ${reasonLabel[gap.reason]}`),
  ];
}
