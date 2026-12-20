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

## Run a read-only Sonar intake

Use a separate private NightCrew state directory and one authorized checkout outside it. Set `sonarUrl` to the trusted HTTPS Sonar instance, set the repository's `sonarProject`, and pre-provision a read-only `SONAR_TOKEN`. Set `publish: false` and `sonarIntake` to an object with `branch`, the exact `baselineSha`, one operator-reviewed maintainability `rule`, and its repository-relative `path`. Do not set `triage`, `pilot`, or the generic discovery sources in this configuration.

`npm run nightcrew -- run --config PATH --once` saves at most one page or performs the final confirmation and exact finding recheck. `npm run nightcrew -- report --config PATH` shows saved coverage, selection or hold, without credentials, source lines or issue text. Restart with the same configuration and state directory; the selection is refreshed without rereading successful pages. If the pinned analysis changes, review the new baseline rather than reusing the old scope. The page journal stores normalized evidence only.

The selected finding is a lead, not a canonical case or repair approval. A morning report is the last saved observation, not an authorization to act on it later. This configuration never starts Tirion or the publisher.

## Remaining live acceptance

- **Admission:** the fixture runner supplies a separate same-cause reviewer and rereads the GitHub case and Sonar finding before attaching the finding to an existing pilot case. SQLite fences the intake generation and case snapshot together; replay does not enqueue a new repair. A normal CLI run has no authenticated GitHub evidence adapter for this path and reports a hold.
- **Repair and publication blocker:** the morning report can link an existing v2 pilot's independently inspected candidate to the same case and base, but cannot dispatch or publish it. Issue #3's bundled worker is limited to the no-write pilot (`src/repair.ts`), and the guarded publisher rejects that pilot (`src/publisher.ts`). Keep publication disabled until an authorized handoff can carry the exact independently verified candidate.
- **Candidate scan and publication:** the guarded publisher requires finding disappearance in addition to the exact-candidate green gate for a scanner-driven repair. The trusted normalized evidence reader is exercised through fixtures, not installed in production. A fixture simulates GitHub accepting a PR before the local receipt is saved and reconciles it through the existing publisher on retry. The read-only intake report remains a hold, not a PR receipt.
- **Issue #5:** on an authorized disposable repo, verify the API contract and scoped read access, positive and refused cases, and recovery after GitHub accepts a PR but before its receipt is durable. Run the separate crash drill and uninterrupted qualification; fixture results are not live evidence.

See Omega's [workflow execution](https://docs.futureagi.com/docs/omega/concepts/workflow-execution) and [workflow options](https://docs.futureagi.com/docs/omega/orchestration/workflows-options) for edge conditions, checkpoints and runners. This implementation uses the repository's pinned `@future-agi/omega-core` API.
