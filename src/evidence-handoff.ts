import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, defineWorkflow, inputStep, outputStep, type JsonValue, tool, toolStep, workflowEdge } from '@future-agi/omega-core';
import { assessSonarIssueLink } from './sonar-admission-evidence.ts';
import { advanceSonarInventory, beginSonarInventory, selectSonarFinding } from './sonar-intake-evidence.ts';
import { decideSonarRemediation } from './sonar-remediation-evidence.ts';

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
const hash = (v: unknown, length: number): v is string => typeof v === 'string' && v.length === length &&
  !/[^a-f0-9]/u.test(v) && v !== '0'.repeat(length);
const sha = (v: unknown): v is string => hash(v, 40);
const key = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 160 && !/[^A-Za-z0-9_.:-]/u.test(v);
const sequence = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const repository = (v: unknown): v is string => typeof v === 'string' && v.length <= 160 && v.split('/').length === 2 &&
  v.split('/').every(part => key(part) && part !== '.' && part !== '..');
const ref = (v: unknown): boolean => typeof v === 'string' && /^sha256:[a-f0-9]{64}$/u.test(v) && v.length === 71 && v.slice(7) !== '0'.repeat(64);

// Distinct graph identity: never resume an existing triage or pilot checkpoint against it.
const phases = ['triage', 'history', 'sonar-intake', 'repair-receipt', 'sonar-compare'] as const;
const node = (name: string) => toolStep(name, name, { arguments: {} });
const workflow = defineWorkflow({
  id: 'nightcrew-offline-evidence-handoff-v1', name: 'NightCrew offline evidence handoff',
  steps: [inputStep(), ...phases.map(node), node('report'), outputStep('final', { inputFrom: 'nodes.report.content' })],
  edges: [workflowEdge('input', 'triage'), ...phases.slice(0, -1).flatMap((name, index) => [
    workflowEdge(name, phases[index + 1]!, { condition: { path: 'output.content.proceed', equals: true } }),
    workflowEdge(name, 'report', { kind: 'fallback' }),
  ]), workflowEdge('sonar-compare', 'report'), workflowEdge('report', 'final')],
}).workflow;

/** Review a bounded operator-supplied export. Structural agreement is not live proof or permission. */
export async function reviewEvidenceHandoff(value: unknown) {
  const input = fields(value), pinned = fields(input.pinned), issue = fields(pinned.issue), finding = fields(pinned.finding);
  const scan = fields(input.sonar), scope = fields(scan.scope), evidence = fields(scan.evidence), before = fields(evidence.before);
  const triage = fields(input.triage), history = fields(input.history), repair = fields(input.repair), approval = fields(input.approval);
  const trace: { stage: string; result: string }[] = [];
  const mark = (stage: string, proceed: boolean, result: string) => {
    trace.push({ stage, result });
    return { proceed };
  };
  const bound = (row: Fields) => row.repository === pinned.repository && row.canonicalCase === pinned.canonicalCase &&
    row.generation === pinned.generation && row.issueId === issue.id && row.issueVersion === issue.version &&
    row.issueOrder === issue.order && row.base === pinned.base;
  const successTrace = ['matching-bug-receipt', 'matching-history-receipt', 'matching-finding-receipt',
    'matching-inspection-receipt', 'finding-disappeared'];
  let report: JsonValue | undefined;
  const handlers = {
    triage: () => {
      const pass = input.version === 'nightcrew-evidence-handoff-v1' && bound(triage) && triage.classification === 'bug' &&
        issue.open === true && sha(pinned.base) && ref(triage.evidenceRef) && repository(pinned.repository) &&
        key(pinned.canonicalCase) && sequence(pinned.generation) && key(issue.id) && hash(issue.version, 64) && sequence(issue.order);
      return mark('triage', pass, pass ? 'matching-bug-receipt' : 'missing-or-stale-triage');
    },
    history: () => {
      const pass = bound(history) && history.disposition === 'confirmed-canonical' && ref(history.evidenceRef) &&
        history.evidenceRef !== triage.evidenceRef;
      return mark('history', pass, pass ? 'matching-history-receipt' : 'missing-or-stale-history');
    },
    'repair-receipt': () => {
      const pass = bound(approval) && approval.scope === 'ordinary-functional' && ref(approval.evidenceRef) &&
        bound(repair) && repair.outcome === 'local-inspection-recorded' && sha(repair.candidate) &&
        repair.candidate !== pinned.base && approval.candidate === repair.candidate && repair.approvalRef === approval.evidenceRef && ref(repair.inspectionRef) &&
        new Set([triage.evidenceRef, history.evidenceRef, approval.evidenceRef, repair.inspectionRef]).size === 4 &&
        fields(scope.candidate).sha === repair.candidate && fields(scope.baseline).sha === pinned.base && scope.repository === pinned.repository;
      return mark('repair-receipt', pass, pass ? 'matching-inspection-receipt' : 'missing-or-stale-repair');
    },
    'sonar-intake': () => {
      const anchor = { repository: before.repository, instance: before.instance, project: before.project,
        branch: before.branch, sha: before.sha, analysisId: before.id };
      let intake = beginSonarInventory(anchor);
      if (anchor.repository !== pinned.repository || anchor.sha !== pinned.base || anchor.analysisId !== finding.analysis ||
          !Array.isArray(scan.events) || scan.events.length > 101)
        return mark('sonar-intake', false, 'inventory-binding-mismatch');
      for (const raw of scan.events) {
        const event = fields(raw);
        if (event.kind === 'page') intake = advanceSonarInventory(intake, { kind: 'page', before: event.before, after: event.after, page: event.page }, 0);
        else if (event.kind === 'confirm') intake = advanceSonarInventory(intake, { kind: 'confirm', current: event.current }, 0);
        else return mark('sonar-intake', false, 'invalid-inventory-event');
      }
      const policy = fields(scan.eligibility);
      // The selector validates the shapes at runtime; avoid treating packet data as authority.
      const selected = selectSonarFinding(intake, scan.currentAnchor, policy as Parameters<typeof selectSonarFinding>[2]);
      if (selected.status !== 'ready' || !selected.selected || selected.selected.key !== finding.id ||
          selected.selected.version !== finding.version || selected.selected.rule !== scope.rule || scope.findingKey !== finding.id)
        return mark('sonar-intake', false, 'finding-not-matched');
      const current = fields(fields(evidence.current).finding);
      const comparison = fields(scan.causeReview);
      if (!isDeepStrictEqual(current, selected.selected) ||
          comparison.findingSourceRef !== selected.selected.ref || comparison.issueSourceRef !== triage.evidenceRef)
        return mark('sonar-intake', false, 'evidence-reference-mismatch');
      const linkage = assessSonarIssueLink(input.pinned, input.observed, comparison, 'unknown');
      // This tool has no owning journal. Assess exact snapshots and receipt shape
      // for the report, without representing a live ownership claim.
      if (linkage.status !== 'retry' || linkage.reason !== 'evidence-unavailable')
        return mark('sonar-intake', false, 'observation-not-matched');
      const hypothetical = assessSonarIssueLink(input.pinned, input.observed, comparison, 'same-case');
      const pass = hypothetical.status === 'link-eligible';
      return mark('sonar-intake', pass, pass ? 'matching-finding-receipt' : 'cause-not-matched');
    },
    'sonar-compare': () => {
      const d = decideSonarRemediation(scope, evidence);
      return mark('sonar-compare', d.outcome === 'verified', d.reason);
    },
    report: () => report = {
      version: 'nightcrew-evidence-review-v1', source: 'operator-supplied-unverified', authority: 'none',
      outcome: trace.length === phases.length && trace.every(({ stage, result }, i) =>
        stage === phases[i] && result === successTrace[i]) ? 'records-consistent' : 'held',
      stages: [...trace],
    },
  };
  const tools = new ToolRegistry();
  for (const [name, handler] of Object.entries(handlers)) tools.register(tool({
    name, description: 'Check a local evidence record without side effects', inputSchema: {}, execute: (): JsonValue => handler(),
  }));
  const result = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), journal: false }).run(workflow, { input: {} });
  if (result.status !== 'succeeded' || !report || !isDeepStrictEqual(result.output, report))
    throw new Error('Offline evidence workflow did not return its report');
  return result.output;
}

export async function readEvidenceHandoff(input: AsyncIterable<Buffer | string>) {
  const buffers: Buffer[] = [];
  let length = 0;
  for await (const part of input) {
    const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
    length += bytes.length;
    if (length > 40_000_000) throw new Error('Offline evidence packet exceeds the size limit');
    buffers.push(bytes);
  }
  let packet: unknown;
  try { packet = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers))); }
  catch { throw new Error('Expected one UTF-8 JSON evidence packet'); }
  return reviewEvidenceHandoff(packet);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 2 || process.stdin.isTTY)
      throw new Error('Usage: node src/evidence-handoff.ts < operator-evidence.json');
    console.log(JSON.stringify(await readEvidenceHandoff(process.stdin)));
  } catch (error) {
    // Keep packet data and untrusted parser errors out of diagnostics.
    const known = ['Usage: node src/evidence-handoff.ts < operator-evidence.json', 'Expected one UTF-8 JSON evidence packet',
      'Offline evidence packet exceeds the size limit', 'Offline evidence workflow did not return its report'];
    console.error(error instanceof Error && known.includes(error.message) ? error.message : 'Offline evidence workflow failed');
    process.exitCode = 1;
  }
}
