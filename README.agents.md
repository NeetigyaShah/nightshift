# NightCrew agents: what each one does

NightCrew has two distinct paths. **The read-only config-triage command runs two Omega model agents.** The single-issue repair pilot is a separate Omega workflow with repair and verification stages; it has not been demonstrated against a live GitHub issue. The publisher is a guarded integration, not a model agent with permission to write to GitHub.

## What runs today: read-only config triage

```text
Desired + actual snapshot → rule-based comparison → Detective → SQLite checkpoint
                                                                    ↓
                                 Human handover ← Investigator ← saved evidence + note
```

| Step | Receives | Does and returns |
| --- | --- | --- |
| **Config comparison** (not an agent) | A JSON snapshot with `desired` and `actual` objects | Compares the objects deterministically. The triage command requires exactly one difference. For the bundled sample it reports `/service/retries`: expected `3`, actual `1`. The model does not decide whether drift exists. |
| **Detective** | The finding and matching excerpts from the repo Markdown files selected with `--doc` | Makes the first model call through Omega. Explains a possible impact using exact quotes from the excerpts, or returns `impact unknown` if the docs don't explain the consequence. Omega saves the result before Investigator starts. |
| **Investigator** | The original finding, the same excerpts, and Detective's saved note | Makes a separate model call through Omega. Checks Detective's claims against the excerpts and keeps only what the evidence supports. The final handover shows the snapshot finding, the impact or `impact unknown`, and any citations as `file:line` with a quote. |

Neither model step has tools. The command doesn't contact GitHub, run Tirion, change configuration or code, or open a pull request. It sends the selected excerpts and finding to the model endpoint you configure for NightCrew. It stops if that configuration is missing; it doesn't substitute a canned AI result. Citation checks verify the source and exact quote, not whether the interpretation is correct, so the handover is for human review.

### Try both examples and see the handoff

Set up the project's model using the [main README](README.md#configure-a-model-for-nightcrew). Then run from the repo root in PowerShell:

```powershell
$snapshot = (Resolve-Path 'examples/config-triage/snapshot.json').Path
$known = Join-Path $env:TEMP ('nightcrew-known-' + [guid]::NewGuid().ToString('N'))
$doc = 'examples/config-triage/retry-behavior.md'

# Stop normally after Detective is saved, then start a new process to run Investigator only.
npm run nightcrew -- local-triage --snapshot $snapshot --state-dir $known --doc $doc --pause-after-detective
npm run nightcrew -- local-triage --snapshot $snapshot --state-dir $known --doc $doc

# Same finding, but the schema-only doc doesn't explain the impact.
$unknown = Join-Path $env:TEMP ('nightcrew-unknown-' + [guid]::NewGuid().ToString('N'))
npm run nightcrew -- local-triage --snapshot $snapshot --state-dir $unknown --doc 'examples/config-triage/retry-schema.md'
```

The first command records Detective as completed and Investigator as next. The second logs `local-triage.resumed` and runs only Investigator. Running it again returns the saved note without another model call. The behavior doc explains why fewer retries can leave fewer chances to recover from a transient failure; the schema-only doc should produce `impact unknown`. These examples describe a sample service, not an observed production incident. Keep the same snapshot path, doc arguments, and state directory when resuming; SQLite checkpoints and UTC step logs are under `model-triage-v2/` in that state directory.

## What the five maintenance roles do in the broader workflow

| Role | Responsibility | Current status |
| --- | --- | --- |
| **Detective** | Gathers issue and repository history for authorized repositories. Related reports and merged fixes are leads for duplicate and already-fixed decisions, not proof on their own. | The local config-triage agent is implemented. The single-issue pilot has a separate history-gathering step; live GitHub intake has not been demonstrated for that pilot. |
| **Investigator** | Reproduces an eligible bug at a pinned Git commit and records the observed failure, root cause, and acceptance criteria before repair. | The local config-triage agent checks evidence and writes a handover; it does not reproduce a runtime bug. The pilot's reproduction and assessment path requires a trusted isolated Linux worker. |
| **Engineer** | Invokes Tirion to make a focused fix and regression test in an isolated Git checkout, then records the candidate commit and Vortex evidence for its patch. | The stage and evidence checks are wired. The bundled broker blocks model execution until confined Tirion access and Vortex readiness are proven. |
| **Inspector** | Independently checks the exact candidate in a fresh checkout: regression test, configured checks, Git diff and scope, code review, and browser assertions for affected UI routes. | The pilot returns actionable rejections for correction, up to three repair attempts total. Routing is tested with fixtures; a live repair and browser verification have not been demonstrated. |
| **Publisher** | In a separately enabled publishing workflow, requires independent verification and a real passing SonarQube quality gate for the exact candidate commit before opening or reusing a PR. Never merges. | Not invoked by config triage or the read-only pilot. Vortex evidence is not a SonarQube project quality gate. No live publication has been demonstrated. |

Local tests cover the Omega handoff, SQLite recovery, citation handling, and fail-closed paths using test fixtures. They do not prove live model quality, an end-to-end Tirion repair, a real SonarQube gate, or PR publication. See [the main README](README.md#single-issue-pilot-no-remote-writes) for pilot prerequisites.
