# Builds, stores and F-Droid

Read when changing build scripts, toolchain pins, Cargo or lockfiles, or store packaging. Releases: `RELEASING.md`. Native shell: `tauri/AGENTS.md`.

## Hosts in `src/` (Tauri build allowlist)

`build/tauri/prepare-tauri-frontend.mjs` scans every `.html`, `.js`, `.css` and `.mjs` file under `src/` (comments and placeholder text included) for `http(s)://` URLs and fails the Android, Windows, macOS, Linux and iOS builds when a host is not in `allowedRemoteHosts`. It is not caught by dev-server testing, only by CI. So:

- Never write a full `https://host/...` URL in a comment, JSDoc example or placeholder unless the host is really used and approved. Describe it in words (`a /path/ page on host www.<name>.com`) or use a host already in `allowedRemoteHosts`.
- When code really needs a new host, add it to `allowedRemoteHosts` in the same change, with a comment saying why.
- Before pushing any change that adds a URL string under `src/`, run `cd build/tauri && npm ci && node prepare-tauri-frontend.mjs --android` (or grep the diff for `https\?://`) and confirm no "Unapproved external URLs" error.

## Local store builds

Release signing secrets live in the gitignored `.env` at the repo root (`ANDROID_KEYSTORE_FILE`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, etc.). `build/build-tauri.mjs` loads it automatically, but only for variables not already set in the environment. Do not export, override, or generate substitute keystores. Just run, e.g., the Play build:

```bash
node build/build-tauri.mjs android --channel=play > /tmp/play-build.log 2>&1
```

For a local debuggable build (WebView attachable over CDP, e.g. for the Android TV emulator), add `--debug`: `node build/build-tauri.mjs android --debug` writes `dist/MajesticTab-android-debug.apk` without signing, even with the keystore configured. It is debug-signed, so `adb uninstall net.zathu.majestictab` first when a release build is installed. Never use it in workflows. Then `adb forward tcp:9444 localabstract:webview_devtools_remote_$(adb shell pidof net.zathu.majestictab)` and `CDP_PORT=9444 python3 tests/cdp.py ...`. Fixtures load with `?test=<file>&test_base=http://localhost:8000/tests/` after `adb reverse tcp:8000 tcp:8000` (loopback bases only).

The Android launch theme (dark window and system-splash background, empty splash icon, so the launch is not white) is written into the generated project by `build/build-tauri.mjs` (`launch_ground`, `#111724`, the default theme's ground); keep it in step if the default theme's ground changes. iOS does the same with `build/tauri/ios-LaunchScreen.storyboard`, copied over the generated `LaunchScreen.storyboard` before `xcodegen` (a plain `tauri ios build` does not run that copy, so copy the file by hand for a simulator build).

Outputs land in `dist/` (`MajesticTab-android.aab`, `.apk`, `-symbols.zip`). Never print `.env` values.

`node build/bump-version.mjs [version]` does the bump (CI runs it after each release; see `RELEASING.md`). By hand, when bumping `version` in `build/tauri/src-tauri/tauri.conf.json`, also set `bundle.android.versionCode` in `tauri.android.conf.json` to `major * 1000000 + minor * 1000 + patch` (1.2.13 is 1002013). F-Droid reads it with a regex and cannot run that formula; Android builds fail if the two disagree. The `play` channel builds one APK and AAB carrying arm64-v8a, armeabi-v7a and x86_64, with its own versionCode (the plain `versionCode` for a release, `versionCode * 1000 + slot` for a beta; `build/play-version-code.mjs`, `RELEASING.md`), so betas and releases of one version can all go to Play. The `fdroid` channel (no Google Play services, no self-update) uses F-Droid's ABI split: one APK per ABI, built with `--abi=armeabi-v7a|arm64-v8a|x86_64` (required for that channel), each with versionCode `10 * <versionCode> + n` (armeabi-v7a 1, arm64-v8a 2, x86_64 4; the recipe's `VercodeOperation` computes the same, and the order makes the highest code the best ABI a device runs). Without a keystore (F-Droid's build) each is unsigned, `dist/MajesticTab-android-unsigned.apk`; the release workflow builds all three with the keystore (`android-no-gms` matrix), giving the signed `MajesticTab-<version>-android-no-gms-no-update-<abi>.apk` on the GitHub release, which F-Droid verifies its own build against (`binary:` per build in the recipe). There is no combined no-gms APK.

**The no-gms build and F-Droid's recipe must stay in lockstep.** F-Droid rebuilds the `fdroid` channel from source with the recipe at https://gitlab.com/corey.garst/fdroiddata/-/raw/net.zathu.majestictab/metadata/net.zathu.majestictab.yml (branch `net.zathu.majestictab` of our fdroiddata fork; the checkout is `~/code/fdroiddata`) and compares it against the signed no-gms APK in the GitHub release, so the two must produce an identical, deterministic build. Anything that can change the output has to match on both sides: Rust toolchain version, NDK version, JDK, Node major, lockfiles, build flags and the `build-tauri.mjs` invocation (`android --channel=fdroid --abi=<abi>`). The recipe installs Node, the JDK and `rustup` from Debian (`apt`) rather than downloading tarballs or running `curl | sh`, as F-Droid asked. `build.yml`'s `android-no-gms` job mirrors those pins, so when changing either side (a toolchain bump, a new build step, a changed build script), review and update the other in the same change. Changing the recipe needs the user's approval; propose the edit instead of pushing it. Verify with a local `fdroid build` and a diff against the CI APK.

## Apple stores (App Store Connect)

Signing material lives in the gitignored `.env`, like the Android keystore, and is never printed: `ASC_KEY_ID`, `ASC_ISSUER_ID` and `ASC_KEY_PATH` (or `ASC_KEY_CONTENT`) for the App Store Connect API key, `APPLE_DEVELOPMENT_TEAM` / `APPLE_TEAM_ID` for the team, and for the Mac `APPLE_SIGNING_IDENTITY` (an "Apple Distribution" certificate for `--appstore`), `MACOS_DEVELOPER_ID_IDENTITY` (a "Developer ID Application" certificate for direct DMG builds), `MACOS_INSTALLER_IDENTITY` (a "3rd Party Mac Developer Installer" certificate) and `MACOS_PROVISIONING_PROFILE` (a Mac App Store profile for net.zathu.majestictab, with the iCloud container). Do not create or export certificates for the user.

- **iOS:** without `--channel`, `build-tauri.mjs ios` builds the `ios-source` channel (self-update off) for the builder's own device; it is never published. `IOS_EXPORT_METHOD=app-store-connect IOS_BUILD_NUMBER=<n> node build/build-tauri.mjs ios --channel=appstore-ios` writes `dist/MajesticTab-ios.ipa` (Xcode's automatic signing for `APPLE_DEVELOPMENT_TEAM`). `CFBundleVersion` is the app version unless `IOS_BUILD_NUMBER` is set; App Store Connect refuses a second upload of the same version with the same build number, so raise it for every upload of one version. The app is universal (`TARGETED_DEVICE_FAMILY: "1,2"` in `ios-project.yml`): iPhone only is not a choice.
- **Mac:** `node build/build-tauri.mjs macos --channel=appstore-mac --appstore` signs the sandboxed `.app` and, with `MACOS_INSTALLER_IDENTITY`, writes `dist/MajesticTab-appstore.pkg` (`productbuild`). `APPLE_TEAM_ID` adds the application and team identifiers to the entitlements, and `MACOS_PROVISIONING_PROFILE` embeds the profile.
- **Upload:** `bundle exec fastlane ios release` and `mac release` upload the build to TestFlight, create or update the App Store version, sync version metadata and release notes, attach the build and submit for App Review (`skip_upload:true` skips re-uploading when a build is already in TestFlight). `ios beta` and `mac beta` upload to TestFlight only; `ios listing` and `mac listing` sync text, promotional text and screenshots without submitting.
- Simulator builds for screenshots: `support/tools/simulator_screenshots.py` builds and drives them (see its header); `agent-device` rotates, folds the Duo and sets the iPad to Full Screen Apps.

## Google client IDs injected at build time

`src/googleTvClient.js` (the Android TV device-flow client) is empty in the repository. `prepare-tauri-frontend.mjs` fills it from `GOOGLE_TV_CLIENT_ID` and `GOOGLE_TV_CLIENT_SECRET` (`.env` locally, repo secrets in `build.yml` and `store-build.yml`) for Android builds with the Drive capability, and removes the file everywhere else, including channels without Drive. A new build job that makes a Drive-enabled Android build must pass both secrets.

## Keeping non-Android platform code out of the F-Droid build

F-Droid's recipe deletes `build/tauri/plugins` before building (its source scan rejects iOS crates and the Google Play services plugin), but Cargo needs every `path = "../plugins/..."` dependency in `Cargo.toml` to exist, even under a `[target.'cfg(...)'.dependencies]` section that Android never compiles. So a platform-specific plugin crate must be removed from `Cargo.toml` by `rewriteCargoToml` in `build/cargo-toml.mjs` before Cargo runs (F-Droid failed with "no matching package named `tauri-plugin-apple-nav` found" when `apple-nav` was added and only the old iOS plugin names were stripped).

- Name new Apple or iOS plugin crates `tauri-plugin-ios-*` or `tauri-plugin-apple-*`: the Android rewrite strips those by pattern. A plugin with another name needs its own rule in `cargo-toml.mjs`, and a plugin for another OS (Windows, Linux) needs one too if it is a local path crate.
- Keep the plugin's `lib.rs` registration under `#[cfg(target_os = ...)]`, and its capability file under `capabilities/` with `"platforms"` set, as `apple-nav.json` and `ios-fold.json` do.
- Before pushing a change that adds a local plugin crate or path dependency, copy `build/` to a scratch directory, delete `build/tauri/plugins` there, run `node build/cargo-toml.mjs fdroid android` and then `cargo metadata --format-version 1 --manifest-path build/tauri/src-tauri/Cargo.toml --filter-platform armv7-linux-androideabi > /dev/null`. It must resolve. `cargo-toml.mjs` rewrites the file it sits next to, so never run it in the real tree.
- F-Droid builds a tagged commit, so the fix reaches it only with a new release; the recipe's `commit:` for the failing version must point at a commit that has the fix (or the version must be re-cut).

## Flatpak build

The Linux build (`node build/build-tauri.mjs linux`, and CI) compiles the app inside the GNOME SDK from `build/tauri/flatpak/manifest.yml`. The build step has network access (`--share=network`), and npm and Cargo download the versions in `package-lock.json` and `src-tauri/Cargo.lock`.

## Stem splitting (Windows x64, macOS arm64, iOS, Android arm64)

The `stem-split` Cargo feature (channel capability `stemSplit`, on for `direct`, `msstore`, `play`, `ios-source` and `appstore-ios`) adds the separator (`build/tauri/separator`, ported in part from Demucs) with ONNX Runtime. The targets are Windows x64, macOS on Apple silicon and iOS (Core ML) and Android arm64 (CPU): `src-tauri/build.rs` sets `cfg(stem_split)` for them, and the same list is in the dependency sections of `src-tauri/Cargo.toml`. `cargo-toml.mjs` removes the dependencies for channels without the capability. F-Droid does not take ONNX Runtime's prebuilt library, and `appstore-mac` stays off while its minimum is macOS 12.0.

- **Windows:** ONNX Runtime's `dxcompiler.dll` and `webgpu_dawn.dll` must ship beside the app, so `build-tauri.mjs` builds with `--no-bundle`, copies them to a staging folder and then runs `tauri bundle` with them as resources. The `msstore` package gets them copied into its layout. A plain `npm run tauri -- build` makes an installer without them.
- **macOS:** ONNX Runtime needs macOS 13.4, so `build-tauri.mjs` raises the minimum of Apple silicon builds that split. The Intel build keeps the old minimum.
- **iOS:** the model runs in the app, since iOS allows no second process, so ONNX Runtime's one environment is made once and kept. Core ML is limited to the processor and Neural Engine (on an iPhone 15 Pro: as fast as with the graphics chip, 1.6 GB instead of 4.1 GB, no memory entitlement, no leak per session). `stem_split_ios.rs` checks free memory first and, on iOS 26 and newer, runs a continued processing task so a split goes on when the app is left. ONNX Runtime needs iOS 15.1. The static library's frameworks and the task's identifier are in `ios-project.yml` (and `ios-Info.plist`).
- **Android:** the model runs in `StemService` (`android-StemService.kt`) in the `:split` process, which loads the app's library again and calls into `stem_split.rs` through JNI. `build-tauri.mjs` adds the service, its manifest entry and the `@stemSplit` block of `MainActivity` on channels that split, and removes them elsewhere. Devices with less than 8 GB of memory are not offered it. Android's webview cannot send raw bytes over Tauri's IPC, so the audio goes as base64.
- **Android emulator on Apple silicon:** it claims Arm's SME and cannot run it, so ONNX Runtime needs the session option `mlas.disable_kleidiai` = `1` for a test build there. Do not ship that.

**The app brings no audio encoder.** Stems are written as AAC with the webview's own (WebCodecs, `src/audioSync/aacFile.js`), so do not add an LGPL or patent-licensed encoder for it. Where a webview cannot encode AAC, the Split into stems button stays hidden.

**AAC differs by webview** (`aacFile.js` handles both): WebKit returns the encoder's whole ES descriptor where Chromium returns the AudioSpecificConfig, and Apple's decoder leaves out its own 2112 samples on top of the edit list unless the file has the `roll` sample group.

The model is the asset of this repository's `model-htdemucs-6s-split-1` release, a prerelease that is never marked latest (the updater reads the latest release). `build/tauri/separator/export_model.py` makes it; a new export gets a new release and file name, and its size and SHA-256 go into `separator/src/model.rs`. Its tests run from `src-tauri` with `cargo test -p separator`.

## AppImage

`node build/build-tauri.mjs linux --channel=appimage` builds the self-updating AppImage for the host architecture (CI builds x86_64 and ARM64, the latter on ubuntu-22.04-arm) with Tauri's own bundler (not the Flatpak path), on the host: it needs the webkit2gtk 4.1 and GTK 3 dev packages (see build.yml's `appimage` job, which runs on ubuntu-22.04 for an older glibc). With `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_UPDATER_PUBKEY` set it also writes the `.AppImage.sig`; `name-release-assets.mjs` renames both to `MajesticTab-<version>-linux-<x86_64|aarch64>.AppImage`, and `make-update-manifest.mjs` puts them in `latest.json` as `linux-x86_64` and `linux-aarch64`. `self_update.rs` reports "native" only when `APPIMAGE` is set, so the Flatpak (flatpak channel) never self-updates.
