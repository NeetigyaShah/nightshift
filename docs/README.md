# NightCrew · start here

**Active release: [#3 — isolated repair](https://github.com/NeetigyaShah/nightshift/issues/3).** [#1](https://github.com/NeetigyaShah/nightshift/issues/1) merged in PR #11 (`8233cc0`) and [#2](https://github.com/NeetigyaShah/nightshift/issues/2) in PRs #12–#17 (`b69f4d3`). Live proof for both is carried by #5. Build only the active feature until a maintainer can use it independently. The label `ready-for-agent` means specified, not cleared to start out of order.

New here? Read the [glossary](glossary.md). Before planning, write a [slice contract](slice-contract.md). Read [Issue #1](retro-issue-1.md) for trust boundaries and Sonar triage, and [Issue #2](retro-issue-2.md) for stacked PRs, restart safety and the Issue #3 handoff.

For the active release, see the [Issue #3 evidence preflight](issue-3-evidence-preflight.md) for the initial review slice. The [single-case pilot report](issue-3-pilot-report.md) now distinguishes recorded candidate outcomes, interrupted work and withheld PRs. Neither slice qualifies a live repair.

The [human-supervised Tirion return](issue-3-manual-handoff.md) adds one narrow next step: a maintainer pins a baseline for a specific ordinary CLI behavior, Omega parks, and a matching return resumes the saved graph. It never launches a worker or certifies a fix. The morning report keeps this local handoff separate from the pilot's outcome.

NightCrew is the submission. The target is a separate real repository we control or have permission to use. A personal app or licensed fork is valid. No employer code, data or access. No unattended activity against upstream maintainers. No target has been designated yet.

## Five-minute handoff

**Before starting or resuming implementation:** follow the [Tirion session workflow](tirion.md) for branch sync, a detailed Issue #1 planning prompt, scope approval, Build and independent review.

1. Both maintainers and their agents: read the [working agreement](collaboration.md), the active issue and [triage walkthrough](triage.md). Check current issue comments for who owns which paths. Do not assume another agent's local changes exist on your branch.
2. For runtime changes read the [operating contract](../.agents/skills/nightcrew/SKILL.md) and [design reference](../.agents/skills/nightcrew/references/framework-integration.md). The design is a target, not evidence of working integrations. See the [operator guide](../README.md) for commands.
3. Before declaring a release read [qualification](qualification.md). Attach proof to the issue. Update this page in the same change as a new decision, blocker, release or handoff.

## Checks

Run `npm run check` and `npm test` with Node 22.24 or newer: `$LOCALAPPDATA/NightCrew/toolchain/node_modules/node/bin/node.exe` on the maintainer Windows machine. System Node 22.14 cannot strip TypeScript types. Run them before every push, and read all [Sonar](https://sonarcloud.io/project/overview?id=NeetigyaShah_nightshift) findings before fixing any (see [Sonar triage](retro-issue-1.md#sonar-triage)).

## Current evidence and next move

- Issue #2 (merged, `b69f4d3`; Sonar gate OK on the merged head): verdicts, admission, regression records and delivery, fixture-verified (132 tests, 131 passed, 1 Windows skip). [History checks](history.md#independent-review-and-delivery). Publication stays off by default. Not proven: live GitHub effects, the Linux runner and the six-hour campaign (#5, #10).

- At `2ef805d` the TypeScript control plane has Omega jobs, persistence, nine discovery inputs and guarded publication. Detection is not completed remediation. The bundled Linux broker cannot yet execute the full model repair path. GitHub labels and comments for ordinary triage still need live proof.
- Arnav's [pilot candidate](https://github.com/NeetigyaShah/nightshift/compare/2ef805d...40a4e4c) adds a no-write single-issue workflow, bounded inspection rounds, restart tests and a separate document-grounded config demo. It is not a live labeling release. Keep the evidence/recovery work; do not require the optional model endpoint or an operational patch worker just to classify an issue.
- At review, [Sonar](https://sonarcloud.io/project/overview?id=NeetigyaShah_nightshift) reported a failing new-code reliability gate for `2ef805d`; the candidate had no verified passing analysis. Fix actual findings through Tirion and verify the reviewed SHA. No weakening the gate. Vortex entitlement and a production-like confined repair host remain unproven. No qualifying log or demo has been claimed.
- The #1 reliability patch on `feat/model1.0` makes discovery's key ordering explicit without changing persisted delivery IDs. A regression test checks paths with non-ASCII keys and pins the existing ID. This is a reliability change, not live issue classification or labeling evidence.
- The #1 integration candidate adds standalone `run`/`report` triage over scoped App and worker clients, durable review, and additive effects. Local protocol fixtures cover first-run report, stale revision and interrupted dispatch; they are not live effects or proof of supervisor confinement. Use the [operator setup](triage.md#operator-setup-and-first-run).
- PR #11 (merged): durable bounded sweeps, rejection-aware POST retries and a [worker deployment guide](worker.md). TypeScript passed, 57 of 58 tests passed (one POSIX-permission test skipped on Windows) and the Sonar gate passed on `195e947`. Three `tssecurity:S8707` path-traversal findings were resolved as false positives: `stateDir` is operator configuration and is confined by `state-path.ts`. Not proven: live GitHub effects, the Linux worker, recorded recovery and the six-hour campaign. These move to #5, then #10.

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
