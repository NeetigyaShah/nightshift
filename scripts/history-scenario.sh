#!/bin/bash -p
# Linux only. Install with its .conf in a root-controlled directory outside
# repositories. Run as a dedicated unprivileged account, not with sudo.
set -euo pipefail
umask 077
exec 2>/dev/null
export PATH=/usr/bin:/bin LC_ALL=C

reject() {
    local code
    case ${1:-} in
        bus) code=missing-bus ;;
        pipeline) code=execution-pipeline-failed ;;
        result) code=invalid-result ;;
        *) code=setup-failed ;;
    esac
    /usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C /usr/bin/logger -t nightcrew-history -- "$code" </dev/null >/dev/null || :
    exit 1
}

# Require canonical paths and forbid symlinks or non-root writers anywhere
# along the path. The operator must also control the bare Git store's contents
# (including config/includes, alternates, attributes and object directories).
root_path() {
    local path=$1 metadata mode
    [[ $path == /* && $(/usr/bin/realpath -e -- "$path") == "$path" ]] || reject
    while :; do
        metadata=$(/usr/bin/stat -c '%u %a' -- "$path") || reject
        [[ $metadata =~ ^0\ ([0-7]{3,4})$ ]] || reject
        mode=${BASH_REMATCH[1]}
        (( (8#$mode & 0022) == 0 )) || reject
        [[ $path != / ]] || break
        path=${path%/*}
        path=${path:-/}
    done
}

[[ $# == 2 && $UID == "$EUID" && $EUID != 0 ]] || reject
repo=$1 sha=$2
[[ $sha =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || reject
script=$0
config=${script}.conf
[[ -f $script && -f $config && -d $repo && $repo != / ]] || reject
root_path "$script"
root_path "$config"
root_path "$repo"
[[ $script != "$repo/"* ]] || reject

# Exactly two LF-terminated lines, in this order (no shell parsing).
# repo=/srv/nightcrew/mirrors/example.git
# image=sha256:<64 lowercase hex digits; full local image ID, not a tag>
(( $(/usr/bin/stat -c %s -- "$config") <= 4096 )) || reject
# Bash read discards NUL bytes unless NUL is the delimiter; reject these first.
if IFS= read -r -d '' unused < "$config"; then reject; fi
{
    IFS= read -r allowed || reject
    IFS= read -r pinned || reject
    if IFS= read -r extra || [[ -n $extra ]]; then reject; fi
} < "$config"
[[ $allowed == "repo=$repo" && $pinned =~ ^image=(sha256:[0-9a-f]{64})$ ]] || reject
image=${BASH_REMATCH[1]}
[[ -f $repo/HEAD && -d $repo/objects && ! -e $repo/.git && ! -L $repo/.git ]] || reject

# Resolve the service identity from trusted account data, never the caller's
# environment. Restrict HOME syntax also for systemd's ExecStopPost parser.
account=$(/usr/bin/timeout -k 0.2s 0.8s /usr/bin/env -i PATH="$PATH" LC_ALL=C \
    /usr/bin/getent passwd "$EUID") || reject
IFS=: read -r _ _ account_uid _ _ home _ <<< "$account"
[[ $account_uid == "$EUID" && $home =~ ^/[a-zA-Z0-9_./-]+$ && -d $home && $home != "$repo" && $home != "$repo/"* ]] || reject
[[ $(/usr/bin/realpath -e -- "$home") == "$home" ]] || reject
runtime=/run/user/$EUID
[[ -d $runtime ]] || reject bus
[[ ! -L $runtime && $(/usr/bin/stat -c '%u %a' -- "$runtime") == "$EUID 700" ]] || reject
[[ -S $runtime/bus ]] || reject bus
clean=(/usr/bin/env -i "PATH=$PATH" LC_ALL=C "HOME=$home" "XDG_RUNTIME_DIR=$runtime"
    "DBUS_SESSION_BUS_ADDRESS=unix:path=$runtime/bus")

IFS= read -r token < /proc/sys/kernel/random/uuid || reject
[[ $token =~ ^[0-9a-f-]{36}$ ]] || reject
name=nightcrew-history-$token
# A transient user service, not the calling shell, owns the container's
# lifetime. Keep Podman/conmon/container in its cgroup; conmon also has a
# runtime deadline. ExecStopPost removes storage even after client death.
cleanup="${clean[*]} /usr/bin/podman rm --force --ignore --time 0 $name"

git=(/usr/bin/env -i "PATH=$PATH" LC_ALL=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
    GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/dev/null GIT_ALLOW_PROTOCOL=
    GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0
    /usr/bin/git --git-dir="$repo" -c "safe.directory=$repo" -c core.commitGraph=false)
# One timeout group covers both object validation and the streaming archive.
# The fixed bash program receives an argv array, never repository shell text.
reply=$(
    /usr/bin/timeout -k 0.2s 6s /bin/bash -p -c '
        sha=$1; shift
        format=$("$@" rev-parse --show-object-format) || exit 1
        case "$format:${#sha}" in sha1:40|sha256:64) ;; *) exit 1;; esac
        [[ $("$@" cat-file -t "$sha") == commit ]] || exit 1
        exec "$@" archive --format=tar "$sha"
    ' history-archive "$sha" "${git[@]}" </dev/null |
    /usr/bin/timeout -k 0.2s 7s "${clean[@]}" /usr/bin/systemd-run --user \
        --quiet --wait --pipe --collect --unit="$name" \
        --property=RuntimeMaxSec=5s --property=TimeoutStartSec=1s --property=TimeoutStopSec=1s \
        --property=WorkingDirectory=/ --property=KillMode=control-group \
        --property=MemoryMax=512M --property=TasksMax=128 \
        --property=CPUQuota=100% --property="ExecStopPost=$cleanup" \
        "${clean[@]}" /usr/bin/podman --default-mounts-file=/dev/null run \
        --hooks-dir="${script%/*}" --name="$name" --rm --pull=never --interactive \
        --cgroups=disabled --timeout=4 --stop-timeout=0 --restart=no --network=none \
        --pid=private --ipc=private --uts=private --cap-drop=all --security-opt=no-new-privileges \
        --read-only --read-only-tmpfs=false --tmpfs=/tmp:rw,nosuid,nodev,size=64m \
        --image-volume=ignore --systemd=false --http-proxy=false --log-driver=none \
        --ulimit=core=0:0 "$image" |
    { /usr/bin/head -c 6 || exit 1; /usr/bin/cat >/dev/null; } | /usr/bin/od -An -v -tx1
) || reject pipeline

# Match bytes, not trimmed text. Allow a bare token or one trailing LF.
case $reply in
    ' 70 61 73 73'|' 70 61 73 73 0a') result=pass ;;
    ' 66 61 69 6c'|' 66 61 69 6c 0a') result=fail ;;
    ' 73 6b 69 70'|' 73 6b 69 70 0a') result=skip ;;
    *) reject result ;;
esac
printf '{"sha":"%s","result":"%s"}\n' "$sha" "$result"
