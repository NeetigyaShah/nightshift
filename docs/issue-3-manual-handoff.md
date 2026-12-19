# Issue 3: record one Tirion Build return

**What this does:** a maintainer pins a single pilot issue, an exact base commit and the digest of a baseline artifact. NightCrew produces a short brief and a case-specific output schema for a human to take into Tirion Build. The real Omega runtime saves a waiting checkpoint. Later, the maintainer supplies the candidate SHA and the reviewed Tirion result. NightCrew checks the result's scope, fingerprints its exact bytes and resumes the saved graph. It leaves the result **awaiting independent review**, not verified. No sample repo, live session or evidence is included.

**Scope:** this version accepts only `empty-list-count`: count the items of an empty list using a CLI; the displayed count should be 0. Only that behavior and its focused regression test are in the brief. There is no free-form task, command, URL, patch, transcript, tool registry entry or repository discovery. Use it only if a controlled repo actually has that case. A workflow can be implemented without a live pilot; claiming a repaired bug still needs one.

## Operator workflow

Use an **external** NightCrew config and private state as for the [single-issue pilot](../README.md#single-issue-pilot-no-remote-writes). It must name an allowlisted repository and one `pilot.issue`; publication must not be enabled. Do not select the normal `run` command for this manual flow.

1. Check the failing behavior on the selected base independently. Keep that artifact outside Git. Supply its SHA-256, not raw evidence or a credential. Pin the 40-character lowercase Git commit, not a branch:

   ```bash
   npm run nightcrew -- pilot-handoff approve --config "$CONFIG" --scenario empty-list-count --base "$BASE" --baseline "$BASELINE_SHA256"
   ```

   The returned `handoff` is a scope identifier, **not an authentication secret**. It binds repository, issue, scenario, base, baseline digest and workflow version. Save it with the brief. The operator-owned state directory is the local trust boundary.

2. Use the brief in a separately supervised Tirion Build session only for that change. Take the generated `tirionBrief.structuredOutputSchema` as the session's `--output-schema` and request [Tirion's terminal `result-json` format](https://www.tirioncode.com/reference/automate/headless/). It specifies the scenario, workflow version, handoff ID, base and candidate SHA. Review the exported result and candidate yourself. Feed the result to NightCrew on **standard input**; do not paste it into an issue or add it to Git:

   ```bash
   npm run nightcrew -- pilot-handoff record --config "$CONFIG" --handoff "$HANDOFF" --base "$BASE" --candidate "$CANDIDATE" < "$REVIEWED_TIRION_RESULT_JSON"
   npm run nightcrew -- report --config "$CONFIG"
   ```

   The importer accepts one UTF-8 JSON object up to 64 KiB: completed `outcome.status`, successful `exit_classification`, the repository's bounded `sess_…` identifier and an exact `structured_output` matching the brief and the operator's candidate. It can read a reviewed, redacted export that retains these fields. It computes the SHA-256 itself, so on retry supply **the same bytes**. It never stores or echoes the session ID, final answer, stdout or provider metadata. An envelope can be fabricated: a valid receipt is not authentication of Tirion, the Git commits, or the change.

   `pilot.manualHandoff` appears inside the morning report. An operator-supplied matching result is not an independently checked fix, a Sonar pass or a PR. The ordinary pilot outcome can correctly remain `not-started`.

3. To revoke the handoff, even after a return:

   ```bash
   npm run nightcrew -- pilot-handoff withdraw --config "$CONFIG" --handoff "$HANDOFF"
   ```

   Withdrawal is terminal for this pilot approval. A new attempt after a withdrawal or an intended change to the approved baseline requires an intentionally new private state namespace and fresh approval. An existing namespace cannot be used to replace an approval or candidate.

## Recovery, ownership and proof

The graph has only input, wait and output steps. It has no tool or model calls. The waiting checkpoint and approval are inserted together; the finished checkpoint and matching return are committed together with a compare-and-set. A restart before either commit repeats only local computation; a restart after it reads the stored state. The same return is idempotent. An alternate return, wrong handoff, changed base, corrupt checkpoint, different Omega graph version or withdrawn approval cannot become a verified repair.

This slice owns the offline handoff module, CLI/report integration, tests and these operating instructions. It does not change Arnav's isolated repair worker or the Investigator, Inspector or publisher. Its fixture checks run the actual CLI and Omega wait/resume in separate local processes with **synthetic** baselines, candidates and artifact digests. This slice was developed with Codex; no actual Tirion session, independent before/after run, exact-candidate Sonar gate, PR or six-hour unattended run is claimed. Those remain separate acceptance evidence for [#3](https://github.com/NeetigyaShah/nightshift/issues/3), [#5](https://github.com/NeetigyaShah/nightshift/issues/5) and [#10](https://github.com/NeetigyaShah/nightshift/issues/10).
