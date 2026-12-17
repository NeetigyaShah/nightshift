# NightCrew

NightCrew is an open-source project for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift). It turns routine maintenance signals into evidence-backed triage and reviewable fixes for repositories the operator owns or is explicitly authorized to use.

## Workflow and current policy

All nine supported intake types share one graph: `issue`, `sonar`, `dependency`, `flaky`, `incident`, `docs`, `pull-request`, `alert`, and `config`. Independent assessment classifies, deduplicates, and reproduces observations before any permitted repair. Confirmed duplicates and already-fixed reports need validated same-repository references, not another patch. Intentional behavior, uncertainty, and insufficient evidence stay report-only.

[Tirion](https://www.tirioncode.com/docs/) is the primary build tool and authors repairs in isolated worktrees; [Omega](https://github.com/future-agi/omega) runs the graph and concurrent independent cases. Persisted case/check receipts and reports provide the runtime trail and support restart reconciliation. See the [architecture design](.agents/skills/nightcrew/references/framework-integration.md) for lanes, fencing, recovery, and publication rules, and the [event rules](https://www.wemakedevs.org/hackathons/nightshift/rules).

The CLI exists. Tests have been authored; this README does not assert that they passed or that live end-to-end publication has been demonstrated. The public [Sonar project](https://sonarcloud.io/project/overview?id=NeetigyaShah_nightshift) is available, but its existence is not a passing candidate quality gate. Readiness now uses the maintained Tirion CLI status adapter; actual live Vortex entitlement is still absent here, so publication remains blocked until provisioned.

## Setup: core no-network config drift first

Use Node **>=22.18**, then install from the NightCrew checkout:

```text
npm ci
```

Keep operator configuration, state, feeds, credentials, and `repair-policy.json` **outside the target repository**. Use your own authorized checkout's absolute path; the following Unix paths are placeholders to replace. On Windows use absolute paths with forward slashes or JSON-escaped backslashes. Never commit credentials or put them in feeds or logs.

Create an external snapshot file, for example `/absolute/operator/config-snapshot.json`, containing two nested desired/actual objects:

```json
{"desired":{"service":{"retries":3}},"actual":{"service":{"retries":1}}}
```

Create an external config file (`FILE`) like this:

```json
{
  "stateDir": "/absolute/operator/nightcrew-state",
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
