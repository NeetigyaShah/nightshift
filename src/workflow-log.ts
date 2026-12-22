import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { prepareStateDirectory, runLogDirectory, stateIO } from './state-path.ts';

export const outcomes = ['started', 'completed', 'waiting', 'skipped', 'blocked', 'failed', 'resumed', 'confirmed'] as const;
export type Outcome = typeof outcomes[number];
// The only names a timeline or a published export may contain. Adding a step means adding it here.
export const stepNames = [
  'triage-preflight', 'triage-discovery', 'triage-checkpoint', 'triage-detective', 'triage-investigator', 'triage-case',
  'triage-effects-decision', 'triage-effects-delivery', 'triage-effects-reconcile',
  'local-triage-discovery', 'local-triage-checkpoint', 'local-triage-detective', 'local-triage-investigator',
  'local-triage-pause', 'local-triage-note',
  'history-index', 'history-lookup', 'history-review', 'history-equivalence-review', 'history-regression-proof',
  'history-decision-duplicate', 'history-decision-regression', 'history-decision-already-fixed', 'history-decision-uncertain',
  'history-effects', 'serial-admission',
  'case-discovery', 'case-history', 'case-assessment', 'case-repair', 'case-repair-attempt', 'case-verification',
  'case-verification-attempt', 'case-handover', 'case-publication', 'case-checkpoint',
  'handoff-approval', 'handoff-return', 'handoff-withdrawal',
  'pilot-publication-scope', 'pilot-publication-approval', 'pilot-publication-lease', 'pilot-publication-authority',
  'pilot-publication-receipt', 'pilot-publication-publisher', 'pilot-publication-handoff',
  'publisher-gates', 'publisher-candidate', 'publisher-scan', 'publisher-quality-gate', 'publisher-remediation',
  'publisher-comment', 'publisher-label', 'publisher-close', 'publisher-branch', 'publisher-pull-request',
  'sonar-intake-preflight', 'sonar-intake-inventory-page', 'sonar-intake-coverage', 'sonar-intake-selection',
  'sonar-intake-exact-finding-check', 'sonar-intake-retry-backoff', 'sonar-intake-terminal',
  'sonar-case-read', 'sonar-case-canonical-check', 'sonar-case-cause-review', 'sonar-case-refresh', 'sonar-case-admission', 'sonar-case-link',
  'sonar-remediation-scan-approval', 'sonar-remediation-preflight', 'sonar-remediation-analysis-pin', 'sonar-remediation-policy-read',
  'sonar-remediation-task-check', 'sonar-remediation-gate-read', 'sonar-remediation-baseline-coverage',
  'sonar-remediation-candidate-coverage', 'sonar-remediation-baseline-page', 'sonar-remediation-candidate-page',
  'sonar-remediation-finding-selection', 'sonar-remediation-exact-finding-check', 'sonar-remediation-snapshot-recheck',
  'sonar-remediation-decision', 'command',
] as const;
export type StepName = typeof stepNames[number];
type Sink = (name: StepName, outcome: Outcome, issue?: number) => void;
const steps = new AsyncLocalStorage<Sink>();

/** Propagate only a case-bound event sink, not prompts, arguments, credentials or model output. */
export function withSteps<T>(sink: Sink, work: () => Promise<T>) {
  return steps.run(sink, work);
}
/** Observation only: a full disk or a refused record must never abort work between a durable intent and its effect.
 * The sink has already consumed a sequence number, so a lost record leaves a gap that the submission export refuses. */
export function step(name: StepName, outcome: Outcome, issue?: number) {
  try { steps.getStore()?.(name, outcome, issue); } catch { /* The gap is the evidence. */ }
}

/** Standalone commands retain private event files; never aggregate them into a timed submission. */
export async function loggedCommand<T>(directory: string, command: string, work: () => Promise<T>, issue?: number) {
  const run = randomUUID(), origin = performance.now();
  const parent = steps.getStore();
  let file: number | undefined, sequence = 0;
  const append: Sink = (name, outcome, number = issue) => stateIO(() => {
    const index = sequence++;
    parent?.(name, outcome, number);
    const time = new Date().toISOString();
    if (file === undefined) {
      const root = prepareStateDirectory(directory);
      mkdirSync(runLogDirectory(root), { mode: 0o700, recursive: true });
      file = openSync(join(runLogDirectory(root), `steps-${run}.jsonl`), 'wx', 0o600);
    }
    appendFileSync(file, JSON.stringify({ time, run, sequence: index, elapsedMs: Math.floor(performance.now() - origin),
      command, name, outcome, issue: number }) + '\n');
  });
  return withSteps(append, async () => {
    try {
      const result = await work();
      if (file !== undefined) step('command', 'completed');
      return result;
    } catch (error) {
      if (file !== undefined) step('command', 'failed');
      throw error;
    } finally { if (file !== undefined) closeSync(file); }
  });
}
