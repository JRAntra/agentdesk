#!/bin/bash
set -euo pipefail

mac_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
desk_dir="$(cd "$mac_dir/.." && pwd -P)"
dist="$desk_dir/dist"
node_path="$(node -p 'process.execPath')"
node_deps="$(otool -L "$node_path" | tail -n +2)"

while IFS= read -r dependency; do
    dependency="${dependency#"${dependency%%[![:space:]]*}"}"
    dependency="${dependency%% (compatibility version*}"
    case "$dependency" in
        /usr/lib/*|/System/Library/*|"") ;;
        *) printf 'Node has an unbundled dependency: %s\n' "$dependency" >&2; exit 1 ;;
    esac
done <<< "$node_deps"

for asset in index.html app.js app.css; do
    if [[ ! -f "$dist/$asset" ]]; then
        printf 'Missing web asset: %s\n' "$dist/$asset" >&2
        exit 1
    fi
done
modules=(store.mjs roles.mjs events.mjs effort.mjs catalog.mjs routes.mjs dispatch.mjs desktop.mjs queue.mjs worker.mjs policy.mjs delivery.mjs accounts.mjs login.mjs executor.mjs bridge.mjs privacy.mjs mcp.mjs bridge-cli.mjs chat.mjs)
for module in "${modules[@]}"; do
    if [[ ! -f "$desk_dir/$module" ]]; then
        printf 'Missing store module: %s\n' "$desk_dir/$module" >&2
        exit 1
    fi
done

staging="$(mktemp -d "$dist/.agent-desk.XXXXXX")"
trap 'rm -rf "$staging"' EXIT
app="$staging/AgentDesk.app"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources/Web" "$contents/Helpers"
cp "$node_path" "$contents/Helpers/node"
cp "$dist/index.html" "$dist/app.js" "$dist/app.css" "$contents/Resources/Web/"
for module in "${modules[@]}"; do
    cp "$desk_dir/$module" "$contents/Resources/"
done
cp "$dist/mcp-sdk.mjs" "$contents/Resources/"
"$contents/Helpers/node" "$contents/Resources/mcp.mjs" --project "$desk_dir" < /dev/null
plist="$contents/Info.plist"
plutil -create xml1 "$plist"
plutil -insert CFBundleName -string AgentDesk "$plist"
plutil -insert CFBundleDisplayName -string AgentDesk "$plist"
plutil -insert CFBundleIdentifier -string com.jrantra.agentdesk "$plist"
plutil -insert CFBundleExecutable -string AgentDesk "$plist"
plutil -insert CFBundlePackageType -string APPL "$plist"
plutil -insert CFBundleVersion -string 8 "$plist"
plutil -insert CFBundleShortVersionString -string 2.2 "$plist"
plutil -insert LSMinimumSystemVersion -string 11.0 "$plist"
plutil -insert NSHighResolutionCapable -bool YES "$plist"
plutil -insert NSAppleEventsUsageDescription -string "Open Terminal to sign in to the selected platform account." "$plist"
plutil -insert NSMicrophoneUsageDescription -string "Dictate messages to the project Tech Leader." "$plist"
plutil -insert NSSpeechRecognitionUsageDescription -string "Convert your dictated messages to text before you send them." "$plist"
if [[ -f "$dist/AgentDesk.icns" ]]; then
    cp "$dist/AgentDesk.icns" "$contents/Resources/AgentDesk.icns"
else
    swift -module-cache-path "$staging/ModuleCache" "$mac_dir/icon.swift" "$contents/Resources/AgentDesk.icns"
fi
plutil -insert CFBundleIconFile -string AgentDesk.icns "$plist"

swiftc -O -module-cache-path "$staging/ModuleCache" -target "$(uname -m)-apple-macos11.0" \
    "$mac_dir/main.swift" -o "$contents/MacOS/AgentDesk"

"$contents/Helpers/node" --version >/dev/null
plutil -lint "$plist"
codesign --force --sign - "$contents/Helpers/node"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
if [[ -e "$dist/AgentDesk.app" ]]; then
    mv "$dist/AgentDesk.app" "$staging/previous.app"
fi
if ! mv "$app" "$dist/AgentDesk.app"; then
    if [[ -e "$staging/previous.app" ]]; then
        mv "$staging/previous.app" "$dist/AgentDesk.app"
    fi
    exit 1
fi
printf '%s\n' "$dist/AgentDesk.app"
