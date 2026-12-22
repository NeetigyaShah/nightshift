# Qualification checklist

Use the [official event FAQ](https://www.wemakedevs.org/hackathons/nightshift/) and [rules](https://www.wemakedevs.org/hackathons/nightshift/rules). **Team policy:** each feature requires a working implementation, focused checks and the unchanged PR quality gate. Live target testing, recorded crash recovery and the continuous six-hour run occur together after feature 4 (#5), then after feature 8 (#10), not per feature. Plan backward from 23 December 2026, 23:59 IST. Do not claim readiness on partial evidence.

## Submission packet — deadline 23 December 2026, 23:59 IST

The [event checklist and FAQ](https://www.wemakedevs.org/hackathons/nightshift/#faq) and [official rules](https://www.wemakedevs.org/hackathons/nightshift/rules) require all of the following. Every teammate registers; use one team of at most four people. The code, agents and Sonar project must originate during the event. Do not submit employer material, staged demos or stitched logs.

| Submit | What to verify before submitting |
| --- | --- |
| [Public repository](https://github.com/NeetigyaShah/nightshift) | Created 17 December 2026 09:40 UTC; [MIT license](../LICENSE). Check the full history for secrets. Reproduce the README setup. Disclose all AI tools and retain evidence that Tirion really was primary and the agents ran on Omega. |
| [SonarQube Cloud](https://sonarcloud.io/project/overview?id=NeetigyaShah_nightshift) | On 22 December the [main gate](https://sonarcloud.io/api/qualitygates/project_status?projectKey=NeetigyaShah_nightshift&branch=main) was OK for [revision](https://sonarcloud.io/api/project_analyses/search?project=NeetigyaShah_nightshift&branch=main&ps=1) `8b7cc827db6723ad64a8dbcc86902a741f27df30`, analysis `f8374d15-9abf-4883-b786-f3a3030aa61b`. Recheck the actual final main revision and independently confirm the event gate was not changed. A green PR does not count. |
| Six-hour log | One continuous, unattended event-window session. Use the [timestamped work log](../README.md#timestamped-work-log), review it and commit that single file under `runs/submission/`. A new process starts a new clock. Do not submit fixtures, dry runs or a heartbeat as work. |
| Demo link | Three minutes maximum. Show Tirion building, Omega doing work, results and a separate mid-job stop/restart showing the saved step was not repeated. Verify the link logged out. Include the morning handover if competing for that bonus. |
| Feedback | At submission, describe what worked, what broke and what was missing for Tirion and Omega. Social links are only for the optional social prize. |

**Open:** no timed run was requested for this change. No live Linux host, credentials, Vortex, target permissions, recovery recording, video, registration, feedback or primary-tool proof is certified by the tests. Leave time after the shift for review, publication and the final gate. A six-hour window ending exactly at the deadline leaves no time to submit.

## Before a run

- Confirm registration for every participant, permission for a real non-employer target and an eligible public submission repository. Record a pinned release, target baseline and nonsecret policy identifiers. Check the license, reproducible README, primary Tirion development evidence and secondary tool disclosures.
- Verify a passing unchanged SonarQube main gate on real code. For repairs additionally require the protected worker, Vortex, independent tests, Git scope and exact-candidate Sonar analysis. Label-only runs have no repair candidate. No secrets in prompts, worktrees, logs, artifacts or commits.
- Check host uptime, disk, provider budget, GitHub permissions, authorized workloads, clock and redaction. A fork does not automatically carry upstream issues. Use legitimate permitted reports and document their origin. Never send the bot upstream to manufacture activity.

For #1, review the read-only warmup and one scoped live label/reply against the authorized GitHub timeline, including the accepted revision, bot identity, and attempted vs confirmed receipt. Capture redacted supervisor readiness and review of actual isolation on the deployed host; a passing fixture or protocol handshake alone is not that proof. No live target, App access, worker, or new Sonar main analysis has been verified by the integration work. These are open release gates, not inferred failures or passes.

## Two distinct observations

1. **Recovery drill:** stop the process during a real job and start a new process against the same durable state. Record proof that completed work was reused and remote effects were reconciled once. Include instructions for judges to repeat it.
2. **Continuous run:** start the crew and leave it alone for at least six consecutive hours during the event. No prompts, responses, manual retries or restarts. If interrupted, begin a new window. Use actual work, waits and outcomes with UTC timestamps; never join shorter sessions or submit synthetic activity. Preserve originals privately. Place reviewed, redacted logs under `runs/` in the submission repo.

For each issue link the revision, start/end UTC, duration, evidence, failure/refusal cases, counts verified against remote state, morning report, gate URL and recovery clip. Distinguish attempted from confirmed actions. The demo must be at most three minutes and show Tirion building, Omega running and recovery. Include feedback and all required project links. Submit once; optional social links only when pursuing that prize. Review evidence with both maintainers before publishing sensitive material.
