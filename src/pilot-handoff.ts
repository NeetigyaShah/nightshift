import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, defineWorkflow, inputStep, outputStep, waitStep, workflowGraphFingerprint,
  type AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { pilotCaseId, Store } from './store.ts';
import { countCase, fingerprintTirionReturn, returnProtocol, returnSchema } from './pilot-tirion-receipt.ts';
import { step } from './workflow-log.ts';
import type { Config, Pilot } from './types.ts';

// A human selects this one ordinary behavior. No prompt, paths, executable or tool
// calls are accepted. A future case type must have its own reviewed scope.
const workflowId = returnProtocol;
const returned = 'tirionReceipt';
const graph = defineWorkflow({ id: workflowId, name: 'Human-supervised Tirion return',
  steps: [inputStep(), waitStep(returned, { reason: 'Waiting for a human to record a Tirion Build artifact' }),
    outputStep('reviewHandoff', { inputFrom: 'nodes.tirionReceipt.value' })] }).workflow;
const operatorBrief = {
  scenario: countCase, input: 'Count the items in an empty list using the CLI.',
  expected: 'The displayed count is 0.', scope: 'Only the empty-list count and its focused regression test.',
  next: 'A human uses Tirion Build separately. Return its result-json export and the exact candidate commit.',
};
type Request = { kind: 'approve'; scenario: string; base: string; baseline: string }
  | { kind: 'record'; handoff: string; base: string; candidate: string; result: AsyncIterable<Uint8Array> }
  | { kind: 'withdraw'; handoff: string };
type Status = 'awaiting-tirion' | 'awaiting-independent-review' | 'withdrawn';
type Row = { handoff: string; base: string; baseline: string; status: Status;
  checkpoint: string | null; candidate: string | null; artifact: string | null };
function hash(v: unknown, size: number): v is string {
  return typeof v === 'string' && v.length === size && !/[^a-f0-9]/u.test(v) && v !== '0'.repeat(size);
}
function identity(p: Pilot, base: string, baseline: string) {
  return createHash('sha256').update(JSON.stringify([workflowId, p.repo.toLowerCase(), p.issue, countCase, base, baseline])).digest('hex');
}
class InvalidManualHandoff extends Error {}
function damaged(): never { throw new InvalidManualHandoff('Saved pilot handoff does not match its checkpoint'); }
function validateRequest(r: Request) {
  if (r.kind === 'approve' && r.scenario === countCase && hash(r.base, 40) && hash(r.baseline, 64)) return;
  if (r.kind === 'withdraw' && hash(r.handoff, 64)) return;
  if (r.kind === 'record' && hash(r.handoff, 64) && hash(r.base, 40) &&
      hash(r.candidate, 40) && r.candidate !== r.base) return;
  throw new Error('Unrecognized case or invalid handoff, base, candidate or artifact fingerprint');
}
function checkpoint(row: Row): AgentWorkflowCheckpoint {
  if (typeof row.checkpoint !== 'string') return damaged();
  let cp;
  try { cp = JSON.parse(row.checkpoint); } catch { return damaged(); }
  const waiting = row.status === 'awaiting-tirion';
  if (!cp || cp.state?.input?.handoff !== row.handoff || typeof cp.graphFingerprint !== 'string' ||
      cp.graphFingerprint !== workflowGraphFingerprint(graph) ||
      cp.phase !== (waiting ? 'waiting' : 'finished')) return damaged();
  if (waiting && (cp.nextNodeIds?.length !== 1 || cp.nextNodeIds[0] !== returned)) return damaged();
  const output = cp.state.nodes?.reviewHandoff;
  if (!waiting && (output?.candidate !== row.candidate || output?.artifact !== row.artifact ||
      output?.receipt !== 'matching-result-json-imported')) return damaged();
  return cp as AgentWorkflowCheckpoint;
}
function read(db: DatabaseSync, p: Pilot): Row | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='manual_tirion_handoff_v1'").get()) return;
  const row = db.prepare(`SELECT handoff, base, baseline, status, candidate, artifact,
    CASE WHEN length(CAST(checkpoint AS BLOB)) <= 32768 THEN checkpoint END AS checkpoint
    FROM manual_tirion_handoff_v1 WHERE case_id=?`).get(pilotCaseId(p.repo, p.issue)) as Row | undefined;
  if (!row) return;
  if (!hash(row.base, 40) || !hash(row.baseline, 64) || row.handoff !== identity(p, row.base, row.baseline) ||
      !['awaiting-tirion', 'awaiting-independent-review', 'withdrawn'].includes(row.status)) return damaged();
  if (row.status === 'awaiting-independent-review') {
    if (!hash(row.candidate, 40) || row.base === row.candidate || !hash(row.artifact, 64) || row.baseline === row.artifact) return damaged();
  } else if (row.candidate !== null || row.artifact !== null) return damaged();
  if (row.status === 'withdrawn') { if (row.checkpoint !== null) return damaged(); }
  else checkpoint(row);
  return row;
}
function describe(row: Row, p: Pilot) {
  return { status: row.status, handoff: row.handoff, repo: p.repo, issue: p.issue, scenario: countCase, base: row.base,
    baselineArtifactSha256: row.baseline, source: 'operator-recorded', independentVerification: 'not-performed',
    ...(row.status === 'awaiting-tirion' ? { tirionBrief: { ...operatorBrief, repo: p.repo, issue: p.issue, base: row.base,
      structuredOutputSchema: returnSchema(row.handoff, row.base) } } : {}),
    ...(row.status === 'awaiting-independent-review' ? { candidate: row.candidate, tirionArtifactSha256: row.artifact,
      receipt: 'matching-result-json-imported' } : {}) };
}
/** Project only offline handoff metadata, never a pilot repair/verification/publication receipt. */
export function inspectManualHandoff(db: DatabaseSync, p: Pilot) {
  try {
    const row = read(db, p);
    return row ? describe(row, p) : undefined;
  } catch (error) {
    if (error instanceof InvalidManualHandoff) return { status: 'inconsistent-receipts', independentVerification: 'not-performed' };
    throw error;
  }
}
function newRunner() {
  // Explicitly empty: this graph needs only Omega's built-in input, wait and output.
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: new ToolRegistry() }) });
}
async function approve(db: DatabaseSync, p: Pilot, r: Extract<Request, { kind: 'approve' }>) {
  const handoff = identity(p, r.base, r.baseline);
  if (!read(db, p)) {
    step('handoff-approval', 'started', p.issue);
    const run = await newRunner().run(graph, { input: { handoff } });
    const cp = run.checkpoints.at(-1);
    if (run.status !== 'waiting' || cp?.phase !== 'waiting') throw new Error('Omega did not park this handoff');
    // Pure, short graph: a crash before INSERT has no effect. Commit input and
    // parked checkpoint together; concurrent approvers cannot replace one another.
    db.prepare(`INSERT OR IGNORE INTO manual_tirion_handoff_v1(case_id,handoff,base,baseline,status,checkpoint)
      VALUES(?,?,?,?,'awaiting-tirion',?)`).run(pilotCaseId(p.repo, p.issue), handoff, r.base, r.baseline, JSON.stringify(cp));
    step('handoff-approval', 'waiting', p.issue);
  } else step('handoff-approval', 'skipped', p.issue);
  const row = read(db, p);
  if (!row || row.handoff !== handoff) throw new Error('A different approval already owns this pilot case');
  if (row.status === 'withdrawn') throw new Error('This handoff was withdrawn');
  return describe(row, p);
}
async function record(db: DatabaseSync, p: Pilot, row: Row, r: Extract<Request, { kind: 'record' }>) {
  if (row.base !== r.base) throw new Error('Tirion return does not match this baseline');
  const artifact = await fingerprintTirionReturn(r.result, r);
  if (row.baseline === artifact) throw new Error('Tirion return does not match this baseline');
  if (row.status === 'awaiting-tirion') {
    step('handoff-return', 'started', p.issue);
    const result = { candidate: r.candidate, artifact, receipt: 'matching-result-json-imported' };
    const run = await newRunner().resume(graph, { input: { handoff: row.handoff }, metadata: { workflowResumes: { [returned]: result } } },
      { checkpoint: checkpoint(row) });
    const cp = run.checkpoints.at(-1);
    if (run.status !== 'succeeded' || cp?.phase !== 'finished') throw new Error('Omega did not complete the receipt handoff');
    // The graph has no external effects. A crash before UPDATE safely replays
    // from the parked checkpoint; after UPDATE the exact same return is a no-op.
    db.prepare(`UPDATE manual_tirion_handoff_v1 SET status='awaiting-independent-review',candidate=?,artifact=?,checkpoint=?
      WHERE case_id=? AND handoff=? AND status='awaiting-tirion'`).run(r.candidate, artifact, JSON.stringify(cp),
        pilotCaseId(p.repo, p.issue), row.handoff);
    step('handoff-return', 'completed', p.issue);
  } else step('handoff-return', 'skipped', p.issue);
  const saved = read(db, p);
  if (saved?.status === 'withdrawn') throw new Error('This handoff was withdrawn');
  if (saved?.status !== 'awaiting-independent-review' || saved.candidate !== r.candidate || saved.artifact !== artifact)
    throw new Error('A different Tirion return already owns this handoff');
  return describe(saved, p);
}
export async function applyManualHandoff(config: Config, request: Request) {
  const pilot = config.pilot;
  if (!pilot || config.triage || config.publish !== false) throw new Error('Handoff requires an operator-selected, non-publishing pilot');
  validateRequest(request);
  const store = new Store(config.stateDir), db = store.db;
  const label = request.kind === 'approve' ? 'handoff-approval' : request.kind === 'record' ? 'handoff-return' : 'handoff-withdrawal';
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS manual_tirion_handoff_v1(
      case_id TEXT PRIMARY KEY, handoff TEXT NOT NULL, base TEXT NOT NULL, baseline TEXT NOT NULL, status TEXT NOT NULL,
      checkpoint TEXT, candidate TEXT, artifact TEXT)`);
    if (request.kind === 'approve') return await approve(db, pilot, request);
    const row = read(db, pilot);
    if (!row || row.handoff !== request.handoff) throw new Error('No matching human approval for this pilot case');
    if (request.kind === 'withdraw') {
      const changed = db.prepare(`UPDATE manual_tirion_handoff_v1 SET status='withdrawn',checkpoint=NULL,candidate=NULL,artifact=NULL
        WHERE case_id=? AND handoff=? AND status!='withdrawn'`).run(pilotCaseId(pilot.repo, pilot.issue), row.handoff).changes;
      step('handoff-withdrawal', changed ? 'completed' : 'skipped', pilot.issue);
      return describe(read(db, pilot)!, pilot);
    }
    if (row.status === 'withdrawn') throw new Error('This handoff was withdrawn');
    return await record(db, pilot, row, request);
  } catch (error) { step(label, 'failed', pilot.issue); throw error; }
  finally { store.close(); }
}
