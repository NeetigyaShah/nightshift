# HTTPS triage worker · Issue #1

This is the worker for the [triage HTTPS protocol](triage.md#confined-worker-https-protocol). It accepts only the fixed Ask invocation. It has no GitHub authority, checkout, or repair mode. The worker is an implementation candidate, **not a qualified Linux deployment**.

`scripts/setup-linux.sh` performs the steps below on one Ubuntu machine and is exercised on a hosted Ubuntu runner by the `Linux setup` workflow, against a fake model. That proves the image, confinement preflight and wire format, not model quality or the full boundary review at the end of this page.

## Linux provisioning

Use a dedicated non-root Linux service account and one worker process per account. Provision Node 22.18+, local `/usr/bin/podman` with the OCI init helper and default seccomp, subordinate UID/GID ranges, and delegated cgroup v2 CPU, memory and PID controllers. Provide the account with a persistent user systemd manager (`loginctl enable-linger` on systemd hosts). Use the service account's own Podman store and runtime directory; do not share them with other workloads. Use a clean Podman configuration (no injected mounts, secrets, hooks, devices, or custom runtime). The worker requires an empty regular `$HOME/.config/containers/mounts.conf` owned by that account to override system default bind mounts. Keep the worker source, Node binary, and image build inputs protected from other users and the container. Only the worker account should access the TLS private key and the worker's credentials.

Create a clean image build context, **not** a checkout or a copy of an existing Tirion home. Put only these inputs in it:

- `tirion`: the actual standalone Linux Tirion CLI binary for the host architecture. Verify the operator-approved release checksum and record it. Its `--help` must expose all flags from `fixedAskArgs` in `src/issue-triage-tirion.ts`.
- `bridge.ts`: copy `src/triage-worker-bridge.ts` from this reviewed revision.
- `user-settings.toml`: use the same approved Tirion release with a disposable `TIRION_HOME` on a provisioning machine. In Provider setup choose **Custom OpenAI-compatible**, base URL `http://127.0.0.1:8765/v1`, **No authentication**, **Chat Completions** (`wire_api = "chat"`; the default uses the Responses API, which the broker refuses), and the exact model ID the gateway accepts. In Active models select this as the Build model (Ask uses the Build model). Fill in the model's actual context window in Base model facts if required. Copy just `$TIRION_HOME/config/user-settings.toml`; review it for exactly one provider/route and no secrets, credential lookups, alternate providers, MCP, plugins, or hooks. Do not copy any other file from the home. The bridge copies this immutable profile into an empty tmpfs for each invocation.
- `Containerfile`: use the following. Resolve and record the exact base digest for the approved platform before building; the tag below shows the required Node version family.

```Dockerfile
FROM docker.io/library/node:22.18.0-bookworm-slim
WORKDIR /opt/ask
COPY --chmod=0555 tirion /opt/ask/tirion
COPY --chmod=0444 bridge.ts user-settings.toml /opt/ask/
```

As the service account, `podman build -t localhost/nightcrew-ask:reviewed -f Containerfile .` in that clean context, then obtain the immutable **local image ID** with `podman image inspect --format '{{.Id}}' localhost/nightcrew-ask:reviewed`. Record the image ID, binary checksum, profile and source revision together. The runtime uses the ID with `--pull=never`, not the tag. Do not use a developer profile, a generic proxy, the Podman API socket, a privileged container, host networking, or disabled seccomp. If the pinned Tirion release cannot satisfy `--shell-sandbox required` inside this environment, preflight must fail; do not weaken the invocation to get it to pass.

## Gateway and service configuration

Provision a trusted HTTPS inference gateway with one fixed Chat Completions endpoint and model. It must accept text-only requests with JSON-schema structured output; it must not execute tools, retrieve URLs or route to other services based on request data. It may hold its provider key itself. Configure host firewall policy so the worker's listener is reachable only from the control plane and the service's external egress is restricted to the gateway (plus necessary DNS, where applicable). Keep gateway logging free of prompts and response bodies. The broker uses normal TLS validation and rejects redirects. If gateway authentication is necessary, inject `TRIAGE_GATEWAY_TOKEN` on the worker host only; neither it nor the HTTPS worker token is passed to Podman or Tirion.

Example user service (`~/.config/systemd/user/nightcrew-triage-worker.service` for the dedicated account). Install the reviewed worker source and its local imports at `/opt/nightcrew/src/`, with `/opt/nightcrew/package.json` declaring `"type": "module"`. Create the empty default-mount override before starting. Provision cert and key files separately and keep the environment file mode `0600`.

```ini
[Unit]
Description=NightCrew HTTPS triage worker

[Service]
Type=simple
EnvironmentFile=%h/.config/nightcrew/worker.env
Environment=TRIAGE_SCRATCH=%t/nc-ask
RuntimeDirectory=nc-ask
RuntimeDirectoryMode=0700
Delegate=yes
KillMode=mixed
TimeoutStopSec=65
ExecStart=/usr/bin/node /opt/nightcrew/src/triage-worker.ts
ExecStopPost=/usr/bin/env -i HOME=%h XDG_RUNTIME_DIR=%t PATH=/usr/bin:/bin /usr/bin/podman --remote=false rm --force --time 0 --filter label=io.nightcrew.worker=issue-ask-v1

[Install]
WantedBy=default.target
```

Set the following in `worker.env` with deployment-specific values. Use a random URL-safe worker token (at least 32 random bytes), separate from any gateway credential. Never paste either token into commands, tickets or logs.

| Variable | Value |
| --- | --- |
| `TRIAGE_BIND_HOST`, `TRIAGE_PORT` | Private interface address and unprivileged TLS port, e.g. port `8443` |
| `TRIAGE_TLS_CERT`, `TRIAGE_TLS_KEY` | Absolute paths to the PEM chain and private key for the configured worker origin |
| `TRIAGE_ROUTE` | Same route ID as `triage.worker.route` in the control plane |
| `TRIAGE_IMAGE_ID` | Immutable `sha256:…` image ID from the local rootless store |
| `TRIAGE_GATEWAY_URL` | Exact trusted HTTPS URL ending in `/chat/completions`, no query, fragment or userinfo |
| `TRIAGE_GATEWAY_MODEL` | Exact model ID in the Tirion profile |
| `TRIAGE_GATEWAY_TOKEN` | Optional gateway-only Bearer credential |
| `NIGHTCREW_TRIAGE_WORKER_TOKEN` | Dedicated worker API Bearer credential; inject separately into the control plane |

Start via `systemctl --user daemon-reload` and `systemctl --user enable --now nightcrew-triage-worker.service`. The TLS origin in control-plane config must match the certificate; install any private CA through the control plane's trust configuration rather than disabling TLS verification. Do the first run with issue effects off. Preflight is a real isolated Ask through the same broker and profile, verifies a successful terminal receipt with a known structured answer, and requires at least one completed upstream model request. The client allows 55 seconds for preflight. Before reserving new leases it refreshes readiness after four minutes, within the worker's five-minute window. Four concurrent reserved/running slots include probes. Leases expire after 90 seconds, are single-use, and retain nonce-bound release tombstones for two minutes after expiry (bounded table).

## Boundaries and outstanding proof

The rootless container starts with no network, no capabilities, no new privileges, a read-only image, private PID/IPC/UTS namespaces, and bounded tmpfs, CPU, memory and process count. No checkout or host home is mounted. The only application bind is a private per-run socket directory, mounted read-only. The in-container loopback bridge reaches only that socket. The host broker accepts at most two requests per invocation, validates the permitted model and text-only shape, sends to one preconfigured gateway URL, and caps input and output. The app caps stdout and stderr separately; it never logs either or returns stderr. Live cancellation/expiry kills the attach client, force-removes the named container, confirms absence, closes the broker and removes scratch. No affirmative teardown receipt is sent if that procedure fails; the service stops admitting work until an operator reconciles and restarts it. Podman's independent runtime timeout and systemd stop cleanup also cover worker interruption; startup reconciles leftover labeled containers before listening. After an abnormal stop, confirm no labeled containers or old sockets remain before readmission.

Before accepting real issue data, independently exercise the reviewed image on the actual Linux/kernel/Podman/Tirion combination. Verify the real no-write preflight and two fresh role receipts through the control-plane client, inspect effective container namespaces, cgroup limits, mounts and environment, confirm direct outbound/DNS and arbitrary HTTP routes cannot be used, and audit that the gateway receives only the approved model calls, never worker credentials. Exercise cancellation, overflow, process-tree teardown and kill/restart cleanup, then confirm no residual processes, mounts or sockets. Local protocol fixtures only cover handler behavior with a test runner, not this deployment proof. No Linux run or live effect is claimed here.
