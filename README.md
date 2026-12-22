# NightCrew

NightCrew is an open-source project for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift). It turns routine maintenance signals into evidence-backed triage and reviewable fixes for repositories the operator owns or is explicitly authorized to use.

## Start with one command

Point NightCrew at a fork you own. It works through that fork's issues and opens tested draft pull requests.

**Windows** (PowerShell, in this folder; it sets up Ubuntu in WSL when missing):

```powershell
powershell -ExecutionPolicy Bypass -File start.ps1 OWNER/REPO
```

**Ubuntu 24.04 or WSL** (in the Linux home folder, not `/mnt`):

```bash
bash start.sh OWNER/REPO
```

Leave out `OWNER/REPO` to choose from a list of your forks. The first run installs the tools and asks for:

1. **GitHub:** a fine-grained token for only that fork, typed at a hidden prompt. Permissions: Contents, Issues and Pull requests read/write. Your token must not include Workflows or Administration.
2. **Tirion:** if your saved sign-in works, setup skips this step. Otherwise press **Enter** (`link`) to copy the subscription sign-in link into any browser on this computer, including a Windows browser when running in WSL. Type `open` to let Tirion try your default browser instead, or `device` for a ChatGPT code you can use on another device. Choose your provider and model in Tirion. Keep the terminal open and the link or code private. If the browser fails, retry with `link`. API-key providers use Tirion's own key prompt.
3. **SonarQube Cloud:** a token, typed at a hidden prompt, and the project for the fork. Create the project at [sonarcloud.io/projects/create](https://sonarcloud.io/projects/create) with automatic analysis on. Vortex is used when the account has it.
4. **Issues:** how many recent issues to copy from the original project into your fork.

Then it runs for six hours. Run the same command again to continue after a stop or a restart; answers are remembered in `~/.config/nightcrew`, readable only by you.

| Option | Effect |
|---|---|
| `--status` | Show each issue and its pull request |
| `--hours 8` | Run for another length of time (default 6) |
| `--parallel 3` | Work on up to 6 issues at once (default 2) |
| `--issues 50` | Copy up to 50 more issues first |
| `--change` | Enter the token, fork and SonarQube project again |

For each issue NightCrew labels it, links a likely duplicate, or fixes it. A fix is published only when a new test fails on the original code and passes with the change, the full test suite passes, and a separate Tirion session approves the diff. If the original suite already fails in the sandbox, the pull request says so. The pull request stays a draft until SonarQube passes; SonarQube findings go back to Tirion for up to two more rounds. NightCrew never merges, never force-pushes and never writes to the original project.

- Only issues opened by the token's owner are worked on. Add the label `nightcrew: hold` to keep one out.
- Repository tests run without network access, your home folder or saved credentials. Changes to dependencies, lock files, configuration, CI files and dotfiles are refused.
- Install and test commands are found automatically for Node.js repositories (npm, Yarn, pnpm; Jest, Vitest or `npm test`). For anything else, add `"commands": { "install": [...], "test": [...], "suite": [...] }` to `settings.json` in `~/.local/share/nightcrew/forks/OWNER--REPO/`. The changed test folders are added to the end of `test`.
- Every run writes a timed log to `state/runs` in the same folder.

## Isolated triage worker (labels only)

Needs Ubuntu 24.04 or newer, or WSL2 Ubuntu with systemd. You also need a fine-grained GitHub token for **your fork only** and an HTTPS Chat Completions model with its key. Clone inside the Linux home folder, not under `/mnt`, then run one command:

```bash
bash scripts/setup-linux.sh --model-url https://HOST/v1/chat/completions --model MODEL_ID
```

It asks for the token and the model key without displaying them, installs the tools, builds the isolated worker, checks the token and fork, creates missing labels in the fork, and asks the model one real test question. Labels and replies stay off. It ends by printing the commands that copy issues into the fork, start triage and show the report. It can be run again safely. Repairs and pull requests need the separate [repair worker and Vortex verifier](#provision-the-bundled-linux-repair-worker), which this script does not install.

- Token permissions, limited to that one fork: Contents, Issues and Pull requests read/write; Commit statuses, Actions and Dependabot alerts read. Do not grant Workflows or Administration. NightCrew acts under your name, so protect `main` with a branch rule.
- `targets/prettier.json` selects the fork, its source, the pinned evidence and the label policy. Add another reviewed file there and pass `--target NAME` for another fork.
- `scripts/import-issues.ts` previews by default. With `--apply` it copies issues into your fork, records their origin and disables mentions and links that would notify people upstream. It never writes to the source.
- Private files stay in `~/.config/nightcrew`. Carry the token to another machine separately; never commit it.

## Issue triage and labeling (#1)

The standalone `triage` mode reads only issues for one explicitly authorized repository. It runs separate Detective and Investigator stages and reports corroborated decisions, abstentions, and publication receipts. Write access is off by default. This mode cannot repair code, close issues, or create branches or PRs. See the [triage operator contract](docs/triage.md#operator-setup-and-first-run) for the config example, App and worker requirements, and first-run commands. The local integration fixtures do not qualify a live release.

## Bounded fleet

`node src/cli.ts fleet-shift` opts into a Linux-only, six-hour dispatch window for **one authorized fork**. This is not automatic upstream discovery. Select legitimate issues on the fork; forks do not inherit upstream issues. Configure the [serial case prerequisites](docs/README.md) for each reviewed issue, including the separate publisher, scoped Apps, worker, unchanged Sonar gate and Vortex. Use one protected state root and one coordinator; do not point another deployment or standalone workflow at the same work. An exhausted queue exits early and is not qualifying evidence.

Under `NIGHTCREW_STATE_ROOT`, supply `fleet-config/fleet.json` with `version: 1`, `repo` (owner/name), `branch` (default branch), `limit` (1–25 active), `workers` (1–25 provider slots), `memoryMiB` (per worker), and an ordered `cases` array. Each case needs a unique lowercase `key`, positive `issue` number, pinned commit `base`, reviewed `cause` digest, `paths` covering its entire repair scope and `resources` including `sonar:<finding id>` and any shared dependencies. A shared cause, file, directory tree or resource serializes cases. Declare indirect dependencies explicitly: disjoint filenames cannot prove behavioral independence.

For each key put `triage.json`, `pilot.json`, `sonar.json` and `publisher.json` in `fleet-config/<key>/`, using `fleet-jobs/<key>` as the state selector. Keep the repair policy, cause receipt and remediation policy in that private job directory. Never put keys or raw evidence in the checkout. Maintain an isolated checkout and worktrees per job. Approval files are pinned; don't edit them during a shift. Every approval is pinned to one base commit: when any PR merges, each case not yet published becomes `stale-base` and needs a fresh review under a new key. Overlapping cases therefore run one at a time across reviews, not back to back in one unattended shift. Merge after the shift, not during it. Never remove a live reservation to bypass a hold.

The worker count also respects available CPUs and free memory. Published PRs consume lifecycle slots, not continuous workers. `node src/cli.ts fleet-report` shows durable state, last UTC transition, case ID, pinned base, retry time and PR pins. `held` and `retry` retain scope; reconcile uncertain writes before taking action. Even a mergeable PR waits for a human. This command never merges, force-pushes or writes the default branch. For private history, use `case-history --config` with the job's pilot plan. Only reviewed, redacted evidence belongs in a submission.

### Timestamped work log

Provision `NIGHTCREW_TRIAGE_APP_KEY`, `NIGHTCREW_HISTORY_APP_KEY`, `NIGHTCREW_TRIAGE_WORKER_TOKEN`, `NIGHTCREW_GITHUB_BOT_LOGIN`, `GH_TOKEN` and `SONAR_TOKEN` privately, never in Git. With a [personal token](docs/triage.md#personal-token-instead-of-an-app), set `NIGHTCREW_GITHUB_USER_LOGIN` instead of the bot login and omit both App keys. App installation tokens in `GH_TOKEN` expire after one hour, so a six-hour App run needs a token that outlives it. The fleet is deliberately fork-only; other modes support separately authorized personal repositories. Use a clean release checkout and a trusted clock. Each `fleet-shift` process prints its own `shift.start` UUID, release and target. Its private journal under `fleet-control` records UTC, monotonic elapsed milliseconds, issue and base, triage, history admission or hold, Sonar linkage, repair, inspection, publication, review, retries and PR disposition. A repeated observation of an existing receipt is not another fix. Later cases that overlap an earlier one (same cause, files or resources) receive its settled PR reference, not private chats. If a log record cannot be written the work continues, and that run can no longer be exported.

After a real run, use `node src/cli.ts fleet-export --run RUN_UUID` with the UUID from `shift.start`. This writes a **review copy**, `runs/submission/nightcrew-RUN_UUID.jsonl`, once. It excludes prompts, log messages, checkout paths, credentials and arbitrary issue text. It refuses broken sequences, missing end markers, clock discrepancies, idle-only records, less than six hours or times outside the event. It cannot prove absence of human intervention. Follow the [qualification checklist](docs/qualification.md): independently compare stages and PRs to reality, review every field, and commit only the reviewed copy. Never concatenate sessions. A restart drill is separate; an interrupted trial starts from zero. No live shift or demo is implied by these instructions.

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

The first command exits after SQLite saves Detective with `completed: ["input", "detective"]` and `next: ["investigator"]`. The second process resumes only Investigator with the frozen inputs. Run it again to read the saved note without another model call. After an abrupt kill, an unfinished step can rerun after lease expiry (up to 30 seconds). Keep the same arguments to resume: local sessions are separate records in the private `.local-triage` database, separate from live state. Older per-folder demo sessions are left untouched; start a fresh demo session after upgrading.

### Example 2: docs do not explain the impact

Use a fresh state directory and select the schema-only document instead of the behavior document:

```powershell
$snapshot = (Resolve-Path 'examples/config-triage/snapshot.json').Path
$unknown = 'nightcrew-unknown-' + [guid]::NewGuid().ToString('N')
npm run nightcrew -- local-triage --snapshot $snapshot --state-dir $unknown --doc 'examples/config-triage/retry-schema.md'
```

The snapshot still establishes `expected 3, actual 1`. The document describes the setting's type and default but not its behavior, so the expected handover is `impact unknown`. These are sample service docs, not observations from a deployed system.

## Single-issue pilot (no remote writes)

For the separate [supervised handoff](docs/issue-3-manual-handoff.md), `pilot-handoff` records a human-supplied return for one bounded CLI case. It does not start a worker or count as successful verification. The [morning report](docs/issue-3-pilot-report.md) shows it separately from automated attempts.

This first slice covers ordinary non-UI repair evidence, not manual import or publication. Run `npm run check` and `npm test` on Node 22.24+ on Windows or Linux. The pilot fixture in `test/crew.test.ts` exercises a local seat-count API: the same assertion expects two open seats, observes three on the base, and observes two with the fixed implementation. It uses the real Omega graph, SQLite stores and scenario receipt validation, with test ports for worker and Vortex results. The fixture does not prove live GitHub, Tirion, confinement, Vortex or SonarQube readiness.

For a live pilot, select **one ordinary reproducible functional bug** in an authorized repository. Use a separate external config with `"pilot": {"repo":"OWNER/REPO","issue":123}` and `"publish":false`. The selected repo must be in `repos`, have `issue` enabled (or omit `enabled`), and have an explicit `sonarProject`. Configure the absolute trusted `tirion` executable and external, operator-owned `repair-policy.json` with a pinned base, bounded paths, and independent checks. Keep explicit UI/shared paths and real assertions for affected UI routes; the non-UI fixture does not substitute for them.

The approved `repro` and policy `regression` must match. Use a canonical Node executable under `/usr/` and exactly three arguments: an absolute, protected `.mjs` harness under `/usr/` outside the target and repair state, a short scenario ID, and the expected synthetic Boolean or bounded integer as a string. For example: `{"file":"/usr/bin/node","args":["/usr/local/lib/nightcrew/count-open-seats.mjs","count-open-seats","2"]}`. The operator supplies the harness separately; never load assertions or commands from the issue or candidate. The broker runs the same fingerprinted harness against the pinned base and a separate checkout of the exact candidate. The operator's broker must protect the harness, its dependencies and its receipt from the target process, not just set a working directory.

For the bundled worker the broker withholds the expected value. The protected harness receives only the scenario ID, runs the target in a separate child, and prints one observed JSON Boolean or integer from -999999 to 999999 with at most one trailing newline. Exit zero even for a mismatch. Nonzero exit or malformed output means measurement failed. The broker constructs the verdict and evidence reference; a passing base abstains.

Set `regressionTestPaths` in the repository policy to exact test files within `paths`. The first protected independent check must fail by assertion with only those changed tests applied to the base and pass the same scenario on the candidate. This check uses the normal check receipt, not the scalar repro protocol.

### Provision the bundled Linux repair worker

This worker is separate from the Issue #1 Ask-only service. It handles only the approved, non-UI pilot repository and issue: an ordinary functional CLI or API defect in a disposable, nonsecret test repository. Leave `publish` explicitly `false`. Provision GitHub read access for the control plane only. Do not provide the worker with publishing, production, or personal credentials.

1. Use a dedicated non-root Linux service account with local `/usr/bin/podman`, `/usr/bin/flock`, Git, Bubblewrap, seccomp, and delegated cgroup v2 CPU, memory and PID controllers. Keep the canonical external `stateDir`, Podman home and short Podman runtime directory (absolute, at most 40 bytes) private (`0700`), and outside the test checkout. Use an empty account-owned `$HOME/.config/containers/mounts.conf` in the configured Podman home. Disable implicit mounts, devices, secrets and unreviewed runtime configuration. Protect the broker, worker sources and runtime binaries. Use the existing `check` role and the protected, operator-approved offline harnesses; Tirion does not run them.
2. Build a **separate** reviewed image for the host architecture. Pin the base image digest and the checksum of the approved Linux Tirion binary. The image must have supported Node at `/usr/local/bin/node`, the binary at `/opt/repair/tirion`, an empty `/broker` mount point, and a reviewed `/opt/repair/user-settings.toml` with one Custom OpenAI-compatible Chat Completions profile, base URL `http://127.0.0.1:8765/v1`, no authentication, and the exact configured Build model (Ask uses it too). Include no other home or credentials and no hooks, plugins, MCP, fallbacks or runtime socket. Record the build inputs and immutable local `sha256:…` image ID; the broker never pulls a tag. Use a Tirion release with tool denial, ephemeral machine results, structured output and headless limits. A failed deployment probe is a blocker, not a reason to turn off a limit.
3. In the external `repair-policy.json`, use the bundled `src/broker.ts` and exactly one `repos` entry, with empty `uiPaths` and `routes`, no `browser`, an explicit `nonUiReason`, and a list of exact source/test files in `paths` (not directory prefixes). The broker supports regular UTF-8 replacements and new files under existing directories, not deletes, mode changes, config edits or dependency manifests. Keep the source fixture small: the worker supplies bounded tracked source text and case evidence rather than mounting a Git checkout. Add the top-level `repairWorker` object:

   | Field | Operator provision |
   | --- | --- |
   | `repo`, `issue`, `project` | Exact repository slug, numeric selected issue, and `sonarProject` |
   | `executable` | Same protected absolute Tirion path as `config.tirion`; model execution uses the approved binary inside the image |
   | `imageId`, `podmanHome`, `runtimeDir` | Immutable local image ID and canonical private directories described above |
   | `gatewayUrl`, `model`, `gatewayTokenFile` | Fixed HTTPS Chat Completions URL, exact model, and optional private, account-owned provider-only token file |
   | `vortexUrl`, `vortexTokenFile` | Fixed HTTPS address of a **trusted Vortex proof verifier** and private account-owned verifier token file |

   Never expose the gateway or verifier credential to Tirion. Limit service egress to the approved routes. Podman uses a private network namespace with loopback only. The image receives one read-only per-call socket mount to the host model broker, not the Podman socket, a source directory, or host home. The entrypoint runs as UID 0 **inside** the rootless user namespace, mapped to a nonzero host UID. Before running Tirion it verifies the actual UID and read/write/search access to its UID-owned `0700` tmpfs, alongside process security and cgroup ceilings. Ask and review get separate fresh, no-tool model sessions. Build returns a structured proposal; only the host broker can apply it, after independently checking exact paths, file types and the staged diff. Issue and model text never select tools, commands, routes, or credentials.

4. The proof route is a deployment dependency, **not a stock Tirion or Sonar endpoint shipped here**. Authenticate and authorize that verifier independently. It accepts the `nightcrew-vortex-proof-v1` POST with `action`, fresh `nonce`, `repo`, `issue`, `base`, and `project`. For `analyze` it also receives `patch` and `diffSha256`: the verifier must reconstruct/inspect the exact changed source at that base in the authorized Vortex project and refuse partial, skipped or failed analysis. Its JSON response must bind `protocol`, `nonce`, `repo`, `issue`, `base`, `project`, `status` (`ready` or `passed`), a `sha256:` `evidenceRef`, and for `analyze` the *actual analyzed* `diffSha256`. Readiness means genuine entitlement and project binding; an echo service, model output, standalone `vortex status`, or an unbound green analysis does not meet this contract. The patch digest is over the UTF-8 output of `git diff --binary --full-index --no-ext-diff --no-textconv --no-renames BASE CANDIDATE --`, including the regression test. NightCrew compares the staged and committed diffs independently. If the verifier cannot prove this binding, leave the worker blocked. Vortex is not the independent SonarQube quality gate.

No Linux image, real Vortex proof route, authorized target deployment or live run has been verified by this change. On the actual deployment, verify the effective namespaces, mounts, offline runner and egress restrictions, and interrupt an attempt to confirm container teardown and the durable replay behavior before letting it process real issue content.

### Read the v2 pilot handover

`npm run nightcrew -- run --config FILE --once` runs one pass; `npm run nightcrew -- report --config FILE` reads the selected `pilot` from durable state. The `nightcrew-issue-pilot-v2` handover retains the baseline and completed attempts with exact SHAs, disposition, outcome, reason and up to 24 sanitized verification evidence lines of 1,500 characters per attempt. Keep the failure diagnostic and non-UI rationale within that bound. Observations carry `id`, `expected`, `observed`, `outcome`, `sha`, the approved scenario `binding` and an opaque `evidenceRef`. Vortex’s separate `evidenceRef` identifies the analysis, not the input patch digest. Raw harness output is not included.

Synthetic seat-count examples (SHAs and evidence references abbreviated here; actual reports use full values):

| `status` / `outcome` | `baseline` | `attempts` |
| --- | --- | --- |
| `recorded` / `verified` | `count-open-seats` on base `aaaa…`: expected `"2"`, observed `"3"`, `assertion-failed` | Candidate `bbbb…`: `verified`, regression expected `"2"`, observed `"2"`, `passed`, evidence `sha256:cccc…`; evidence includes `Browser not applicable: this scenario exercises a non-UI seat-count API.` |
| `recorded` / `not-admitted` | Same scenario on base `aaaa…`: expected `"2"`, observed `"2"`, `passed` | `[]`; the passing base abstains |
| `blocked` / `fix-rejected` | Expected `"2"`, observed `"3"`, `assertion-failed` | Three completed `fix-rejected` attempts; for example attempt 3 at `dddd…` still observed `"3"`, `assertion-failed`, evidence `sha256:eeee…` |
| `blocked` / `infrastructure` | Omitted if the binding cannot be revalidated; otherwise a validated baseline may be present | `[]` if no inspection could be validated; if inspection completed with an infrastructure failure, its `infrastructure` disposition and sanitized evidence are retained. No correction is authorized. |

`recorded` alone does not mean the fix was verified. A correction receives the previous rejected SHA's validated scenario observation and sanitized inspector feedback, including after restart. Harness, pinned base or approval drift blocks the pilot before further work under the stale binding. The pilot cannot push branches, post comments or open a PR. Every pilot handover has `sonarQualityGate: "not-run"`, even when candidate-bound Vortex evidence is present.

Keep the SQLite queue, case outputs, graph checkpoints and private attempt journals together in the external `stateDir`. Restart with the same config, harness and state after the previous worker stops and its leases expire. The Linux lock is held by a live process; never delete lock files or kill unknown processes to bypass fencing. Reconcile worker identity and actual patch contents before reusing an interrupted attempt. A missing receipt, partial patch or mismatched digest is a hold, not permission to rebuild. Older in-flight checkpoints and changed bindings cannot advance as current proof. Use fresh external state only for an intentionally new pilot.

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

Tirion is the designated primary build tool; Omega is the graph runtime. Oh My Pi (OMP) assisted with research, coordination, planning, repository setup, implementation (including fleet scheduling and submission logging), testing and review. Preserve independent Tirion build evidence; this disclosure is not proof of primary use. Licensed under the [MIT License](LICENSE).
