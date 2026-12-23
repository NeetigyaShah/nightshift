#!/usr/bin/env bash
# Called by start.ps1 inside WSL: copies the program files into the Linux home folder, then starts NightCrew.
set -euo pipefail
source=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# Only the program is copied: never node_modules, Git history or private files.
mkdir -p ~/nightcrew
tar -C "$source" -cf - start.sh package.json package-lock.json src scripts targets | tar -C ~/nightcrew -xf -
cd ~/nightcrew
exec bash start.sh "$@"
