# Issue 3: read the result of one pilot case

**Slice contract (owner: Arnav).** Keep `run` and `report --config` read-only with respect to publication. Add a separate `pilot-publish` operator action for one settled v2 case and two exact revision pins. The pins authorize publication, not inspection. Only the existing guarded publisher may write remotely; the repair worker receives neither publisher config nor publisher credentials through the handoff. There is no live target in this slice. Local fixture coverage is not live GitHub, Sonar, Vortex, or restart proof; deployment and live qualification remain with #5.

Use the same external pilot config and state namespace as the run. A new namespace reports `not-started`; reading it does not initialize a database. The report is scoped to the configured repository and issue, even if more cases share the state. An interrupted round shows whether the candidate or the inspector verdict was recorded. Reopening the report does not resume the workflow. A recorded resume is a local event, not proof of a six-hour run or recovery in production.

A passing inspector entry is **stored evidence, not a fresh verification**. A completed locally inspected candidate is distinct from a recorded case that needed no repair, a blocked case, and an unfinished case. Missing or inconsistent receipts cannot produce a passing handover. The pilot cannot publish. Vortex evidence and the Sonar project quality gate are separate; the pilot has no passing exact-candidate Sonar receipt. The report deliberately withholds raw issue, worker and scenario text, command output, URLs, paths, and credentials.

The original DOTS reader was authored with Codex. The integrated reader separates legacy flat handovers from `nightcrew-issue-pilot-v2`. A v2 record carries a scenario-bound baseline and ordered attempts. Compare the saved contract, assessment, candidate, Vortex evidence reference and inspection for each attempt; never reconstruct missing proof from the final status. A mismatched result is `inconsistent-receipts`. For a duplicate or an already-fixed issue, inspect the canonical issue number or verified fix revision instead of starting a repair.

## Publish an approved fix separately

After the report shows a **settled** `local-inspection-recorded` v2 fix, an operator may run:

```text
pilot-publish --pilot-config PILOT.json --config PUBLISHER.json --base FULL_BASE_SHA --candidate FULL_CANDIDATE_SHA
```

Use the original `publish: false` pilot config and a different, operator-controlled publisher config with explicit `publish: true`, `stateDir`, the trusted `scan` and `sonarUrl`, and exactly one repository. Its slug, canonical checkout, Sonar project and check suite must match the pilot repository. Set an explicit publisher `allowedPaths` scope; `defaultBranch` is optional. Do not put pilot, triage, worker or credential settings in the publisher config. Provision publisher credentials only for the separate publisher process using the existing publisher capability contract.

The handoff checks the case's settled receipts in one SQLite snapshot, claims the worker's canonical repo/issue lease, and rechecks the receipt, configs, owned round checkout and protected scenario policy before remote writes. It does not rerun a model, broker, scenario or inspector. Legacy and manual handoffs, changed or ambiguous receipts, and unverified candidates are not authority. The existing publisher checks the clean pinned Git candidate, live base and exact Sonar analysis before publishing. A Vortex pass alone is not a Sonar gate.

`report` still does not call a service. Its separate `publicationHandoff` field shows the saved status and revision pins, with the PR number once publication is confirmed. It does not expose worktrees or private receipts. The original no-write handover and `sonarQualityGate: not-run` still describe the pilot, not the publisher. Retry with the same approved case, pins and publisher configuration; the existing publisher reconciles its branch, scan and PR receipts instead of inventing new evidence. If an effect might have happened and cannot be reconciled, stop for operator review rather than clearing receipts or resubmitting it.

The fixtures use local receipts and Omega state with fake publisher capabilities. They do not establish live Tirion, Vortex, Sonar, GitHub or deployment readiness.
