# NightCrew

NightCrew is an open-source project for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift). It turns routine maintenance signals into evidence-backed triage and reviewable fixes for repositories the operator owns or is explicitly authorized to use.

## Issue triage and labeling (#1)

The standalone `triage` mode reads only issues for one explicitly authorized repository. It runs separate Detective and Investigator stages and reports corroborated decisions, abstentions, and publication receipts. Write access is off by default. This mode cannot repair code, close issues, or create branches or PRs. See the [triage operator contract](docs/triage.md#operator-setup-and-first-run) for the config example, App and worker requirements, and first-run commands. The local integration fixtures do not qualify a live release.

## Legacy workflow and current policy

Outside `triage` mode, nine supported intake types share one graph: `issue`, `sonar`, `dependency`, `flaky`, `incident`, `docs`, `pull-request`, `alert`, and `config`. Independent assessment classifies, deduplicates, and reproduces observations before any permitted repair. Confirmed duplicates and already-fixed reports need validated same-repository references, not another patch. Intentional behavior, uncertainty, and insufficient evidence stay report-only.

[Tirion](https://www.tirioncode.com/docs/) is the primary build tool and authors repairs in isolated worktrees; [Omega](https://github.com/future-agi/omega) runs the graph and concurrent independent cases. Persisted case/check receipts and reports provide the runtime trail and support restart reconciliation. See the [architecture design](.agents/skills/nightcrew/references/framework-integration.md) for lanes, fencing, recovery, and publication rules, and the [event rules](https://www.wemakedevs.org/hackathons/nightshift/rules).

The CLI exists. Tests have been authored; this README does not assert that they passed or that live end-to-end publication has been demonstrated. The public [Sonar project](https://sonarcloud.io/project/overview?id=NeetigyaShah_nightshift) is available, but its existence is not a passing candidate quality gate. Readiness now uses the maintained Tirion CLI status adapter; actual live Vortex entitlement is still absent here, so publication remains blocked until provisioned.

## Setup: core no-network config drift first

Use Node **>=22.18**, then install from the NightCrew checkout:

```text
npm ci
```

Keep operator configuration, state, feeds, credentials, and `repair-policy.json` **outside the target repository**. Use your own authorized checkout's absolute path; the following Unix paths are placeholders to replace. On Windows use absolute paths with forward slashes or JSON-escaped backslashes. Never commit credentials or put them in feeds or logs.

`stateDir` and `--state-dir` are now **relative names** under `~/.nightcrew-state` or the pre-existing private absolute directory in `NIGHTCREW_STATE_ROOT`. Use letters, numbers, hyphens and underscores; start each segment with a letter or number. Keep the root private (0700 on Linux, private ACLs on Windows). To reuse existing state, stop the runner, select its private parent as the root and use its directory name as the selector. Preserve the databases, receipts and logs together; starting with empty state can repeat work.

Create an external snapshot file, for example `/absolute/operator/config-snapshot.json`, containing two nested desired/actual objects:

```json
{"desired":{"service":{"retries":3}},"actual":{"service":{"retries":1}}}
```

Create an external config file (`FILE`) like this:

```json
{
  "stateDir": "nightcrew-state",
  "repos": [{
    "slug": "YOUR_OWNER/YOUR_REPO",
    "path": "/absolute/path/to/your/checkout",
    "defaultBranch": "main",
    "enabled": ["config"],
    "feeds": {"config": "/absolute/operator/config-snapshot.json"},
    "allowedPaths": ["src/", "test/", "README.md"],
    "allowPrRepairs": false,
    "closeDuplicates": false
  }],
  "intervalMs": 60000,
  "concurrency": 1,
  "publish": false
}
```

Run discovery and inspect persisted results:

```text
npm run nightcrew -- run --config FILE --once
npm run nightcrew -- report --config FILE
```

This core config-only scenario needs no network reads or configured agents/commands. Nested differences yield sanitized path evidence, not raw values or production configuration changes; matching snapshots yield no candidate. Discovery is not repair authorization. `nightcrew.example.json` starts with `enabled: []`; toggle it to `["config"]` and add the external feed for this exercise. Empty `enabled` disables intake; omitting it enables default/configured sources that may read the network. `publish: false` blocks publisher effects, not commands or agents you later configure.

## Read-only Windows walkthrough: config drift with two model calls

`local-triage` reuses the rule-based snapshot comparison. It takes **one observed difference** and includes non-sensitive numeric or boolean values (for example, `expected 3, actual 1`). Snapshot strings and values under sensitive keys are not sent. Detective explains possible impact using selected local docs. Investigator receives the same finding and excerpts plus the saved Detective note in a separate Omega model call and writes the human handover. Citations are checked against the supplied sources and exact quotes; a claim with no valid citations is reported as `impact unknown`. Citation checks verify provenance, not interpretation, so a human should still review the quoted text.

The only network destination is your explicitly configured model endpoint. There is no GitHub, Tirion, repair, or SonarQube action. Only pass `--doc` for repository-relative UTF-8 Markdown you are authorized to send to that provider. The extractor uses bounded excerpts from lines mentioning the dotted setting or JSON Pointer. It does not scan the entire repository. Keep credentials and private material out of docs and snapshots. The external state directory contains the supplied excerpts and model output in SQLite; keep it private. Run logs contain step metadata, not prompts, provider responses, or API keys.

### Configure a model for NightCrew

Use Node 22.18+ and the installed npm dependencies. NightCrew does not use a Tirion/Omega chat sign-in or automatically load `.env`. Set the project-specific variables in the PowerShell session that runs NightCrew. Supply a text model that supports the OpenAI-compatible Chat Completions API and follows JSON output instructions. For example, if your OpenAI project has access to `gpt-4.1-mini`:

```powershell
$env:NIGHTCREW_MODEL_BASE_URL = 'https://api.openai.com/v1'
$env:NIGHTCREW_MODEL_ID = 'gpt-4.1-mini'
$key = Read-Host 'OpenAI project API key' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($key)
try { Set-Item -Path Env:NIGHTCREW_MODEL_API_KEY -Value ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr); $key.Dispose() }
```

For another provider, use its HTTPS API base URL (omit `/chat/completions`), model ID, and API key. A loopback server serving a real local model can use HTTP and does not require a key. If no model is configured, the command exits with an explicit message; it does not substitute a canned result. When finished, clear the session key with `Remove-Item Env:NIGHTCREW_MODEL_API_KEY`.

### Example 1: docs explain the impact; stop and resume

From the NightCrew checkout in PowerShell, use the bundled sample (or substitute `E:\config-snapshot.json`):

```powershell
$snapshot = (Resolve-Path 'examples/config-triage/snapshot.json').Path
$known = 'nightcrew-known-' + [guid]::NewGuid().ToString('N')
$doc = 'examples/config-triage/retry-behavior.md'
npm run nightcrew -- local-triage --snapshot $snapshot --state-dir $known --doc $doc --pause-after-detective
npm run nightcrew -- local-triage --snapshot $snapshot --state-dir $known --doc $doc
```

The first command exits after SQLite saves Detective with `completed: ["input", "detective"]` and `next: ["investigator"]`. The second process resumes only Investigator with the frozen inputs. Run it again to read the saved note without another model call. After an abrupt kill, an unfinished step can rerun after lease expiry (up to 30 seconds). Keep the same arguments to resume: local sessions use `.local-triage/<SHA-256 of the UTF-8 session name>/` under the operator root, separate from live state.

### Example 2: docs do not explain the impact

Use a fresh state directory and select the schema-only document instead of the behavior document:

```powershell
$snapshot = (Resolve-Path 'examples/config-triage/snapshot.json').Path
$unknown = 'nightcrew-unknown-' + [guid]::NewGuid().ToString('N')
npm run nightcrew -- local-triage --snapshot $snapshot --state-dir $unknown --doc 'examples/config-triage/retry-schema.md'
```

The snapshot still establishes `expected 3, actual 1`. The document describes the setting's type and default but not its behavior, so the expected handover is `impact unknown`. These are sample service docs, not observations from a deployed system.

## Single-issue pilot (no remote writes)

For an operator-approved handoff instead of a worker run, see [Record one Tirion Build return with Omega](docs/issue-3-manual-handoff.md). This offline route accepts only the documented empty-list CLI case. It can record a human's evidence; it cannot verify or publish a fix.

Run `npm run check` and `npm test` on Node 22.18+ on Windows or Linux. Those tests exercise the real Omega graph and SQLite stores with local test ports; they do not prove GitHub, Tirion, Vortex, or the SonarQube quality gate.

For a live pilot, select **one ordinary reproducible functional bug** in a repository the operator has authorized. Add `"pilot": {"repo":"OWNER/REPO","issue":123}` to an external config with `"publish":false`. The selected repository must be in `repos`, have `issue` enabled (or omit `enabled`), and have an explicit `sonarProject`. Configure the absolute trusted `tirion` executable, operator-owned `repair-policy.json`, pinned base, allowed paths, and independent scenario harness. Use the same scenario for the failing baseline and candidate; include Playwright assertions for affected UI routes. The pilot cannot push branches, comment on issues, or open a PR. `npm run nightcrew -- run --config FILE --once` runs one pass; `npm run nightcrew -- report --config FILE` reads the [selected pilot case](docs/issue-3-pilot-report.md), including saved attempts, inspection, handover and recovery. A recorded local inspector outcome is not live verification or a passing Sonar gate.

Live repair requires Linux, GitHub read access, and an operator-provisioned broker that enforces worker isolation. The bundled broker **does not** provide an authenticated confined model transport or a Vortex analysis receipt. It refuses pilot preflight rather than falling back to running Tirion outside confinement. A trusted `nightcrew-v1` broker must prove the actual isolated model and Vortex capabilities for the configured project before admitting work. The `preflight` reply's `result` includes `modelTransport: "ready"`, `vortex: "ready"`, and `vortexProject` only when verified. The build result must include independently collected `vortex` evidence (project, `status: "passed"`, and `diffSha256` for the analyzed patch). The digest is over the UTF-8 output of `git diff --binary --full-index --no-ext-diff --no-textconv --no-renames BASE CANDIDATE --`, including the regression test. An agent's claim of success is not that receipt. Vortex is not the SonarQube project quality gate. Operator credentials are provisioned outside the checkout; `.env.example` lists existing process settings without secrets.

Pilot state stays in the external `stateDir`. The SQLite queue, case outputs, and graph checkpoints must be kept together. Step events go to UTC JSONL files in `stateDir/runs/`. Restart with the same config and state after the previous process stops and its leases expire. A completed stage is reused; an interrupted stage can run again. If a repair lock, worker session, or candidate is ambiguous, reconcile it out of band before a new attempt; do not delete state or kill an unknown process to bypass fencing. A settled pilot will not re-admit an edited version of the same issue in that state directory. Use a fresh external state directory only for an intentionally new pilot run. The pilot is not a production overnight deployment.

## Intake and repair boundaries

- **Issues and Sonar:** GitHub reads require installed `git`/`gh` and pre-provisioned read access. Sonar requires `sonarProject`, a trusted HTTPS `sonarUrl`, and protected process authentication. Treat all incoming content as untrusted; analysis agents receive no repository write credentials.
- **Dependencies:** Dependabot intake is read-only; a dependency observation does not authorize changing or merging its PR.
- **Flaky checks:** configure `flake`; repeated mixed outcomes require independent reproduction before repair.
- **Incidents and alerts:** `feeds.incident` and `feeds.alert` are operator-owned absolute JSONL files. Each record has `{repo,service,key,timestamp,title,detail?}`; `repo` identifies the authorized repository.
- **Docs:** assess documentation after default-branch merges that change referenced code. This is an observation, not proof of drift; uncertain behavior changes remain report-only.
- **Pull requests:** repair is separately opt-in through `allowPrRepairs`, same-repository only, with a separate bot candidate—never a push to a human's head.
- **Config:** compare external desired/actual snapshots; never change production configuration.

Only independently confirmed, reproducible, unintentional behavior within approved paths is eligible for repair. Keep trusted repair policy in an external `repair-policy.json`, not repository-controlled content. Commands use `{file,args,timeoutMs?}`; browser configuration uses `{command,routes}`, with `uiPaths` identifying UI scope. Use trusted operator-owned executables and never interpolate issue text into commands. UI repairs require real assertions on the **affected routes**, not merely opening a browser or checking an unrelated page; retain sanitized browser evidence.

## Publication gates and evidence

No PR mutation is permitted until readiness, explicit repository authorization, a scoped GitHub App installation token, valid fenced ownership, independent reproduction/review, and configured checks are satisfied. Use a **separate Linux worker sandbox** for real repair execution. Real publication also requires event **Vortex** entitlement/status verification and a **pinned branch scan**: exact candidate/project/branch Sonar task and analysis evidence with a passing quality gate, bound to distinct base/candidate SHAs and a clean scoped candidate. Missing, stale, or uncertain proof blocks publication; a draft PR is not a workaround. Humans decide and perform merges; NightCrew does not merge human PRs or change production configuration.

Provision an absolute operator-owned `tirion` executable and `scan.file` outside every target checkout, plus protected `GH_TOKEN`, `NIGHTCREW_GITHUB_BOT_LOGIN`, and `SONAR_TOKEN`. Readiness runs only `tirion --cd <authorized-target> vortex status --json`, from the utility user's home with a restricted environment, bounded output and a timeout; nonzero, disabled, malformed or wrong-project status blocks publication. Protected saved status must identify the configured `sonarProject`; when ready saved status omits identity, a second status call explicitly binds `TIRION_VORTEX_PROJECT` and maps `SONAR_TOKEN` to `TIRION_VORTEX_TOKEN` only inside the trusted executable. Cloud uses EU/US according to `sonarUrl` and requires protected `TIRION_VORTEX_ORGANIZATION`; Server uses the configured HTTPS URL. No credentials or raw status output are logged or passed to child models. This preflight does not replace the candidate quality gate.

Provision and demonstrate those capabilities before enabling publication. For continuous operation, omit `--once` only after deployment readiness is established. Capture authentic stdout/stderr, revision, sanitized configuration, process exits, case/check receipts, browser evidence where applicable, and restart/recovery results outside the checkout. Reports summarize persisted evidence; they do not substitute for a real run. Do not fabricate artifacts or claim unperformed verification.

## Tools and license

Tirion is the designated primary build tool; Omega is the graph runtime. Oh My Pi (OMP) performed research, coordination, planning, and repository setup. Licensed under the [MIT License](LICENSE).
