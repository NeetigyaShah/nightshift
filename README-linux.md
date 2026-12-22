# Run NightCrew on Linux

Use [start.sh](start.sh) on **Ubuntu 24.04** to work on issues in one GitHub fork you own. The launcher installs the tools, checks your accounts, then runs in the foreground. It can create issues, labels, comments, branches and draft pull requests **as you**. It never merges.

> **Just checking the machine?** Use `bash start.sh --tools-only`. It installs software but stops before account setup or GitHub writes. `--issues 0` is **not** a dry run: it skips copying issues but still works on eligible issues already in the fork.

## 1. Get the branch

Use a normal Linux user with `sudo` access, not root. Work in your Linux home directory, not under `/mnt`. On a fresh Ubuntu machine without Git, run `sudo apt update && sudo apt install -y git` first.

```bash
cd ~
git clone --single-branch --branch feat/one-command-start https://github.com/NeetigyaShah/nightshift.git nightcrew-start
cd ~/nightcrew-start
```

Already cloned this branch? Stop any active run, then use `cd ~/nightcrew-start && git pull --ff-only` instead.

The launcher supports x86-64 and ARM64. It checks for Git, curl, xz, `flock` and Bubblewrap, installs Node.js 22.24.0 under your home directory, installs Tirion if missing, and installs NightCrew's dependencies. This path does not need Docker, Podman or a systemd service.

If Bubblewrap cannot start, the launcher uses `sudo` to install or replace `/etc/apparmor.d/bwrap` and reload that profile. Review this [system change](start.sh) before proceeding on a shared or managed machine. Use a dedicated account and a trusted fork: repository tests run offline in Bubblewrap, but dependency installation runs on the host.

## 2. Prepare your fork and accounts

1. **GitHub fork:** Open your fork, not the original project. Under **Settings → General → Features**, enable **Issues**. Use a non-archived fork owned by your personal account. Check its default branch and protect it against accidental writes.
2. **GitHub token:** [Create a fine-grained personal access token](https://github.com/settings/personal-access-tokens/new). Select your account as resource owner and **Only select repositories** → your fork. Give **Contents**, **Issues** and **Pull requests** read/write access. Keep Metadata read-only and allow Checks read access if offered. Do not grant Administration or Workflows. Use a short expiration.
3. **Tirion:** Have a supported subscription or provider API key ready. Sign in during setup as the Linux user who will run NightCrew. You do not need to copy a Windows Tirion profile.
4. **SonarQube Cloud:** [Import the fork](https://sonarcloud.io/projects/create), enable automatic analysis and note the organization and project **keys**, not the display names. [Generate a token](https://sonarcloud.io/account/security) with access to that project. These links are for the EU region; use [SonarQube US](https://sonarqube.us) for a US project. The project must be the fork's, not NightCrew's or the original project's.

Enter tokens only at the hidden prompts. Never put them in commands, a Git remote, screenshots, chat or the repository.

## 3. Start a small live run

From `~/nightcrew-start`, run the following **only if you own `NeetigyaShah/prettier`**. Otherwise replace that name with `YOUR-LOGIN/YOUR-FORK` or its GitHub URL.

```bash
bash start.sh NeetigyaShah/prettier --issues 1 --parallel 1 --hours 0.25
```

This copies up to **one new issue**, works on **one issue at a time** and schedules work for **15 minutes**. It does **not** limit the total number of issues processed. If you want to try just one issue, use a fork with no other eligible open issues. Active work can finish after the time limit.

Follow the five prompts and progress messages:

1. **GitHub:** Paste the token. Confirm the reported account and fork. If you omit the fork on first launch, choose from your forks or type `OWNER/REPO`. Later launches reuse the last fork.
2. **Tirion:** A working saved login skips this step. Otherwise choose a sign-in method below, then follow Tirion's provider and model prompts. Keep the terminal open. NightCrew asks the model a test question before continuing.
3. **SonarQube:** Enter the token, `eu` or `us`, organization key and project key. If setup cannot find the project, create it or correct the key. Skipping saves that choice; use `--change` to connect later. Skipping does not disable GitHub writes.
4. **Code:** NightCrew downloads the fork's default branch and installs its dependencies. It detects common Node.js projects using npm, Yarn or pnpm and Jest, Vitest or `npm test`. A fork without suitable commands needs [custom commands](#custom-commands).
5. **Issues:** `--issues 1` answers the import question. Without the flag, the first prompt defaults to **25**. The importer copies recent open issues from the parent, newest first, into your fork. It skips copies it recognizes, including closed copies. Leave its hidden marker in the issue body.

### Tirion sign-in options

| At the prompt | What to do |
| --- | --- |
| **Enter** or `link` | Copy the displayed sign-in URL into any browser on the same computer. This is the default, including on WSL. |
| `open` | Let Tirion try the default browser. If it cannot open one, retry with `link`. |
| `device` | For ChatGPT on a headless server, follow Tirion's instructions to enter the code on another device. |

Keep links and device codes private. For an API-key provider, use Tirion's key prompt instead of a subscription login.

## 4. Watch, stop and continue

Wait for `Started for … hours` and the original test-suite result. Leave the terminal running and the computer awake. If connected over SSH, start inside a persistent terminal session such as `tmux` so disconnecting does not end your run.

In a second terminal, put **`--status` first** so it bypasses the running process's lock:

```bash
cd ~/nightcrew-start
bash start.sh --status NeetigyaShah/prettier
```

Status reads saved cases, not a fresh GitHub scan. It can be empty during initial tests. Look for a draft PR link, a review-ready PR, a label-only decision or a reason the issue needs you. Check the fork's **Issues** and **Pull requests** tabs for actual changes.

Press **Ctrl+C once** to stop. Wait for the process to exit. Run the next command to reuse saved cases, skip new imports and start a **new six-hour window** with the default two concurrent issues:

```bash
bash start.sh NeetigyaShah/prettier --issues 0
```

A restart is not an uninterrupted run. Check the fork for partially completed writes after an unexpected stop. Do not edit NightCrew's managed clone: startup resets it to the fetched branch. Use a separate checkout for your own work.

| Option | Meaning |
| --- | --- |
| `--hours 6` | Scheduling window, greater than 0 and at most 72 hours. Default: 6. |
| `--parallel 2` | Concurrent issues, 1–6. Start at 1 if disk, RAM or provider limits are tight. |
| `--issues 5` | Import up to 5 **additional** issues before starting. Range: 0–2000. Repeating this option can create more copies. |
| `--change` | Re-enter the GitHub token and choose the fork again unless named. Revisit Sonar settings; a saved Sonar token may be reused. |

## What can happen to an issue?

- NightCrew looks for open issues created by the token owner, including imported copies. Apply `nightcrew: hold` **before** an issue starts to keep it out of the queue. The label does not cancel work in progress.
- It can add labels, comment on a possible duplicate, or attempt a fix. A code fix needs a failing test on the original code, a passing test with the change and a separate Tirion review. Markdown-only fixes do not require a regression test.
- If the original full suite passes, the candidate must pass it too. If the original suite fails, the launcher can still open a draft and discloses the skipped suite in the PR. Review this carefully.
- The launcher pushes `nightcrew/issue-N` and opens a **draft before the SonarQube result**. It waits for a successful Sonar check on the PR head before marking it ready. A missing check leaves it waiting. A failed check with available findings can trigger up to two correction rounds. Vortex, when available, is separate from that check.

This launcher is **not** the [strict qualification workflow](docs/README.md), which requires a passing gate before any PR. Do not run both against one fork. The separate [labels-only installer](README.md#isolated-triage-worker-labels-only) is not a prerequisite.

## Files and troubleshooting

The example fork uses `~/.local/share/nightcrew/forks/neetigyashah--prettier/`. For another fork, lowercase `OWNER/REPO` and replace `/` with `--`.

| Location | Contents |
| --- | --- |
| `~/.config/nightcrew/secrets.json` | GitHub and Sonar tokens in a private local file, not encrypted by NightCrew. Do not share it. |
| `~/.config/nightcrew/last-fork.json` | Last selected fork. |
| `settings.json` inside the fork directory | Sonar project, import choice and optional command overrides. |
| `state/cases/` and `state/runs/` inside the fork directory | Saved decisions and timestamped JSONL logs. Review and redact before sharing. |

**GitHub refuses access:** Check the token owner, repository selection, expiration, Issues setting and permissions. Run `bash start.sh --change OWNER/REPO --issues 0` with your actual fork to replace the token. This starts work after setup.

**Tirion does not answer:** Check the selected provider, model and account allowance. On a remote machine, a localhost callback in your laptop browser may not reach the server. Use `device` for ChatGPT.

**A draft stays waiting:** Check the exact PR head in GitHub Checks and the matching fork project in SonarQube Cloud. Verify analysis is enabled. Connecting a token alone does not run analysis.

**The sandbox cannot start:** Check that the host allows unprivileged user namespaces and the Bubblewrap AppArmor profile. Ask the host administrator rather than disabling isolation.

### Custom commands

If detection fails, edit the fork's `settings.json` while stopped. Preserve other keys and add a `commands` object with `install`, `test` and `suite` arrays. Each array starts with the executable, followed by individual arguments, not a shell string. NightCrew appends changed test folders to `test`. The suite must run without network access. Custom commands do not install extra language runtimes.

For example, a project with `package-lock.json` and Jest installed locally can use:

```json
{
  "commands": {
    "install": ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
    "test": ["node", "node_modules/jest/bin/jest.js", "--ci"],
    "suite": ["node", "node_modules/jest/bin/jest.js", "--ci"]
  }
}
```

## Verification scope

[Hosted Ubuntu 24.04 checks](https://github.com/NeetigyaShah/nightshift/actions/runs/51117699472) exercised the installer twice, invalid-token handling, real Tirion with a fixture model and local Git remote, and the Prettier test suite in the sandbox. They did **not** demonstrate interactive browser login, a real model fixing a live issue, a live fork Sonar check or a six-hour unattended run.
