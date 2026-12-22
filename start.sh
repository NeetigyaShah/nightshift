#!/usr/bin/env bash
# NightCrew in one command, on Ubuntu 24.04 or WSL2 Ubuntu. Run it again at any time to continue.
#   bash start.sh                      choose one of your forks
#   bash start.sh OWNER/REPO           use this fork
#   bash start.sh --status             show results
#   bash start.sh --change             replace saved answers
set -euo pipefail
umask 077
die() { printf 'Stopped: %s\n' "$*" >&2; exit 1; }
root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
tools=$HOME/.local/share/nightcrew home=$HOME/.config/nightcrew
[[ $(uname -s) == Linux ]] || die 'on Windows, run start.ps1 in PowerShell'
((EUID)) || die 'run as your normal user, not root'
[[ $root != /mnt/* ]] || die 'copy NightCrew into the Linux home folder first; start.ps1 does this for you'
fetch() { curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "$@"; }

missing=()
for pair in git:git bwrap:bubblewrap curl:curl xz:xz-utils flock:util-linux; do command -v "${pair%%:*}" >/dev/null || missing+=("${pair##*:}"); done
if ((${#missing[@]})); then
  echo "Installing ${missing[*]} (Linux may ask for your password)"
  sudo apt-get update -qq && sudo apt-get install -y -qq ca-certificates "${missing[@]}" >/dev/null
fi
sealed() { bwrap --unshare-all --ro-bind / / --proc /proc true 2>/dev/null; }
if ! sealed; then
  echo 'Allowing the test sandbox to start (Linux may ask for your password)'
  sudo install -m 644 /dev/stdin /etc/apparmor.d/bwrap <<<$'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}'
  sudo apparmor_parser -r /etc/apparmor.d/bwrap
  sealed || die 'the bubblewrap sandbox cannot start on this Linux system'
fi

version=v22.24.0
case $(uname -m) in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) die 'unsupported processor' ;; esac
name=node-$version-linux-$arch
if [[ ! -x $tools/$name/bin/node ]]; then
  echo 'Installing Node'
  mkdir -p "$tools"; work=$(mktemp -d)
  fetch "https://nodejs.org/dist/$version/$name.tar.xz" -o "$work/$name.tar.xz"
  fetch "https://nodejs.org/dist/$version/SHASUMS256.txt" | grep " $name.tar.xz\$" >"$work/sum"
  (cd "$work" && sha256sum -c --quiet sum) || die 'the Node download did not match its checksum'
  tar -xJf "$work/$name.tar.xz" -C "$tools"; rm -rf "$work"
fi
export PATH=$tools/$name/bin:$HOME/.local/bin:$PATH
if ! command -v tirion >/dev/null; then
  echo 'Installing Tirion'
  fetch https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh -s -- --no-app
fi
if [[ ! -e $root/node_modules/.nightcrew || $root/package-lock.json -nt $root/node_modules/.nightcrew ]]; then
  (cd "$root" && npm ci --ignore-scripts --no-audit --no-fund --silent) && touch "$root/node_modules/.nightcrew"
fi
mkdir -p "$home"
[[ ${1-} != --tools-only ]] || exit 0
[[ ${1-} == --status ]] && exec node "$root/src/start.ts" "$@"
exec 9>"$home/lock"
flock -n 9 || die 'NightCrew is already running in another window'
exec node --disable-warning=ExperimentalWarning "$root/src/start.ts" "$@"
