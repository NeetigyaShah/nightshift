# Retrospective: Issue #1 (PR #11)

Evidence: the PR #11 timeline and the host session transcript (17–18 December 2026). Read before planning Issue #2.

## Timeline

| When (IST, 18 Dec) | Event |
|---|---|
| 17:18 | `a90349a`: Arnav opens PR #11 with the whole triage flow. |
| ~17:20 | Review: two P0 and two P1 findings. |
| 17:47 | `1789a0d`: worker, sweep, rejected writes, state path. |
| 17:52 | `195e947`: second round after Sonar failed. |
| 18:03 | Merged to `main` (`8233cc0`). |

The review-to-merge span was short. The cost was in the rework, the orientation that preceded it and the Sonar rounds.

## What went wrong

1. **Orientation consumed the first ~20 turns.** Nothing explained Tirion, Omega, Sonar and the four crew roles in plain language, so each concept cost a round trip. The first build was rules-only triage; the event asks for a model-backed crew. Fix: [glossary](glossary.md).
2. **The pilot target was undefined.** The first milestone stopped on a Windows preflight refusal, Vortex `disabled`, and two unanswered questions: which issue, which Linux host. Fix: choose them in the [slice contract](slice-contract.md).
3. **Sonar ran last.** There is no CI workflow and no pre-push hook; the repo has only `check` and `test`. Sonar's first run was on the open PR, which produced three fix rounds (security D to C, reliability, path traversal). Fix: [local gate](slice-contract.md#local-gate-before-every-push).
4. **Whole-flow PR.** One PR held the worker, intake, write path and state path. Review found a missing worker, a 360-issue cap, a blind-resend hazard and unsafe state paths. Fix: one module per PR.
5. **Trust boundary decided in review.** `stateDir` is operator configuration, not model output. Settling that late cost two restructures and then a false-positive review of `tssecurity:S8707`. Fix: state it in the contract.
6. **Sonar triage by browser.** The status menu and dialog were driven through UI automation. Fix: use the Sonar web API ([Sonar triage](#sonar-triage)).
7. **Toolchain friction.** System Node 22.14 cannot strip TypeScript types; use 22.24 (see [README](README.md#checks)). Two patches failed because the file had changed underneath.
8. **Riskiest proofs deferred.** #1 merged without a live GitHub run, a Linux worker run or the six-hour run. That is the plan; it moves them to #5 and #10, so they must not slip.

## What would have made #1 faster

| Change | Removes |
|---|---|
| Glossary before turn 1 | The orientation turns |
| Pilot repo, issue and Linux host chosen in the contract | The preflight stop and follow-up questions |
| Local Sonar scan and checks before the PR | Two of three fix rounds |
| One module per PR | The P0/P1 rework |
| Trust boundary in the contract | The `stateDir` redesign |
| API-driven Sonar triage | Browser automation |

## Sonar triage

1. List open findings with their flows for the PR: `api/issues/search?componentKeys=NeetigyaShah_nightshift&pullRequest=<N>&resolved=false`.
2. Classify each as real or false positive **before** touching code. A real finding gets a fix and a test.
3. Resolve a false positive only with a written reason that names the trust boundary and the code that enforces it. Never change the quality gate. Never apply a blanket suppression.
4. Confirm `api/qualitygates/project_status` is `OK` on the exact head SHA before reporting green.

## Open follow-ups

- [ ] `.github/workflows/check.yml`: `npm run check`, `npm test` and a Sonar scan on every PR.
- [ ] Pre-push hook running `check` and `test`.
- [ ] `scripts/sonar-findings.sh` and `scripts/sonar-resolve.sh` (needs a token in the environment, never in Git).
- [ ] `CODING_STANDARDS.md` with judgement calls only.

Tick an item and link its PR when done.
