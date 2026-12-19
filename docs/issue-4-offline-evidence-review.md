# Review one saved NightCrew case with Omega

With the repository's pinned Omega SDK installed, run:

```sh
node src/evidence-handoff.ts < operator-evidence.json
```

This standalone command reads one bounded UTF-8 JSON packet from stdin. It takes no path arguments, has no write, network or model tools, and does not read the live journal, run Tirion, scan a repository, or publish. Existing service entry points and checkpoints are unchanged. The Omega graph runs only data checks; intermediate nodes return a Boolean routing value. A hold routes directly to a report, while all matching nodes proceed in order.

The report is always `source: operator-supplied-unverified` and `authority: none`. `records-consistent` only means the supplied records agree. It does not prove that they came from GitHub, an independent inspector, or Sonar; a matching digest string is not a signature. The command never prints the supplied records. This pure workflow does not persist checkpoints: restarting repeats local comparisons safely, not live work.

## Packet contract

Top-level `version` is `nightcrew-evidence-handoff-v1`:

- `pinned`, `observed`: Issue 4C's `AdmissionSnapshot`. Include the repository, base commit, case identity and generation, and both issue and finding IDs, versions and observation order.
- `triage`, `history`, `approval`, `repair`: supply `repository`, `canonicalCase`, `generation`, `issueId`, `issueVersion`, `issueOrder` and `base` in each.
  - Triage supplies `classification: bug` and an `evidenceRef`.
  - History supplies `disposition: confirmed-canonical` and a different `evidenceRef`. A duplicate, ambiguous result, or missed history cannot advance in this single-case review.
  - Approval supplies `scope: ordinary-functional`, the exact reviewed `candidate` and its own `evidenceRef`. This is an operator report assertion, never machine authorization.
  - Repair supplies the same `candidate`, `outcome: local-inspection-recorded`, the matching `approvalRef`, and an independent `inspectionRef`.
- `sonar`: supply `scope` and `evidence` in Issue 4A's format; ordered Issue 4B page/confirm `events`, `currentAnchor`, an `eligibility` policy with rules, impacts and paths; and Issue 4C's `causeReview`. The selected row must bind to the scope and exact issue/finding revisions. The cause review must cite the same triage and finding receipts.

The [CLI regression fixture](../test/evidence-handoff.test.ts) shows a complete packet for a fictional count bug. The receipt projection is an explicit input contract; existing triage and pilot reports are not equivalent to this packet, and no automatic producer is installed by this change.

## Remaining live acceptance

A separate trusted adapter would need to make real receipt provenance independently verifiable. Existing triage and pilot lanes still run separately. No repair dispatch, journal linkage, authenticated Sonar scan, publication, live crash recovery, or six-hour run is claimed by this offline check. Existing approval and quality gates remain unchanged.

See Omega's [workflow execution](https://docs.futureagi.com/docs/omega/concepts/workflow-execution) and [workflow options](https://docs.futureagi.com/docs/omega/orchestration/workflows-options) for edge conditions, checkpoints and runners. This implementation uses the repository's pinned `@future-agi/omega-core` API.
