#!/bin/bash
# Builds the iOS app with developer tools (Web Inspector and the debug bridge), signed for development, and installs it
# on a paired device over the installed app, which keeps the app's data. For your own devices only, never distributed.
#
#   build/build-ios-debug.sh [device-udid]
#
# APPLE_DEVELOPMENT_TEAM (your Apple developer team id) and, optionally, IOS_DEVICE_UDID (the device to install on)
# come from the environment or else from the gitignored .env at the repository root. With no device it only builds.
# `xcrun devicectl list devices` lists them. Turn off automatic updates for the app in TestFlight, or it may replace
# this build.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"

# One value from .env, which is read and not run: other lines there are none of this script's business
from_env_file() {
    [ -f "$root/.env" ] || return 0
    sed -nE "s/^[[:space:]]*(export[[:space:]]+)?$1=//p" "$root/.env" | tail -n 1 | tr -d "\r\"'"
}

team="${APPLE_DEVELOPMENT_TEAM:-$(from_env_file APPLE_DEVELOPMENT_TEAM)}"
[ -n "$team" ] || { echo "Set APPLE_DEVELOPMENT_TEAM in the environment or in .env" >&2; exit 1; }
device="${1:-${IOS_DEVICE_UDID:-$(from_env_file IOS_DEVICE_UDID)}}"
export APPLE_DEVELOPMENT_TEAM="$team"
cd "$root/build/tauri"
export CARGO_TARGET_DIR="$PWD/target"

npm run ios:sync

# Tauri gives the team to the app's target alone, and the share extension does not sign without one
TEAM="$team" python3 - <<'PY'
import os
path = 'src-tauri/gen/apple/project.yml'
text = open(path).read()
marker = '        PRODUCT_NAME: ShareExtension\n'
if text.count(marker) != 1:
    raise SystemExit("ios-project.yml no longer has the share extension's PRODUCT_NAME line")
extra = f"        DEVELOPMENT_TEAM: {os.environ['TEAM']}\n        CODE_SIGN_STYLE: Automatic\n"
open(path, 'w').write(text.replace(marker, marker + extra))
PY
(cd src-tauri/gen/apple && xcodegen generate)

npm run prepare:frontend
# Not build-tauri.mjs: its iOS build does not turn the debug-tools feature on
npx tauri ios build --target aarch64 --debug --features debug-tools --export-method debugging --ci

ipa="$PWD/src-tauri/gen/apple/build/arm64/MajesticTab.ipa"
echo "Built $ipa"
[ -n "$device" ] || exit 0

xcrun devicectl device install app --device "$device" "$ipa"

cat <<EOF2

Installed. To debug, open MajesticTab on the device, then either:
  Web Inspector: turn on Settings > Apps > Safari > Advanced > Web Inspector, plug in, and use Safari's Develop menu.
  Debug bridge:  plug in (it listens on the device's loopback, so Wi-Fi does not reach it), then
                 iproxy -u $device 9655:9555
                 curl -s --data-binary 'document.title' http://127.0.0.1:9655/eval
                 (9655 because a build in the Simulator or on this Mac already holds 9555)
  System log:    idevicesyslog -u $device      (add -n over Wi-Fi). Memory kills say "exceeded mem limit".
EOF2
