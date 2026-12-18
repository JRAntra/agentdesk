#!/bin/bash
set -euo pipefail

mac_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
desk_dir="$(cd "$mac_dir/.." && pwd -P)"
dist="$desk_dir/dist"
name=AgentDesk
identifier=com.jrantra.agentdesk
if [[ "${AGENT_DESK_PREVIEW:-}" == 1 ]]; then
    name=AgentDesk-v7
    identifier=com.jrantra.agentdesk.workflowv7
fi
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
modules=("$desk_dir"/src/*.mjs)
[[ -f "$desk_dir/src/desktop.mjs" ]] || { printf 'Missing src/desktop.mjs\n' >&2; exit 1; }

staging="$(mktemp -d "$dist/.agent-desk.XXXXXX")"
trap 'rm -rf "$staging"' EXIT
app="$staging/AgentDesk.app"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources/Web" "$contents/Helpers"
cp "$node_path" "$contents/Helpers/node"
cp "$dist/index.html" "$dist/app.js" "$dist/app.css" "$contents/Resources/Web/"
cp "${modules[@]}" "$contents/Resources/"
cp "$dist/build-sources.json" "$contents/Resources/"
"$contents/Helpers/node" "$contents/Resources/mcp.mjs" --project "$desk_dir" < /dev/null
plist="$contents/Info.plist"
plutil -create xml1 "$plist"
plutil -insert CFBundleName -string "$name" "$plist"
plutil -insert CFBundleDisplayName -string "$name" "$plist"
plutil -insert CFBundleIdentifier -string "$identifier" "$plist"
plutil -insert CFBundleExecutable -string AgentDesk "$plist"
plutil -insert CFBundlePackageType -string APPL "$plist"
plutil -insert CFBundleVersion -string 11 "$plist"
plutil -insert CFBundleShortVersionString -string 3.1 "$plist"
plutil -insert LSMinimumSystemVersion -string 11.0 "$plist"
plutil -insert NSHighResolutionCapable -bool YES "$plist"
plutil -insert NSMicrophoneUsageDescription -string "Dictate messages to the project Tech Leader." "$plist"
plutil -insert NSSpeechRecognitionUsageDescription -string "Convert your dictated messages to text before you send them." "$plist"
folder_reason="AgentDesk reads and updates the project folders you add."
for key in NSDocumentsFolderUsageDescription NSDesktopFolderUsageDescription NSDownloadsFolderUsageDescription \
    NSRemovableVolumesUsageDescription NSNetworkVolumesUsageDescription; do
    plutil -insert "$key" -string "$folder_reason" "$plist"
done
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
# macOS remembers folder permissions per code signature. An ad-hoc signature changes on every build,
# so each new build asks again; a stable identity keeps the permission across builds.
identity="${AGENT_DESK_SIGN_IDENTITY:-}"
if [[ -z "$identity" ]]; then
    for candidate in "AgentDesk Local" "Apple Development" "Developer ID Application"; do
        identity="$(security find-identity -p codesigning 2>/dev/null | grep -F "\"$candidate" | head -n 1 | sed -E 's/^ *[0-9]+\) ([0-9A-F]{40}) .*/\1/')" || true
        [[ -n "$identity" ]] && break
    done
fi
if [[ -z "$identity" ]]; then
    identity="-"
    printf 'Warning: no code-signing identity found; signing ad hoc. macOS will ask for folder access again after each build.\n' >&2
    printf '         Run "bash mac/identity.sh" once to create a local identity.\n' >&2
fi
codesign --force --sign "$identity" --identifier "$identifier.node" "$contents/Helpers/node"
codesign --force --sign "$identity" --identifier "$identifier" "$app"
codesign --verify --deep --strict "$app"
if [[ -e "$dist/$name.app" ]]; then
    mv "$dist/$name.app" "$staging/previous.app"
fi
if ! mv "$app" "$dist/$name.app"; then
    if [[ -e "$staging/previous.app" ]]; then
        mv "$staging/previous.app" "$dist/$name.app"
    fi
    exit 1
fi
printf '%s\n' "$dist/$name.app"
