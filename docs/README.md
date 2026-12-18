# NightCrew · start here

**Active work: [#2 — duplicates and regressions](https://github.com/NeetigyaShah/nightshift/issues/2). Not live-qualified.** Read [the history operator guide](history.md) for the stacked integration on #16. Keep publication disabled until authorized. Issue #1 merged in #11; live proof remains in #5/#10.

NightCrew is the submission. The target is a separate real repository we control or have permission to use. A personal app or licensed fork is valid. No employer code, data or access. No unattended activity against upstream maintainers. No target has been designated yet.

## Five-minute handoff

**Before starting or resuming implementation:** follow the [Tirion session workflow](tirion.md) for branch sync, a detailed Issue #1 planning prompt, scope approval, Build and independent review.

1. Both maintainers and their agents: read the [working agreement](collaboration.md), the active issue and [triage walkthrough](triage.md). Check current issue comments for who owns which paths. Do not assume another agent's local changes exist on your branch.
2. For runtime changes read the [operating contract](../.agents/skills/nightcrew/SKILL.md) and [design reference](../.agents/skills/nightcrew/references/framework-integration.md). The design is a target, not evidence of working integrations. See the [operator guide](../README.md) for commands.
3. Before declaring a release read [qualification](qualification.md). Attach proof to the issue. Update this page in the same change as a new decision, blocker, release or handoff.

## Current evidence and next move

- Issue #2 integration builds on PR #16 (`8d93c9d`); the local review fixes are not part of that SHA. [History checks](history.md#independent-review-and-delivery) cover admission, regression records, evidence freshness, proof and delivery using local fixtures. Review the combined changes with Arnav before publishing a new head. Run the checks and Sonar on that head; no live acceptance claimed.

- At `2ef805d` the TypeScript control plane has Omega jobs, persistence, nine discovery inputs and guarded publication. Detection is not completed remediation. The bundled Linux broker cannot yet execute the full model repair path. GitHub labels and comments for ordinary triage still need live proof.
- Arnav's [pilot candidate](https://github.com/NeetigyaShah/nightshift/compare/2ef805d...40a4e4c) adds a no-write single-issue workflow, bounded inspection rounds, restart tests and a separate document-grounded config demo. It is not a live labeling release. Keep the evidence/recovery work; do not require the optional model endpoint or an operational patch worker just to classify an issue.
- At review, [Sonar](https://sonarcloud.io/project/overview?id=NeetigyaShah_nightshift) reported a failing new-code reliability gate for `2ef805d`; the candidate had no verified passing analysis. Fix actual findings through Tirion and verify the reviewed SHA. No weakening the gate. Vortex entitlement and a production-like confined repair host remain unproven. No qualifying log or demo has been claimed.
- The #1 reliability patch on `feat/model1.0` makes discovery's key ordering explicit without changing persisted delivery IDs. A regression test checks paths with non-ASCII keys and pins the existing ID. This is a reliability change, not live issue classification or labeling evidence.
- The #1 integration candidate adds standalone `run`/`report` triage over scoped App and worker clients, durable review, and additive effects. Local protocol fixtures cover first-run report, stale revision and interrupted dispatch; they are not live effects or proof of supervisor confinement. Use the [operator setup](triage.md#operator-setup-and-first-run).
- PR #11 remediation: durable bounded sweeps, rejection-aware POST retries and a [worker deployment guide](worker.md). Review focused checks and the current Sonar analysis before merge. Live App/worker proof, actual target effects, recorded recovery and the six-hour campaign are scheduled for #5 after feature 4, then #10. These are not per-feature PR requirements. Track the implementation on #1.

## Delivery order

GitHub issues are the canonical specs. Follow the numbered order, not the branch names.

1. [Triage and label](https://github.com/NeetigyaShah/nightshift/issues/1)
2. [Duplicates, history and regressions](https://github.com/NeetigyaShah/nightshift/issues/2)
3. [Isolated bug repair through a verified PR](https://github.com/NeetigyaShah/nightshift/issues/3)
4. [Sonar technical debt](https://github.com/NeetigyaShah/nightshift/issues/4)
5. [Acceptance A: first four together](https://github.com/NeetigyaShah/nightshift/issues/5)
6. [Dependency updates](https://github.com/NeetigyaShah/nightshift/issues/6)
7. [Flaky tests and opted-in PR checks](https://github.com/NeetigyaShah/nightshift/issues/7)
8. [Documentation drift](https://github.com/NeetigyaShah/nightshift/issues/8)
9. [Incident, alert and configuration drift handoff](https://github.com/NeetigyaShah/nightshift/issues/9)
10. [Acceptance B: all eight, six hours and submission](https://github.com/NeetigyaShah/nightshift/issues/10)
