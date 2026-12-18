# Retrospective: Issue #2 (PRs #13–#16 and integration)

Read before planning [Issue #3](https://github.com/NeetigyaShah/nightshift/issues/3). Evidence: the builder and integration sessions, [Issue #2 discussion](https://github.com/NeetigyaShah/nightshift/issues/2), PR heads and local test results. This is a review checkpoint, not a merge receipt. See also [Issue #1](retro-issue-1.md).

## Timeline

| When (IST, 18 Dec 2026) | Event |
|---|---|
| 19:04–19:10 | Arnav claims retrieval on `8233cc0`. The maintainer first offers to integrate it, then clarifies that the batch limit must not limit history depth. |
| 20:04 | [#13](https://github.com/NeetigyaShah/nightshift/pull/13) `95ffddf` addresses PR states, clipping, conflicts and the tenth-place cutoff. It ranks records supplied by a caller. |
| 20:08–20:31 | [Ownership changes](https://github.com/NeetigyaShah/nightshift/issues/2#issuecomment-7843649354) on the issue, not the PR. Arnav acknowledges end-to-end ownership and reports 68 passes, one Windows skip for #13. |
| 20:41–21:02 | [#14](https://github.com/NeetigyaShah/nightshift/pull/14) `e4b0980` adds SQLite search, [#15](https://github.com/NeetigyaShah/nightshift/pull/15) `095fbb6` adds GitHub synchronization, [#16](https://github.com/NeetigyaShah/nightshift/pull/16) `8d93c9d` connects read-only coverage to `run` and `report`. |
| ~21:12 | The builder session stops at a provider limit with a TypeScript error in the next verdict slice. That work is not in #16. |
| Later integration review | A separate worktree starts at #16. The first 77 passing tests still leave seven review findings. After fixes, TypeScript and 88 affected tests pass locally, with zero skips. This is not a full-suite, live or Sonar result for the combined change. |

## What went wrong

1. **The branch tested was not the branch offered for merge.** All four PRs were green, but #16 targeted #15, not `main`. The verdict, delivery and regression code existed only in the integration checkout. A green parent cannot certify its child. Keep one delivery record: base SHA, candidate SHA, included PRs, outstanding local files, exact checks and next owner.
2. **We checked the verdict after work had started.** Two reports could each start investigation before the canonical assignment. Exercise simultaneous admission on separate database connections. Require one investigation, while keeping the second report independently reviewable. A title match alone is not proof.
3. **Restart tests covered a crash, not changed authority.** A cached verdict could outlive a veto. Editing a veto could also lift it. Recheck the discussion and authority before each write. Pin positive authority to the revision; preserve a veto across edits to the same comment.
4. **Different outcomes shared one receipt.** An ordinary answer could block a duplicate reply. A temporary preflight failure could look final. Separate the effects, persist the retry deadline and distinguish a request never sent from one possibly accepted. For the latter, reconcile before doing anything else.
5. **The report lost the reason or the case.** A closed target could leave an empty action list. A regression could be only a verdict on the original case. Assert the refusal reason and a distinct, stable regression record linked to the incoming report, substantiated prior issues, PR and fix after reopening SQLite.
6. **The handoff was split across threads.** The builder checked the PR before finding the reassignment on the issue. An unfinished verdict then overlapped with integration work. On interruption, post the last pushed SHA, unpublished paths, failing check and next owner on the issue. Link that comment from the active PR. A session transcript is not a patch.

## What would have made #2 faster

| Priority | Change to the working environment | Completion test |
|---|---|---|
| First | Wire the existing `npm run check` and `npm test` into PR CI on supported Node and Linux. At this checkpoint there was no Actions workflow or installed pre-commit/pre-push hook running them. | A type error or failing test blocks the candidate even when external scanners pass. Report skips separately. |
| First | Write the acceptance matrix before splitting implementation: input, action, interruption, external state, report, owner and test. | Each user story has an observable result, including no-write cases. No adding overlapping suite counts. |
| Next | Give reviewers the same pinned diff, including new files, and different questions: requirements, recovery and operating rules. | Each finding names a failing scenario and a location. Recheck fixes on the new head. |
| Next | Use one [slice contract](slice-contract.md) and one issue handoff. Fetch issue comments, PR comments and reviews together. | A new builder can identify the next writable paths without reopening a private session. |

## Sonar and merge order

Use [Issue #1's Sonar procedure](retro-issue-1.md#sonar-triage). Compare the exact analyzed revision with the proposed head and check the target base again. Preserve #13 → #14 → #15 → #16 in order, or verify a single replacement contains all four and the integration fixes. Only retire a PR after its work is accounted for. Record the actual merge SHA and main analysis, not the last green slice.

## Open follow-ups

- [x] Reconciled. #12–#16 merged in order, then #17 added admission, evidence review, delivery and regression proof (`b69f4d3`, Sonar gate OK). Arnav's `issue-history-verdict.ts` kernel is kept but not wired; **wire it into the review path or delete it** so there is one verdict implementation.
- [ ] Confirm `run` → `report` on the combined candidate for duplicate, weak match, simultaneous reports, interruption/reopen, shipped and unshipped fixes, and a returning regression. Verify the report explains what the previous fix changed.
- [ ] Keep authorized live success/refusal, isolated Linux execution, a separate restart drill and continuous six-hour evidence visible under #5/#10. Local fixtures do not qualify.
- [ ] Before #3 implementation, identify the authorized target, Linux host, Vortex project access and a failing scenario. Start with a refusal when a prerequisite is missing.
