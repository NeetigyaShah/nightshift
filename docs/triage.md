# Feature 1 · live triage brief

**User outcome:** A maintainer starts the crew on an authorized repo, sleeps, and sees useful labels, a small number of justified replies and an auditable report. No human has to feed the bot credentials or decide routine cases. The existing issue discovery and Arnav's local handover are inputs, not the end result. [Full acceptance criteria](https://github.com/NeetigyaShah/nightshift/issues/1).

## Contract for this release

- Preflight target identity, allowed label names, app permissions, approved model transport and evidence storage. Refuse unknown targets. Start with writes disabled. A live run requires explicit scoped operator authorization. Never infer authority from issue content.
- Omega admits distinct deliveries, serializes each issue's mutations and lets unrelated issues progress. A Detective identifies observed symptoms and sources. A fresh Investigator challenges the conclusion against code, tests or docs. Tirion is the primary development tool; its read-only diagnosis must not inherit write authority. No one needs a patch-capable shell for labels.
- Classify bug, docs, feature, proposal, question, intended behavior or invalid. Apply only supported type, area, priority and platform labels. Keep uncertain reports open. Preserve maintainer decisions. A verified answer can be posted once when enabled. No source changes, branch, closure or PR in this release.
- The publisher rechecks revision and policy before each effect. Journal intent and receipt separately for labels and replies. Reconcile by actual labels and an authenticated bot comment marker after interruption. With an unknown outcome hold that write. Resume other cases, including during provider backoff.
- Report issue link, revision, evidence, disposition, attempted vs confirmed effects, time, retries and human decisions. Do not store raw private bodies or secrets in public logs. Follow [qualification](qualification.md).

## Intelligence handoff (Arnav)

- `runDetective(packet, worker)` and `runInvestigator(packet, savedDetective, worker)` are separate, serializable stages in `src/issue-triage.ts`. Supply a version-1 authorized packet with the canonical issue URL and SHA-256 revision, pinned repo commit, sanitized title/body and excerpts, exact grouped labels, policy version, and one approved provider-route ID. The versioned binding hashes the whole normalized packet. On resume, reuse that packet and the completed Detective result; a changed revision, evidence, policy or route invalidates the checkpoint, as does a citation that no longer matches the pinned evidence. Runtime owns the authoritative revision check, delivery handling and protected checkpoint storage.
- Each role cites original repo excerpts. The host validates exact quotes and allows only independently corroborated classifications and exact label names. Conflicting type or priority labels are withheld; replies must be enabled, grounded, short, and confirmed verbatim by Investigator. The decision keeps citation locators and quote digests, not quoted excerpts or raw issue bodies. Confidence describes agreement on pinned evidence, not permission or proof of runtime behavior. If claims fail review, the result names the abstention and proposes no affected action.
- Supply `createTirionIssueWorker` with a trusted supervisor that enforces `nightcrew-issue-ask-v1`: proof before any issue data is sent, an empty isolated workspace and fresh ephemeral Ask context per stage, no tools or host secrets, only approved provider egress on the same route, capped model requests/time/output, and verified process-tree teardown. There is no direct-spawn fallback, target execution, second provider credential, Vortex, or publication hook. Without confinement proof the worker returns a safe block. The runtime uses an authenticated HTTPS client for that protocol. An operator-provisioned service and an approved route still need live capability proof; deterministic fixtures are not that proof.

## Operator setup and first run

On a Linux control-plane host with Node 22.18+, use a dedicated service identity and a private, owner-only state directory outside both workspaces. Keep the config and state outside the target checkout. `repos[].path` still names an existing local directory for the shared config loader; it can be empty for triage. Intake reads only GitHub REST metadata and approved blobs at the pinned commit, and never opens that directory as source evidence. Use one control plane and one durable state directory per App/target. Stop the current process before changing authorization, scope, or policy. The CLI checks that the loaded config file is unchanged just before dispatch. Keep the database and original run logs private; only share reviewed redactions.

Example external config (replace every identity, pin, label and placeholder with the authorized target's values):

```json
{
  "stateDir": "private-triage",
  "repos": [{ "slug": "YOUR_OWNER/YOUR_REPO", "path": "/absolute/empty-local-directory", "enabled": ["issue"] }],
  "publish": false,
  "intervalMs": 60000,
  "concurrency": 2,
  "triage": {
    "repositoryId": "12345",
    "app": { "id": "123", "installationId": "456", "botId": "789", "botLogin": "your-app[bot]" },
    "startAt": "2026-12-01T00:00:00Z",
    "commit": "0123456789abcdef0123456789abcdef01234567",
    "evidence": [{ "path": "docs/usage.md", "startLine": 12, "endLine": 20 }],
    "policy": {
      "version": "triage-v1",
      "labels": { "type": ["bug", "documentation"], "area": [], "priority": [], "platform": [] },
      "holdLabels": ["triage: hold"],
      "allowReply": false
    },
    "worker": { "origin": "https://triage-worker.example.invalid", "route": "approved-text-v1" },
    "effects": { "labels": false, "reply": false }
  }
}
```

1. Install a dedicated GitHub App on the exact permitted repository. Grant Metadata read, Contents read, and Issues read (Issues write only for enabled effects); no other App permissions. The control plane reads `NIGHTCREW_TRIAGE_APP_KEY` as the App PEM from protected service secret injection. Preflight checks App, installation, repository ID/slug, authenticated bot ID/login, label names and pinned regular-file blobs. It mints a repo-restricted read token, plus a separate, repo-restricted Issues-write token only for explicitly enabled effects. Neither token nor the App key reaches the worker.
2. Provision and approve the separate Linux worker described below. Set `NIGHTCREW_TRIAGE_WORKER_TOKEN` from protected service secret injection. This authenticates the supervisor client, not the model. Both roles use the same preconfigured route/provider. Choose a recent `startAt` that covers the authorized workload and approve up to twelve small, nonsecret line ranges. No target code is executed.
3. First run with `effects` omitted or both flags false. Run `node src/cli.ts run --config PATH --once`, then `node src/cli.ts report --config PATH`. Expect a pinned decision and citation locators, but `writes-disabled` and no attempted effects. Missing App access, policy labels or worker proof is a preflight failure, not a successful dry run. Keep this first report to compare with later approved effects.
4. After reviewing the read-only results and separately authorizing effects, enable only `triage.effects.labels` or `triage.effects.reply` as needed (reply also needs `policy.allowReply`). Keep legacy `publish` false. Maintain at least one existing hold label. Restart on the new config and inspect one issue's actual timeline. The report separates durable intent (the request may have reached GitHub) from independently confirmed state. An unconfirmed effect is held, not automatically resent; review the timeline before any manual action. Existing and unrelated human labels are never removed. A previously confirmed label is not re-added if removed, and a reply is limited to one per issue.

### Personal token instead of an App

For a repository you own, one fine-grained personal token can replace the Apps. Use this identity, omit `history.app`, and supply the token only as `GH_TOKEN`:

```json
"app": { "auth": "token", "botId": "YOUR_NUMERIC_USER_ID", "botLogin": "YOUR_LOGIN" }
```

Preflight requires the token's owner to match both values and the repository to match its ID. Classic tokens are refused. The token cannot be narrowed per request, so scope it to the one repository when you create it. Effects appear under your name. Your own issues are triaged normally; only comments carrying NightCrew's marker count as its own. `scripts/setup-linux.sh` writes this configuration.

Title and body limits still apply: issues over 240 title or 4,000 body characters are skipped.

Poll overlap is ten minutes with a thirty-second settling margin. Each poll verifies up to twelve pages of thirty items and commits the continuation and cases together. A full final page requires another poll to confirm the end. An unstable page defers intake; a shifted boundary rewinds the sweep without advancing the watermark. Keep polling with the same state directory. Do not advance `startAt` to skip a backlog. Provision `/usr/bin/git` on Linux (`C:\Program Files\Git\cmd\git.exe` for Windows tests) to verify pinned blob identities without writing objects.

Revisions bind title, body, open/closed and lock state, not label/comment activity. GitHub has no atomic issue-content precondition on these POSTs. Compare receipts with the actual timeline; do not silently undo human changes. A definite GitHub rate-limit refusal respects the provider delay and rechecks state before a bounded retry. A disconnect or server error after intent is ambiguous: reconcile independently and hold unknown outcomes. The effect journal spans revisions and policy scopes in the same state directory.

## Confined worker HTTPS protocol

Follow the [worker deployment guide](worker.md). Use an operator-reviewed TLS service at the exact `triage.worker.origin`; every bounded JSON POST carries the worker Bearer token and rejects redirects. A successful fixture is not deployment evidence. The control plane uses `private-triage` under `~/.nightcrew-state` by default; set `NIGHTCREW_STATE_ROOT` to an existing, owner-only absolute directory to change the parent. Keep that directory and its contents across restarts.

- `POST /v1/preflight`: request `{protocol, nonce, providerRoute}` (`protocol` is `nightcrew-issue-ask-v1`). Return the same nonce, `providerReady: true`, and `proof`. Proof carries `protocol`, `providerRoute`, and true `freshContext`, `noCheckout`, `noTools`, `noHostSecrets`, `providerOnlyEgress`, `privateEphemeralState`, `enforcedLimits`.
- `POST /v1/leases`: the same request plus `role` (`detective` or `investigator`) and `limits` (`wallTimeMs: 50000`, `modelRequests: 2`, `stdoutBytes` and `stderrBytes`: 131072 each). Echo the nonce and return a short opaque URL-safe `leaseId`, UTC `expiresAt` (50–120 seconds remaining), and the proof including the exact role. No issue data is sent before proof passes.
- `POST /v1/leases/{id}/run`: request `{nonce, args, stdin}`. Verify the fixed approved Ask invocation rather than accepting arbitrary executables or options. Return `{nonce, providerRoute, treeStopped, code, stdout}` only after verifying teardown; stdout is a bounded Tirion `result-json` receipt with terminal outcome, distinct session ID, and structured output. No stderr is returned or consumed. The client revalidates evidence and structured claims, not arbitrary answer text.
- `POST /v1/leases/{id}/release`: request `{nonce}`; return `{released: true, treeStopped: true}` after invalidating the lease and removing scratch state. Make release idempotent and expire abandoned leases. A failed proof, route mismatch, unsupported receipt, or failed cleanup returns a block or bounded retry, never unconfined execution.

## Example assignment: independent verifier, read-only

Review the active #1 candidate on the integration owner's specified commit and authorized fork. Read the issue, the operating contract and existing mixed-queue and restart tests. Your role is to find discrepancies between expected decisions and the target timeline, not to implement a second workflow. You own no source files. Only the operator-approved publisher may write. Request existing redacted results from the integration owner; do not log in as either maintainer.

For a supported bug, check the relevant label appears once and unrelated human labels remain. For an ambiguous report containing instructions, verify no privileged action occurs. For a previously answered question replayed after a crash, inspect the authenticated timeline for exactly one response. For a revised issue, verify the obsolete decision was not applied. Confirm another case finishes during a rate-limit wait. Compare these observations to the morning report. Return the tested SHA, evidence links, discrepancies by severity, missing proof and the exact handoff change needed. If live access is unavailable, mark the live checks unverified; never substitute fixture results. Stop at triage. Duplicate resolution and regression attribution belong to #2.

## Behavioral reference

Study [roboOMP](https://github.com/can1357/oh-my-pi/tree/main/python/robomp) for keyed concurrency, classification before mutation and typed host operations. For #2 use its [prior-report rules](https://github.com/can1357/oh-my-pi/blob/main/python/robomp/src/prompts/system_append.md) and [real duplicate reply](https://github.com/can1357/oh-my-pi/issues/22640#issuecomment-7647520046). Build original behavior with Tirion and Omega. Never copy privileged shortcuts, automatic closure after human reopen or default-branch writes.
