# Slice contract

Write this before the first build of every issue and every PR slice. One page, committed to the PR description or the issue. The [delegation brief](collaboration.md#mandatory-delegation-brief) tells an agent what to do; the contract fixes what the slice may and may not claim.

## Contract

1. **Slice:** one module or one user-visible step. If the diff would touch two unrelated modules, split it.
2. **Interfaces:** the types and functions other slices rely on. Name what must not change.
3. **Trust boundary:** which inputs are operator configuration, which are untrusted (issue text, model output, GitHub payloads), and where each is validated.
4. **Target:** the pilot repository, issue number and Linux host for any live run. Say "none yet" if so, and which issue supplies it.
5. **Proof now:** the checks that run in this PR.
6. **Proof deferred:** what is not shown, which acceptance issue (#5 or #10) carries it, and the sentence the PR must use so it is never claimed as live proof.
7. **Owner and paths:** one writer per path; one integration owner.

## Local gate before every push

Run in this order and report the results with the tested SHA:

1. `npm run check`
2. `npm test`
3. A local Sonar scan of the branch, once it exists as a script. Until then, treat the first PR analysis as the gate and read **all** findings before changing code.

Do not push a fix for one finding while others are unread.

## Review

Review the diff against the contract, not the finished flow. A reviewer checks: interfaces unchanged, trust boundary enforced where named, deferred proof not claimed, docs updated in the same change.

## Sizes that worked and did not

- Worked: the four P0/P1 areas of PR #11 once each had its own brief and tests.
- Did not: one PR containing worker, intake, write path and state path.

See the [retrospective](retro-issue-1.md) for the evidence.
