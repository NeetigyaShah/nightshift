#!/usr/bin/env bash
# One-go NightCrew setup for Ubuntu 24.04+ or WSL2 Ubuntu with systemd. Safe to run again.
#   scripts/setup-linux.sh --model-url https://HOST/v1/chat/completions --model MODEL_ID
# It asks for the GitHub token and model key without showing them, or reads --token-file / --model-key-file.
set -euo pipefail
umask 077
die() { printf 'Setup stopped: %s\n' "$*" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
target=prettier home=$HOME/.config/nightcrew tools=$HOME/.local/share/nightcrew
model_url='' model='' token_file='' key_file='' worker_only=''
while (($#)); do
  case $1 in
    --model-url|--model|--token-file|--model-key-file|--target) (($# > 1)) || die "$1 needs a value" ;;&
    --model-url) model_url=$2; shift 2 ;;
    --model) model=$2; shift 2 ;;
    --token-file) token_file=$2; shift 2 ;;
    --model-key-file) key_file=$2; shift 2 ;;
    --target) target=$2; shift 2 ;;
    --worker-only) worker_only=1; shift ;;
    *) die "unknown option $1" ;;
  esac
done
[[ $(uname -s) == Linux ]] || die 'run this inside Linux or WSL2, not Windows'
((EUID)) || die 'run as your normal user, not root'
[[ $root != /mnt/* ]] || die 'clone NightCrew inside the Linux home folder, not under /mnt'
[[ $root$HOME != *[[:space:]%]* ]] || die 'the folder path must not contain spaces or percent signs'
[[ $(ps -p 1 -o comm=) == systemd ]] || die 'systemd is off. In WSL put "[boot]" and "systemd=true" in /etc/wsl.conf, then run "wsl --shutdown" in Windows'
[[ $model_url == https://*/chat/completions ]] || die '--model-url must be HTTPS and end in /chat/completions'
[[ $model =~ ^[A-Za-z0-9_./:-]{1,160}$ ]] || die '--model must be the exact model ID'

ask() { # ask VAR FILE PROMPT
  local value=''
  if [[ -n $2 ]]; then value=$(<"$2"); else read -rsp "$3: " value </dev/tty; echo >&2; fi
  value=${value//[$'\r\n ']/}
  [[ -n $value ]] || die "$3 is empty"
  printf -v "$1" %s "$value"
}
token='' key=''
[[ -n $worker_only ]] || ask token "$token_file" 'GitHub token'
ask key "$key_file" 'Model API key'

say 'Installing system packages'
sudo apt-get update -qq
sudo apt-get install -y -qq podman uidmap slirp4netns dbus-user-session git gh bubblewrap openssl curl ca-certificates xz-utils >/dev/null
sudo loginctl enable-linger "$USER"
export XDG_RUNTIME_DIR=/run/user/$UID
grep -q "^$USER:" /etc/subuid || sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$USER"
controllers=/sys/fs/cgroup/user.slice/user-$UID.slice/user@$UID.service/cgroup.controllers
if ! { grep -qw cpu "$controllers" && grep -qw memory "$controllers" && grep -qw pids "$controllers"; } 2>/dev/null; then
  sudo install -D -m 644 /dev/stdin /etc/systemd/system/user@.service.d/nightcrew.conf <<<$'[Service]\nDelegate=cpu cpuset io memory pids'
  sudo systemctl daemon-reload
  die 'resource limits were just enabled. Run "wsl --shutdown" in Windows (or reboot Linux), then run this again'
fi

say 'Installing Node'
version=v22.24.0
case $(uname -m) in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) die 'unsupported processor' ;; esac
node=$tools/node-$version-linux-$arch/bin/node
if [[ ! -x $node ]]; then
  mkdir -p "$tools"; work=$(mktemp -d); name=node-$version-linux-$arch.tar.xz
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "https://nodejs.org/dist/$version/$name" -o "$work/$name"
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "https://nodejs.org/dist/$version/SHASUMS256.txt" | grep " $name\$" >"$work/sum"
  (cd "$work" && sha256sum -c --quiet sum) || die 'Node download did not match its checksum'
  tar -xJf "$work/$name" -C "$tools"; rm -rf "$work"
fi
export PATH=$(dirname "$node"):$HOME/.local/bin:$PATH
(cd "$root" && npm ci --ignore-scripts --no-audit --no-fund --silent)

say 'Installing Tirion'
command -v tirion >/dev/null || curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh -s -- --no-app
tirion=$(readlink -f "$(command -v tirion)")
[[ $(head -c 4 "$tirion") == $'\x7fELF' ]] || die "$tirion is not the Tirion program itself"

say 'Building the isolated worker'
install -D -m 600 /dev/null "$HOME/.config/containers/mounts.conf"
build=$(mktemp -d); trap 'rm -rf "$build"' EXIT
cp "$tirion" "$build/tirion"; cp "$root/src/triage-worker-bridge.ts" "$build/bridge.ts"
node --input-type=module -e "const { gatewayProfile } = await import('file://$root/src/triage-worker-profile.ts'); process.stdout.write(gatewayProfile(process.argv[1]))" "$model" >"$build/user-settings.toml"
cat >"$build/Containerfile" <<'C'
FROM docker.io/library/node:22.18.0-bookworm-slim
WORKDIR /opt/ask
COPY --chmod=0555 tirion /opt/ask/tirion
COPY --chmod=0444 bridge.ts user-settings.toml /opt/ask/
C
podman build -q -t localhost/nightcrew-ask:current -f "$build/Containerfile" "$build" >/dev/null
image=sha256:$(podman image inspect --format '{{.Id}}' localhost/nightcrew-ask:current)

say 'Writing private settings'
mkdir -p "$home"
if ! openssl x509 -checkend 2592000 -noout -in "$home/tls.crt" >/dev/null 2>&1; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 -subj /CN=localhost \
    -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' -keyout "$home/tls.key" -out "$home/tls.crt" 2>/dev/null
fi
GH_TOKEN=$token NIGHTCREW_MODEL_API_KEY=$key node "$root/scripts/configure.ts" --target "$target" \
  --image "$image" --model-url "$model_url" --model "$model" ${worker_only:+--worker-only}
unset token key

units=$HOME/.config/systemd/user; mkdir -p "$units"
cat >"$units/nightcrew-worker.service" <<U
[Unit]
Description=NightCrew isolated triage worker
[Service]
EnvironmentFile=$home/worker.env
Environment=TRIAGE_SCRATCH=%t/nc-ask
RuntimeDirectory=nc-ask
RuntimeDirectoryMode=0700
Delegate=yes
KillMode=mixed
TimeoutStopSec=65
Restart=on-failure
RestartSec=5
ExecStart=$node $root/src/triage-worker.ts
ExecStopPost=/usr/bin/env -i HOME=%h XDG_RUNTIME_DIR=%t PATH=/usr/bin:/bin /usr/bin/podman --remote=false rm --force --time 0 --filter label=io.nightcrew.worker=issue-ask-v1
[Install]
WantedBy=default.target
U
cat >"$units/nightcrew.service" <<U
[Unit]
Description=NightCrew issue triage
After=nightcrew-worker.service
Wants=nightcrew-worker.service
[Service]
EnvironmentFile=$home/control.env
WorkingDirectory=$root
Restart=on-failure
RestartSec=30
ExecStart=$node $root/src/cli.ts run --config $home/config.json
[Install]
WantedBy=default.target
U
systemctl --user daemon-reload
systemctl --user enable --quiet nightcrew-worker.service
systemctl --user restart nightcrew-worker.service

say 'Checking the worker with one real model question'
for _ in {1..30}; do (exec 3<>/dev/tcp/127.0.0.1/8443) 2>/dev/null && break; sleep 1; done
(set -a; . "$home/control.env"; set +a; node "$root/scripts/check-worker.ts") || die 'see: journalctl --user -u nightcrew-worker'
[[ -z $worker_only ]] || exit 0

cat <<U

Setup finished. Nothing has been posted to any issue. Next, from $root:
  1. Copy issues:   set -a; . $home/control.env; set +a; export PATH=$(dirname "$node"):\$PATH
                    node scripts/import-issues.ts --target $target --limit 25           (preview)
                    node scripts/import-issues.ts --target $target --limit 25 --apply   (copy)
  2. Start triage:  systemctl --user enable --now nightcrew
  3. See results:   node src/cli.ts report --config $home/config.json
  4. Turn labels on after reviewing: set "labels": true in $home/config.json, then
                    systemctl --user restart nightcrew
U
