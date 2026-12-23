# NightCrew · start here

**Active release: [#5 — Acceptance A](https://github.com/NeetigyaShah/nightshift/issues/5), readiness only.** #1–#4 are merged into main. The timed run, restart drill and live target are still open. #6–9 remain queued. Commands that do work (`run`, `case-run`, `case-shift`, `fleet-shift`, `pilot-publish`, `pilot-handoff`, `local-triage`) record a [timestamped step log](../README.md#timestamped-work-log); read-only reports do not.

**Simplest way to run it: [one command](../README.md#start-with-one-command)** (`start.sh`, or `start.ps1` on Windows). It works on any fork the token's owner owns, uses the operator's own Tirion sign-in, and needs no per-issue approval files, Podman image or separate Vortex verifier. `src/start.ts` asks and checks; `src/autopilot.ts` runs one Omega graph per attempt (triage, repair, verify, publish) and keeps one JSON file per issue; `src/autopilot-host.ts` owns Git, the test sandbox and Tirion; `src/autopilot-github.ts` is the only GitHub access and has no merge, close or delete. The stricter approved modes below are unchanged and separate; do not run both on one fork.

Its trust differs from those modes: Tirion runs as the operator with its own required shell sandbox, saved credentials for GitHub, SSH and cloud tools hidden from it, and no approval of its requests for more access. The proof is automatic (red on the original code, green with the change, full suite, separate review, SonarQube on the pull request) instead of a human-approved scenario. The hosted [`Linux setup`](../.github/workflows/linux-setup.yml) job `start` takes one issue to a pull request with real Tirion, real sandboxes and a fake model, and runs the Prettier fork's install and tests.

[Morning report](../runs/submission/nightcrew-morning-report.md) · [Prettier trial log](../runs/submission/nightcrew-5h13m-observed.redacted.jsonl) · 23 December 2026, 199 events. Only the run ID was shortened. The trial stopped after 5h 13m 1s with [draft PR #27](https://github.com/NeetigyaShah/prettier/pull/27) awaiting Sonar. It does not satisfy #5’s six-hour requirement. Vortex, a Sonar result for the draft and WSL remain unverified.

**[Linux operator README](../README-linux.md):** Follow this for the one-command launcher, including [Tirion sign-in](../README-linux.md#tirion-sign-in-options), fork permissions, issue import, status and recovery. Unlike the strict pilot below, this launcher opens a draft before the Sonar result and can proceed when the original suite fails. Its logs alone do not qualify a release.

Run one bounded tick with `node src/cli.ts case-run`. Provision `triage.json`, `pilot.json` and `sonar.json` in the private `serial-config` directory under `NIGHTCREW_STATE_ROOT` (default `~/.nightcrew-state`). CLI path overrides are refused. Use three separate no-write configs with the same state name, checkout and repository. Pin the triage commit to the Sonar baseline and use history review `report`. Repeat until the issue has a supported bug decision, complete canonical history and independently reviewed finding. Duplicate, ambiguous and stale inputs hold. Do not switch a bound case to standalone pilot mode.

Use `node src/cli.ts case-history --config PILOT` for bounded same-issue decisions, earlier attempts and redacted investigator/inspector excerpts. No session exports or raw chat are ingested. History never grants authority. The bundled worker handles non-UI cases only.

Provision private `sonar-cause.json` and `sonar-remediation-policy.json` under the resolved state directory using the schemas in `src/sonar-case-reader.ts` and `src/sonar-remediation-reader.ts`. Independently review the issue/finding identity and the exact candidate diff. Provide authenticated GitHub and Sonar reads. `case-run` cannot publish: use the separately approved `pilot-publish` handoff. A linked case requires matching live analysis and gate evidence; missing evidence does not authorize generic publication.

For a bounded unattended publication run on Linux, add a protected `publisher.json` alongside the three serial configs. Use the same repository and state namespace; enable `publish` only in that publisher config. In the protected remediation policy use a `patches` entry with the same fields as a `diffs` entry, replacing `candidate` with the `patchSha256` of the exact independently reviewed Git diff. Review the diff before the run, but never give it to Tirion as a prepared result. The worker must independently produce and verify a matching patch; an unexpected patch is held, not approved. A matching digest does not replace behavioral verification, Vortex, the live Sonar comparison, or the unchanged quality gate.

Run `node src/cli.ts case-shift` with no arguments. Before starting, provision both `sonar-cause.json` and `sonar-remediation-policy.json` in the case state directory. The shift pins both approvals and all four configs. It checks the patch, rule and branch before scanner upload, including after restart, and checks policy again against the returned analysis. The shift runs serial ticks for six hours. Redirect timestamped JSON lines to a private log and redact before sharing. Keep the same state for retry or a separate restart drill. `case-run` remains no-write. This single-case mode does not itself prove the mixed-workload requirements of #5.

The Sonar intake report shows the linked pilot’s publication status and PR number when recorded. A published case no longer reports a missing approval. This is a read-only view of the receipt, not permission for another publication.

**Issue #5 readiness, not qualification.** [Fleet mode](../README.md#bounded-fleet) runs pinned cases concurrently and retains each slot through human PR disposition. Use one operator state root per installation. Review each NightCrew PR revision with `node scripts/review-pr.ts NUMBER EXPECTED_HEAD_SHA` (needs a read-only `GH_TOKEN`); the read-only check distinguishes GitHub conflict status from approvals, unresolved discussion, check results and a missing Sonar gate. It cannot replace an independent review or the Sonar evidence.

The operator designated `NeetigyaShah/prettier`, their fork of `prettier/prettier` (MIT), as the target. Issues are copied into the fork; never run against upstream. [One setup command](../README.md#isolated-triage-worker-labels-only) prepares triage with a personal token. Verified live and read-only from Windows: token identity, repository, labels and pinned evidence. Setup created the missing labels in the fork. Not yet done: any real model run, live issue effects or repairs. Repairs still need the Vortex proof verifier, a Sonar project for the fork and approved policies.

The setup script passes twice in a row on a hosted Ubuntu 24.04 runner with real Tirion 0.6.0, rootless Podman and a fake model ([`Linux setup`](../.github/workflows/linux-setup.yml)); WSL itself is untested. Running the real tools exposed faults that fixtures had hidden: unsupported JSON Schema keywords, a refused `/v1/models` lookup, a refused `n` field, an undocumented `wire_api`, two wrong Podman field names and a user namespace without a mapping. The repair worker shares these fixes but has not itself been run live. Run `test/tirion-contract.test.ts` with `NIGHTCREW_TIRION` set to an absolute Tirion path before changing any of these. A protected Linux deployment, scoped credentials, independent restart drill, timed mixed run and redacted evidence are still required. The scheduler is an OMP-assisted change, not proof of Tirion usage or a qualifying shift.

New here? Read the [glossary](glossary.md). Before planning, write a [slice contract](slice-contract.md). Read [Issue #1](retro-issue-1.md) for trust boundaries and Sonar triage, and [Issue #2](retro-issue-2.md) for stacked PRs, restart safety and the Issue #3 handoff.

NightCrew is the submission. The target is a separate real repository we control or have permission to use. A personal app or licensed fork is valid. No employer code, data or access. No unattended activity against upstream maintainers.

## Five-minute handoff

**Before starting or resuming implementation:** follow the [Tirion session workflow](tirion.md) for branch sync, a detailed Issue #1 planning prompt, scope approval, Build and independent review.

1. Both maintainers and their agents: read the [working agreement](collaboration.md), the active issue and [triage walkthrough](triage.md). Check current issue comments for who owns which paths. Do not assume another agent's local changes exist on your branch.
2. For runtime changes read the [operating contract](../.agents/skills/nightcrew/SKILL.md) and [design reference](../.agents/skills/nightcrew/references/framework-integration.md). The design is a target, not evidence of working integrations. See the [operator guide](../README.md) for commands.
3. Before declaring a release read [qualification](qualification.md). Attach proof to the issue. Update this page in the same change as a new decision, blocker, release or handoff.

## Checks

Run `npm run check` and `npm test` with Node 22.24 or newer: `$LOCALAPPDATA/NightCrew/toolchain/node_modules/node/bin/node.exe` on the maintainer Windows machine. System Node 22.14 cannot strip TypeScript types. Run them before every push, and read all [Sonar](https://sonarcloud.io/project/overview?id=NeetigyaShah_nightshift) findings before fixing any (see [Sonar triage](retro-issue-1.md#sonar-triage)).

## Current evidence and next move

- Issue #2 (merged, `b69f4d3`; Sonar gate OK on the merged head): verdicts, admission, regression records and delivery, fixture-verified (132 tests, 131 passed, 1 Windows skip). [History checks](history.md#independent-review-and-delivery). Publication stays off by default. Not proven: live GitHub effects, the Linux runner and the six-hour campaign (#5, #10).

- Issue #3 integration starts from Arnav’s [PR #19](https://github.com/NeetigyaShah/nightshift/pull/19) at `624c22e` plus the DOTS [manual handoff](issue-3-manual-handoff.md) and [report reader](issue-3-pilot-report.md) from `8426065`. The maintainer owns integration while Arnav is unavailable. Tirion built the repair corrections; OMP coordinated integration and fixtures. The [evidence preflight](issue-3-evidence-preflight.md) is an offline inventory, not proof of authority. A manual return never counts as an independently verified fix.
- Keep the pilot read-only. Before live work, provision the [Linux worker](../README.md#provision-the-bundled-linux-repair-worker), isolated Podman image, protected model gateway, project-bound Vortex proof verifier and approved disposable target. Verify real mount permissions, egress, crash recovery, UI journeys and exact-head Sonar separately. A passing scan on the old PR head is not evidence for this integration or a target repair. Record the separate recovery drill before #5’s uninterrupted qualification run.
- Main’s Sonar scan of `6a8bbb9` still flagged the local-triage session path. The follow-up uses one fixed private `.local-triage` database; session names select SQLite records, not filesystem paths. Older demo folders remain untouched and are not resumed by the new layout. Verify the unchanged gate on the exact merged revision.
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
