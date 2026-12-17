#!/bin/bash
# Builds the debuggable Android APK, arm64 only (`node build/build-tauri.mjs android --debug --arm64`: debug-signed, its
# WebView attachable over CDP) and installs it on a device over adb, USB or wireless. The APK is also left in dist/.
#
#   build/build-android-userdebug.sh                    build, install and start the app
#   build/build-android-userdebug.sh --no-run           build and install only
#   build/build-android-userdebug.sh --no-install       build the APK only
#   build/build-android-userdebug.sh --no-build         install the APK already in dist/ without rebuilding
#   build/build-android-userdebug.sh --serial=<device>  which device, when adb lists more than one (never guessed: a TV counts)
#   build/build-android-userdebug.sh --replace          if the installed app is signed with another key, uninstall it first. THIS
#                                             DELETES THE APP'S DATA on the device, so it is never done without the flag
#
# Needs node, the Android SDK and NDK, and a JDK (see build/AGENTS.md). Works in Git Bash on Windows, macOS and Linux.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_ID="net.zathu.majestictab"
APK="$ROOT_DIR/dist/MajesticTab-android-debug.apk"
LOCK="$ROOT_DIR/build/tauri/src-tauri/Cargo.lock"

BUILD=1
INSTALL=1
RUN=1
REPLACE=0
SERIAL=""
for arg in "$@"; do
    case "$arg" in
        --no-build) BUILD=0 ;;
        --no-install) INSTALL=0; RUN=0 ;;
        --no-run) RUN=0 ;;
        --replace) REPLACE=1 ;;
        --serial=*) SERIAL="${arg#--serial=}" ;;
        *) echo "Unknown option $arg. The options are listed at the top of $0." >&2; exit 2 ;;
    esac
done

# The Android SDK: the environment's, else where Android Studio puts it
if [ -z "${ANDROID_HOME:-}" ]; then
    for dir in "${ANDROID_SDK_ROOT:-}" "${LOCALAPPDATA:-}/Android/Sdk" "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do
        if [ -d "$dir/platform-tools" ]; then export ANDROID_HOME="$dir"; break; fi
    done
fi
ADB=adb
for candidate in "${ANDROID_HOME:-}/platform-tools/adb" "${ANDROID_HOME:-}/platform-tools/adb.exe"; do
    if [ -x "$candidate" ]; then ADB="$candidate"; break; fi
done

# The device is settled before the long build, so a missing one is said at once
if [ "$INSTALL" = 1 ]; then
    command -v "$ADB" >/dev/null || { echo "adb was not found: install the Android platform tools." >&2; exit 1; }
    ready="$("$ADB" devices | tr -d '\r' | awk 'NR > 1 && $2 == "device" { print $1 }')"
    if [ -z "$SERIAL" ]; then
        if [ -z "$ready" ]; then
            echo "No device is connected and authorised. Plug one in with USB debugging on, or use wireless debugging (adb pair, then adb connect)." >&2
            "$ADB" devices >&2
            exit 1
        fi
        if [ "$(printf '%s\n' "$ready" | wc -l)" -gt 1 ]; then
            printf 'More than one device is connected. Pick one with --serial=:\n%s\n' "$ready" >&2
            exit 1
        fi
        SERIAL="$ready"
    elif ! printf '%s\n' "$ready" | grep -qxF "$SERIAL"; then
        echo "$SERIAL is not connected and authorised." >&2
        exit 1
    fi
    echo "Device: $("$ADB" -s "$SERIAL" shell getprop ro.product.model | tr -d '\r') ($SERIAL)"
fi

if [ "$BUILD" = 1 ]; then
    # An Android build rewrites the dependencies for its platform: build-tauri.mjs restores Cargo.toml, and the lock file
    # is put back here, whether or not the build succeeds
    saved="$(mktemp)"
    cp "$LOCK" "$saved"
    trap 'cp "$saved" "$LOCK"; rm -f "$saved"' EXIT
    (cd "$ROOT_DIR" && node build/build-tauri.mjs android --debug --arm64)
fi
[ -f "$APK" ] || { echo "There is no dist/$(basename "$APK"). Run without --no-build." >&2; exit 1; }
[ "$INSTALL" = 1 ] || { echo "Built $APK"; exit 0; }

echo "Installing…"
if ! output="$("$ADB" -s "$SERIAL" install -r -d "$APK" 2>&1)"; then
    case "$output" in
        *INSTALL_FAILED_UPDATE_INCOMPATIBLE*|*"signatures do not match"*)
            if [ "$REPLACE" != 1 ]; then
                echo "The installed $APP_ID is signed with another key, so Android will not update it." >&2
                echo "Run again with --no-build --replace to uninstall it first. That DELETES the app's data on the device:" >&2
                echo "back up anything that is only there (Settings > Backup) before you do." >&2
                exit 1
            fi
            echo "Uninstalling $APP_ID (its data goes with it)…"
            "$ADB" -s "$SERIAL" uninstall "$APP_ID"
            "$ADB" -s "$SERIAL" install "$APK"
            ;;
        *) echo "$output" >&2; exit 1 ;;
    esac
fi
echo "Installed the debug build of $APP_ID."

if [ "$RUN" = 1 ]; then
    "$ADB" -s "$SERIAL" shell monkey -p "$APP_ID" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1
fi
