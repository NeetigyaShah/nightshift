import { defineWorkflow, inputStep, outputStep, toolStep, workflowEdge } from '@future-agi/omega-core';

export const repairRounds = [1, 2, 3] as const;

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
  return defineWorkflow({ id: 'nightcrew-issue-pilot-v1', name: 'NightCrew read-only issue pilot', steps, edges }).workflow;
}
