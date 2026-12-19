# Issue 3: read the result of one pilot case

**Slice contract.** Improve only the existing `report --config` interface for a single read-only pilot. Read a consistent view of the selected case's saved assessment, candidate rounds, inspector verdicts and handover. Do not run a worker or contact a service. No live target, real repair, exact-candidate quality gate or PR is claimed here.

Use the same external pilot config and state namespace as the run. A new namespace reports `not-started`; reading it does not initialize a database. The report is scoped to the configured repository and issue, even if more cases share the state. An interrupted round shows whether the candidate or the inspector verdict was recorded. Reopening the report does not resume the workflow. A recorded resume is a local event, not proof of a six-hour run or recovery in production.

A passing inspector entry is **stored evidence, not a fresh verification**. A completed locally inspected candidate is distinct from a recorded case that needed no repair, a blocked case, and an unfinished case. Missing or inconsistent receipts cannot produce a passing handover. The pilot cannot publish. Vortex evidence and the Sonar project quality gate are separate; the pilot has no passing exact-candidate Sonar receipt. The report deliberately withholds raw issue, worker and scenario text, command output, URLs, paths, and credentials.

The original DOTS reader was authored with Codex. The integrated reader separates legacy flat handovers from `nightcrew-issue-pilot-v2`. A v2 record carries a scenario-bound baseline and ordered attempts. Compare the saved contract, assessment, candidate, Vortex evidence reference and inspection for each attempt; never reconstruct missing proof from the final status. A mismatched result is `inconsistent-receipts`. For a duplicate or an already-fixed issue, inspect the canonical issue number or verified fix revision instead of starting a repair.

The fixture tests use local receipts and Omega state. They do not establish live Tirion, Vortex, Sonar, GitHub or deployment readiness.
