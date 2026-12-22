// Runs one real, isolated model question through the worker. Prints only pass or fail.
import { createIssueSupervisor } from '../src/issue-triage-supervisor.ts';

try {
  await createIssueSupervisor({ origin: 'https://localhost:8443', route: 'gateway-v1' }, process.env.NIGHTCREW_TRIAGE_WORKER_TOKEN).preflight();
  console.log('Worker ready: isolated Tirion answered through your model');
} catch (error) {
  console.error(`Worker not ready: ${error instanceof Error ? error.message : 'unknown failure'}`);
  process.exitCode = 1;
}
