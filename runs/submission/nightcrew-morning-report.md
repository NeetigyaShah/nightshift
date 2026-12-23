# NightCrew morning report · Prettier fork

**One tested fix is waiting for SonarQube. Nothing was merged.**

[Review draft PR #27](https://github.com/NeetigyaShah/prettier/pull/27) · [Read the 199-event run log](nightcrew-5h13m-observed.redacted.jsonl)

## What needs your attention

[Issue #5](https://github.com/NeetigyaShah/prettier/issues/5) reported that formatting a TypeScript intersection type twice could produce two different results. The new regression test reproduced the bug on the original code and passed on the fix. The full suite passed, and a separate Tirion review approved the change.

NightCrew opened the draft at 06:53 UTC. **No SonarQube result arrived for the draft during the run.** Check that the SonarQube GitHub App can access the fork and look for the PR in Background Tasks. Keep the PR in draft until the gate passes on [the exact commit](https://github.com/NeetigyaShah/prettier/commit/62a7761bad494afd5e7081f497fd566950b831fa).

## Where the 26 cases ended up

| Status at shutdown | Cases |
| --- | ---: |
| Held for human review | 14 |
| Reported without a fix | 11 |
| Draft waiting for SonarQube | 1 |
| Ready for review | 0 |

Eight cases came from the previous run. NightCrew triaged 18 more: 13 were classified as fixable and five received labels only. It picked up issue #5 on attempt two without repeating triage. This shows recovery from saved case state, not a hard-crash test.

## What went wrong

Two workers started 50 repair attempts, including retries. Eleven candidate regression checks failed, four full-suite runs failed and two patches were rejected in independent review. These are check outcomes, not counts of distinct issues.

The last recorded issue activity was at 08:48 UTC. No further work was logged before shutdown, so the log cannot establish what happened during that gap.

**23 December 2026 · 06:40:41–11:53:42 UTC · 5h 13m 1s.** The run ended with `stopped`, short of the six-hour requirement. The log does not identify who or what stopped it.
