import { defineWorkflow, inputStep, outputStep, toolStep, workflowEdge } from '@future-agi/omega-core';
import type { Assessment, Verification } from './types.ts';

export const repairRounds = [1, 2, 3] as const;
export const pilotVersion = 'nightcrew-issue-pilot-v2';
const sha = /^[a-f0-9]{40}(?![\s\S])/;
const fingerprint = /^[a-f0-9]{64}(?![\s\S])/;

export function pilotEvidenceRef(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}(?![\s\S])/.test(value);
}

export function pilotDisposition(value: Assessment) {
  const { disposition, canonicalIssue, fixRef } = value;
  if (canonicalIssue !== undefined && (disposition !== 'duplicate' || !Number.isSafeInteger(canonicalIssue) || canonicalIssue <= 0)) {
    throw new Error('Invalid pilot canonical issue');
  }
  if (fixRef !== undefined && (disposition !== 'already-fixed' || typeof fixRef !== 'string' || !sha.test(fixRef))) {
    throw new Error('Invalid pilot fix reference');
  }
  return { disposition, canonicalIssue, fixRef };
}

export type PilotScenario = { base: string; binding: string; id: string; expected: string };
export type ScenarioObservation = {
  sha: string; binding: string; id: string; expected: string; observed: string;
  evidenceRef: string; outcome: 'passed' | 'assertion-failed';
};
export type PilotAssessment = Assessment & { baseline?: ScenarioObservation; infrastructure?: true };
export type PilotVerification = Verification & { regression?: ScenarioObservation };

export function scenarioValue(value: unknown): value is string {
  // Bounded synthetic scalars only; no arbitrary stdout, paths, URLs or payloads.
  return typeof value === 'string' && /^(?:true|false|0|-?[1-9][0-9]{0,5})(?![\s\S])/.test(value);
}

export function pilotScenario(value: unknown): PilotScenario {
  const { base, binding, id, expected } = (value ?? {}) as Partial<PilotScenario>;
  if (typeof base !== 'string' || !sha.test(base) || typeof binding !== 'string' || !fingerprint.test(binding) ||
      typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}(?![\s\S])/.test(id) || !scenarioValue(expected)) {
    throw new Error('Missing or unsupported operator scenario binding');
  }
  return { base, binding, id, expected };
}

export function observation(value: unknown, scenario: PilotScenario, revision: string): ScenarioObservation {
  const v = (value ?? {}) as Partial<ScenarioObservation>;
  if (!sha.test(revision) || v.sha !== revision || v.binding !== scenario.binding || v.id !== scenario.id ||
      v.expected !== scenario.expected || !scenarioValue(v.observed) ||
      (v.outcome !== 'passed' && v.outcome !== 'assertion-failed') ||
      (v.outcome === 'passed') !== (v.expected === v.observed) ||
      !pilotEvidenceRef(v.evidenceRef)) {
    throw new Error('Missing or mismatched pilot scenario evidence');
  }
  return { sha: revision, binding: scenario.binding, id: scenario.id, expected: scenario.expected,
    observed: v.observed, outcome: v.outcome, evidenceRef: v.evidenceRef };
}

export function admittedBaseline(value: PilotAssessment, scenario: PilotScenario): ScenarioObservation {
  const base = observation(value.baseline, scenario, scenario.base);
  const a = value.acceptance;
  if (value.disposition !== 'repair' || value.infrastructure || !value.rootCause?.trim() || base.outcome !== 'assertion-failed' ||
      a?.base !== base.sha || a.scenario !== base.id || a.expected !== base.expected || a.observed !== base.observed) {
    throw new Error('Pilot baseline assertion failure is not proven');
  }
  return base;
}

export function redactUrlCredentials(value: string): string {
  const chunks: string[] = [];
  let authority = -1, at = -1, copied = 0;
  const finishAuthority = () => {
    if (at >= 0) {
      chunks.push(value.slice(copied, authority), '[redacted]@');
      copied = at + 1;
    }
    authority = at = -1;
  };
  // Scan once and use the last @ in each authority, as HTTP URL parsers do.
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === 'h' || char === 'H') {
      const prefix = value.slice(i, i + 8).toLowerCase();
      const length = prefix === 'https://' ? 8 : prefix.startsWith('http://') ? 7 : 0;
      if (length) {
        finishAuthority();
        authority = i + length;
        i = authority - 1;
        continue;
      }
    }
    if (authority < 0) continue;
    if (char === '@') at = i;
    else if (char === '/' || char === '\\' || char === '?' || char === '#' || /\s/.test(char)) finishAuthority();
  }
  finishAuthority();
  if (!chunks.length) return value;
  chunks.push(value.slice(copied));
  return chunks.join('');
}

export function pilotEvidenceText(value: string): string {
  return redactUrlCredentials(value)
    .replace(/\b(?:gh[pousr]_[\w]+|github_pat_[\w]+)\b/g, '[redacted]')
    .replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 [redacted]')
    .replace(/((?:token|password|secret|authorization|api[-_]?key|credential)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 1500);
}

export function pilotVerificationEvidence(values: string[]): string[] {
  // Preserve the opening rationale and the tail, where the inspector appends failures.
  const capped = values.length > 24 ? [...values.slice(0, 12), ...values.slice(-12)] : values;
  return capped.map(pilotEvidenceText);
}

export function pilotRejectionFeedback(verification: Verification, spec: PilotScenario, candidate: string) {
  if (verification.passed !== false || verification.retryable !== true) throw new Error('Correction not authorized by the inspector');
  return { reason: pilotEvidenceText(verification.reason), evidence: pilotVerificationEvidence(verification.evidence),
    regression: observation((verification as PilotVerification).regression, spec, candidate) };
}

/** Separate graph identity and queue lane so an existing case checkpoint is never replayed with a new graph. */
export function pilotWorkflow() {
  const steps = [inputStep(), toolStep('detective', 'detective', { arguments: {} }),
    toolStep('investigator', 'investigator', { arguments: {} })];
  const edges = [workflowEdge('input', 'detective'), workflowEdge('detective', 'investigator'),
    workflowEdge('investigator', 'engineer-1', { condition: { path: 'output.content.disposition', equals: 'repair' } }),
    workflowEdge('investigator', 'handover', { kind: 'fallback' })];
  for (const round of repairRounds) {
    const engineer = `engineer-${round}`, inspector = `inspector-${round}`;
    steps.push(toolStep(engineer, engineer, { arguments: {} }), toolStep(inspector, inspector, { arguments: {} }));
    edges.push(workflowEdge(engineer, inspector));
    if (round < repairRounds.length) {
      edges.push(workflowEdge(inspector, `engineer-${round + 1}`, { condition: { path: 'output.content.retryable', equals: true } }),
        workflowEdge(inspector, 'handover', { kind: 'fallback' }));
    } else edges.push(workflowEdge(inspector, 'handover'));
  }
  steps.push(toolStep('handover', 'handover', { arguments: {} }), outputStep('final', { inputFrom: 'nodes.handover.content' }));
  edges.push(workflowEdge('handover', 'final'));
  return defineWorkflow({ id: pilotVersion, name: 'NightCrew independent evidence pilot', steps, edges }).workflow;
}
