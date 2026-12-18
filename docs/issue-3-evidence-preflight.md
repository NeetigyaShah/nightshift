# Issue #3 · Evidence preflight and review handoff

**State: standalone preflight only.** This branch starts at `ff859952da6f9fd06e2186b621651732ea96b41e`, the Issue #3 handoff on `main`. No repair, worker execution, GitHub write, Sonar scan, or test was performed for this slice. Prior Issue #2 results do not establish readiness for Issue #3.

## Slice contract

- **Outcome:** A maintainer can tell whether a single, ordinary functional case is ready for implementation and distinguish missing infrastructure from a rejected repair. A blocked case has no attempts and produces no remote effects.
- **Scope:** Documentation and a standalone evidence classifier only. [The classifier](../src/issue-3-evidence-preflight.ts) reads a bounded redacted JSON packet, checks that all records describe the same case and exact revisions, and reports missing or mismatched fields without echoing inputs. `ready-for-human-review` means the packet has the expected shape, not that its claims are verified or that any action is authorized. It is not wired into the CLI, worker, state or publisher. The Issue #1 HTTPS worker remains Ask-only, without checkout or GitHub write authority. Do not reuse it as a repair worker.
- **Ownership:** Arnav remains the Issue #3 implementation owner named in the issue handoff; Neetigya reviews. This branch owns this page, the pointer in `docs/README.md`, and the standalone classifier only. Coordinate the next writable paths before any runtime change.
- **Trust:** Maintainers select the target, scope, scenario and evidence sources. Issue text, history, model output and PR metadata are evidence, not permission. Use only a non-employer repo the operator is authorized to use. Never include credentials, raw private logs or private state in a shared handoff.
- **Proof now:** The contract records dependencies and what is missing. It proves no live capabilities. Live and event evidence belongs to [#5](https://github.com/NeetigyaShah/nightshift/issues/5) and [#10](https://github.com/NeetigyaShah/nightshift/issues/10).

`renderIssue3EvidenceReview` converts the same packet into fixed, plain-language review lines. It deliberately does not include URLs, case IDs, filenames, or raw evidence. It is not yet called by `run`, `report`, or any Omega workflow. The eventual handoff should keep these completeness diagnostics separate from independently verified Tirion and Sonar evidence.

## Record before starting a repair slice

| Item | What the reviewer needs | Status on this branch |
|---|---|---|
| Target and authority | Approved repository and scoped authority, named owner, allowed paths, target base SHA | Not supplied |
| Ordinary functional case | Maintainer-approved non-UI scenario and independent evidence that it actually fails on the pinned base; document why browser evidence is not applicable | Not supplied |
| Protected repair environment | Named Linux host and independently verified evidence of its isolation and protected model transport | Not verified; the Ask worker is not a substitute |
| Scanner and project | Exact Sonar project, Vortex access and project binding under the current repair policy | Not verified for a repair candidate |
| Maintainer gate | Reviewed scope and checked changes on the exact candidate | Candidate does not exist for this slice |

If a required item is absent, capture **blocked before execution** with the missing item and next owner. No retries, attempts, or remote writes are implied by this status. WeMakeDevs no longer lists Vortex as an event-wide requirement; the repository's current repair policy still references it. Keep those separate and do not relax the repair policy in this slice.

## Review evidence matrix

| Scenario | What the maintainer should see |
|---|---|
| An ordinary defect is supported | Redacted, independent evidence identifies the approved scenario, same case, approved scope, exact base and distinct candidate; the report states expected and observed behavior. |
| The evidence is missing, stale or for a different revision | Clear refusal naming the mismatch; no publication. An upload receipt or a different PR's green check does not count. |
| Permission changes or approval is withdrawn | Pending approval is invalidated; the report records the refusal without treating it as a failed repair. |
| A receipt is ambiguous after interruption | Reconcile observed state before another attempt; a completed effect is not repeated. Show the refusal or reconciliation in the morning report. |

Use [the Tirion workflow](tirion.md) for the maintainer-approved implementation, and disclose secondary tools. Do not claim a reviewable PR until the candidate meets the unchanged project gate, the independent check, scope review and current-authority requirements. For hackathon qualification separately capture the real unattended six-hour run and restart recording; follow [qualification](qualification.md).

## Handoff

Return the branch and commit, base/candidate SHAs, exact owned paths, checks actually run, redacted evidence references, outstanding blockers, and next owner. **No tests or type-checks ran on this local branch by request.** Do not push or open a PR from this state: the repository requires its checks before every push. Next: choose the controlled target and benign scenario with Arnav, agree on one non-overlapping slice, and get the environment evidence reviewed before runtime implementation.
