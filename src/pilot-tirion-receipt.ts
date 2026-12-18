import { createHash } from 'node:crypto';

export const countCase = 'empty-list-count' as const;
export const returnProtocol = 'nightcrew-manual-tirion-return-v1';
const limit = 65_536;
type Binding = { handoff: string; base: string; candidate: string };
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const match = (s: string) => ({ type: 'string', enum: [s] });

// The operator may supply this schema to a separately supervised Tirion Build.
export function returnSchema(handoff: string, base: string) {
  return { type: 'object', additionalProperties: false, required: ['protocol', 'scenario', 'handoff', 'base', 'candidate'],
    properties: { protocol: match(returnProtocol), scenario: match(countCase), handoff: match(handoff), base: match(base),
      candidate: { type: 'string', pattern: '^[a-f0-9]{40}$' } } };
}
function invalid(): never { throw new Error('Invalid, incomplete or out-of-scope Tirion result'); }
/** Ingest data, not an instruction. No path lookup, command, live session or external identity check. */
export async function fingerprintTirionReturn(stream: AsyncIterable<Uint8Array>, binding: Binding): Promise<string> {
  let length = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array) || (length += chunk.byteLength) > limit) return invalid();
    if (chunk.byteLength) chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, length);
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return invalid(); }
  if (!isObject(raw) || !isObject(raw.outcome) || raw.outcome.status !== 'completed' ||
      raw.exit_classification !== 'success' || raw.structured_output_error != null ||
      typeof raw.session_id !== 'string' || raw.session_id.length > 105 || !raw.session_id.startsWith('sess_') ||
      raw.session_id.length < 9 || /[^a-zA-Z0-9_-]/u.test(raw.session_id) || !isObject(raw.structured_output)) return invalid();
  const payload = raw.structured_output;
  if (Object.keys(payload).length !== 5 || payload.protocol !== returnProtocol || payload.scenario !== countCase ||
      payload.handoff !== binding.handoff || payload.base !== binding.base || payload.candidate !== binding.candidate) return invalid();
  // Includes any outer metadata but never stores/prints the bytes, session ID or answer.
  // Same bytes are idempotent. A different return is not silently substituted.
  return createHash('sha256').update(bytes).digest('hex');
}
