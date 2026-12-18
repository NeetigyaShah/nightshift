# Glossary

Plain-language map of the tools and roles. Read this first if Tirion, Omega or Sonar are new.

## Tools

| Name | Role | Used for |
|---|---|---|
| **Tirion** | The mandatory build tool for the hackathon. | Writes all code changes in a confined session; see [tirion.md](tirion.md). |
| **Omega** | Agent orchestration framework. | Runs the crew as a durable graph with checkpoints and recovery. |
| **OMP** | The coding assistant that plans, reviews and tests. | Never replaces Tirion as the builder. |
| **SonarQube Cloud** | Quality gate. | Checks the code a PR changes. Never weakened. Project `NeetigyaShah_nightshift`. |
| **Vortex** | Tirion's link to SonarQube. | Not entitled yet; ask the organizers. It is not the quality-gate result. |
| **GitHub** | Where the crew reads issues and publishes labels, replies and PRs. | The only external write surface. |

## Crew roles

| Role | Does | Must prove |
|---|---|---|
| **Detective** | Investigates an issue and identifies duplicates and history. | The cited evidence. |
| **Investigator** | Independently reproduces and finds the root cause. | A reproduction or a reasoned refusal. |
| **Engineer** | Uses Tirion to write the fix. | Tests that fail before and pass after. |
| **Inspector** | Independently tests and reviews the fix. | The result without trusting the Engineer. |

Issue #1 delivers Detective and Investigator only. Repair and inspection arrive in #3.

## Words used in the docs

- **Slice:** one feature or module built end to end, from input to a visible result.
- **Acceptance A / B:** the live runs in #5 and #10, which carry the proofs deferred from per-feature PRs.
- **Held / rejected effect:** a GitHub write that was ambiguous (reconcile, never resend) or definitely refused (retry later). See [triage.md](triage.md).
- **Operator configuration:** values written by a maintainer (for example `stateDir`). Never model output or issue text.
