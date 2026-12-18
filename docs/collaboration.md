# Working agreement for Neetigya, Arnav and their agents

## One release at a time

Use [the handoff](README.md) to identify the only active issue. Read its full acceptance criteria and latest comments. Claim the issue or a named portion in a comment with owner, branch, expected observable outcome, paths and proof to return. Check for overlap before editing. Use separate worktrees and branches. One writer owns each path at a time, including shared documentation. One integration owner resolves interface changes and updates the handoff. Reviewers are read-only unless explicitly reassigned.

Build from the user's action to an externally observable result, not a layer across eight future features. Parallelize independent work **inside the current feature** only. Build primarily with Tirion, preserve verifiable build evidence and disclose other tooling. Never give another agent an account, terminal control link, personal profile or credential. Share repository context and narrowly scoped capabilities instead.

## Mandatory delegation brief

Write the actual brief in full before dispatch. The receiver has no chat history. Include:

- **Outcome and sequence:** active issue link, user problem, concrete input, expected public result, prohibited effects, why this matters now, and which later features must wait.
- **Starting evidence:** reviewed base, relevant existing behavior, proven limitations, precise docs and prior tests. Distinguish proposed behavior from observed facts. Explain the reason behind constraints, not just the task name.
- **Ownership:** exact editable paths, shared read-only interfaces, who integrates, other owners' contracts, permitted tools and operations. State explicitly whether remote actions are authorized. Coordinate contract changes before touching shared files.
- **Safety and recovery:** trust boundary, evidence required before action, idempotency identity, interrupted effect to reconcile, revocation behavior, conditions requiring refusal, and how to limit the failure to this case.
- **Acceptance and return:** realistic positive, negative and restart scenarios at the run/report boundary. Name the checks allowed in the lane. Return changed paths, commands and actual results, unresolved risks and the proposed docs delta. Never treat a proposed plan or passing fixture as live proof.

For a filled-in example see [the triage brief](triage.md). A short instruction such as “build the agent” is insufficient. Pair every brief with a [slice contract](slice-contract.md) that fixes the trust boundary, target and deferred proof.

## End each change with a handoff

1. Update the relevant shared page in the same branch as the change. Refresh the active release, verified behavior, outstanding risks, next action and any changed operational instructions. Replace obsolete advice; keep early experiments out of the operator path. For an unchanged contract, explicitly say why no documentation update is needed in the issue comment.
2. Record decisions where both teams can find them: issue for acceptance and evidence, docs for current decisions and how to operate, pull request for exact diff and checks. Keep root agent pointers short. Private chat history is not project state.
3. Before review, check links, run applicable checks and cite the tested SHA. Report tested vs untested, blockers and the next owner. Reconcile edits from the other branch; never overwrite another person's work. No automatic merge. Update the active release only after its proof has been reviewed.
