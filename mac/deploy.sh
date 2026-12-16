#!/bin/bash
# Deploys the latest main as ~/Applications/AgentDesk.app and removes every older copy of the app and its leftover caches.
# Project data (desk.sqlite, accounts, settings) is kept. Removed apps go to the Trash.
#   bash mac/deploy.sh                       pull main, build, install, clean up (asks before deleting)
#   bash mac/deploy.sh --yes                 do not ask
#   bash mac/deploy.sh --reset-permissions   also forget old folder-access grants once (after switching signing identity)
set -euo pipefail

# git pull may rewrite this file while bash is still reading it, so run from a copy.
if [[ -z "${AGENT_DESK_DEPLOY_DIR:-}" ]]; then
    copy="$(mktemp -t agentdesk-deploy)"
    cp "${BASH_SOURCE[0]}" "$copy"
    AGENT_DESK_DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)" exec bash "$copy" "$@"
fi
trap 'rm -f "${BASH_SOURCE[0]}"' EXIT

yes=0 reset=0
for arg in "$@"; do
    case "$arg" in
        --yes|-y) yes=1 ;;
        --reset-permissions) reset=1 ;;
        *) printf 'Unknown option: %s\n' "$arg" >&2; exit 2 ;;
    esac
done
[[ "$(uname)" == Darwin ]] || { printf 'Run this on macOS.\n' >&2; exit 1; }

desk_dir="$AGENT_DESK_DEPLOY_DIR"
bundle_id=com.jrantra.agentdesk
target="$HOME/Applications/AgentDesk.app"
data="${AGENT_DESK_HOME:-$HOME/Library/Application Support/AgentDesk}"
confirm() { (( yes )) && return 0; read -r -p "$1 [y/N] " reply; [[ "$reply" == [yY]* ]]; }
step() { printf '\n==> %s\n' "$1"; }

step "Updating to the latest main"
cd "$desk_dir"
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
    printf 'Uncommitted changes in %s; commit or stash them first.\n' "$desk_dir" >&2
    exit 1
fi
git fetch origin main
git checkout main
git pull --ff-only origin main

step "Building"
security find-identity -p codesigning 2>/dev/null | grep -qF '"AgentDesk Local' || bash mac/identity.sh
npm ci
npm run mac

step "Stopping the running app"
running=0
if [[ -f "$data/desk.sqlite" ]]; then
    running="$(node -e '
        const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync(process.argv[1], { readOnly: true });
        console.log(db.prepare("SELECT COUNT(*) n FROM requirements WHERE state=?").get("running").n);' "$data/desk.sqlite" 2>/dev/null || echo 0)"
fi
if (( running > 0 )) && ! confirm "$running requirement(s) are running and will be interrupted (retry them later). Continue?"; then
    printf 'Stopped. The new build is at %s/dist/AgentDesk.app\n' "$desk_dir"
    exit 1
fi
osascript -e "quit app id \"$bundle_id\"" >/dev/null 2>&1 || true
pkill -f "AgentDesk.app/Contents/Helpers/node" 2>/dev/null || true
sleep 2
pkill -9 -f "AgentDesk.app/Contents/Helpers/node" 2>/dev/null || true

step "Finding older copies of the app"
old=()
add() {
    local p="$1"
    [[ -d "$p" && "$p" != "$desk_dir/dist/AgentDesk.app" && "$p" != "$HOME/.Trash/"* && "$p" != "$desk_dir/dist/.agent-desk."* ]] || return 0
    for o in "${old[@]-}"; do [[ "$o" == "$p" ]] && return 0; done
    old+=("$p")
}
while IFS= read -r p; do add "$p"; done < <(mdfind "kMDItemCFBundleIdentifier == '$bundle_id'" 2>/dev/null)
for p in /Applications/AgentDesk*.app "$HOME"/Applications/AgentDesk*.app "$HOME"/Desktop/AgentDesk*.app "$HOME"/Downloads/AgentDesk*.app; do add "$p"; done
shopt -s nullglob
caches=("$desk_dir"/dist/.agent-desk.* "$data"/runs/* "${TMPDIR:-/tmp}"/AgentDesk-* "${TMPDIR:-/tmp}"/agentdesk-session-*)
shopt -u nullglob
printf 'Apps to move to the Trash (%d):\n' "${#old[@]}"; printf '  %s\n' "${old[@]-}"
printf 'Caches to delete: %d (isolated run copies, build and session leftovers)\n' "${#caches[@]}"
printf 'Kept: %s (projects, accounts, settings)\n' "$data/desk.sqlite"
if (( ${#old[@]} + ${#caches[@]} )) && confirm "Delete these?"; then
    for p in "${old[@]-}"; do
        [[ -n "$p" ]] || continue
        mv "$p" "$HOME/.Trash/$(basename "$p" .app)-$(date +%s)-$RANDOM.app" 2>/dev/null || rm -rf "$p"
    done
    rm -rf "${caches[@]-}"
fi

step "Installing $target"
mkdir -p "$HOME/Applications"
rm -rf "$target"
mv "$desk_dir/dist/AgentDesk.app" "$target"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$target" >/dev/null 2>&1 || true
(( reset )) && tccutil reset All "$bundle_id" || true

step "Opening"
open "$target"
printf 'Deployed %s (%s)\n' "$(git log -1 --format='%h %s')" "$target"
