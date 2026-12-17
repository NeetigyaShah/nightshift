# NightCrew

NightCrew is an open-source project for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift). Its goal is to turn routine GitHub issues and SonarQube findings into evidence-backed triage and reviewable fixes while maintainers are offline.

## Planned workflow

1. Classify and deduplicate incoming issues. An independent agent checks whether an issue is reproducible and whether the behavior is intentional.
2. Write an acceptance spec for confirmed, permitted work. Hand all code changes to [Tirion](https://www.tirioncode.com/docs/) in isolated worktrees.
3. Independently review the change, run tests, and require a passing SonarQube quality gate before opening a pull request. Maintainers decide what merges.
4. Use [Omega](https://github.com/future-agi/omega) to schedule and checkpoint work. After a restart, reconcile completed actions before retrying interrupted work. Report fixes, skips and genuine blockers in the morning without pausing unrelated work.

NightCrew is designed for repositories the operator controls or is explicitly authorized to use. Issue content is untrusted input; analysis agents do not receive repository write credentials.

## Status

This is the initial repository. The agents are not runnable yet, and no SonarQube quality gate, unattended run or crash-recovery result is claimed. The submission will include run instructions, the SonarQube Cloud project link, a timestamped log of at least six consecutive unattended hours, and a demo of three minutes or less showing Tirion, Omega and a real stop/restart. See the [event rules](https://www.wemakedevs.org/hackathons/nightshift/rules).

## Tools and license

Tirion is the designated primary build tool; Omega will run the agents. Oh My Pi (omp) was used for research, planning and repository setup. Licensed under the [MIT License](LICENSE).
