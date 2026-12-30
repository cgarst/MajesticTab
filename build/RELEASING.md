# Releasing

Read when cutting a release, writing release notes or maintaining the F-Droid recipe. Build details: `AGENTS.md` in this directory.

## Cutting a release

"Cut a release" (optionally with a version; default is the next patch) means the steps below, on `main` with a clean tree. Pushing a `v*` tag is what triggers `.github/workflows/release.yml` (GitHub release, updater manifest, Microsoft Store and App Store publishing), so it is the one outward-facing step.

1. Pick the version: next patch unless told otherwise, and confirm the previous tag is an ancestor of HEAD. Check `build/release-scope.json`: a listed version does not go to every channel.
2. Draft the notes from `git log <previous tag>..HEAD` per Release Notes below and **wait for the user's approval of the text**.
3. The version is already bumped: `bump-next` in `release.yml` bumps main to the next patch after every release, so main carries the version being released, with `support/listing/changelogs/<version>.txt` holding the default line "- Bug fixes and stability improvements" and its fastlane copies. For a minor or major release (or the very first bump), run `node build/bump-version.mjs <version>` first; it updates `version`, `bundle.android.versionCode`, the versionCode example in `build/AGENTS.md`, and creates the changelog file and its fastlane copies (the versionCode, and F-Droid's three per-ABI codes). The F-Droid recipe lives in F-Droid's `fdroiddata` repo (`metadata/net.zathu.majestictab.yml`), not here, and F-Droid's auto-update adds each new tag; before tagging, check whether the release needs a change to it (Maintaining the F-Droid recipe below).
4. Overwrite `support/listing/changelogs/<version>.txt` with the approved notes, run `node build/release-notes.mjs --write`, and commit both as `Release notes for <version>` (or `Bump to <version>` when step 3 ran the script).
5. Once the user has approved the notes, tag and push without asking again: asking to cut a release is the authorization. `git tag v<version>` on that commit, then `git push origin main v<version>`. Do not tag or push if the notes were never approved, and never move or delete a pushed tag.

## Limited releases (hotfixes for some channels)

To ship a fix to some channels only, give it the next patch number and list it in `build/release-scope.json`, for example `{ "1.3.4": ["fdroid"] }`, committed before the tag. The channels are `fdroid`, `msstore`, `appstore-ios` and `appstore-mac`; the desktop, Linux, Play and Flatpak builds only ship in a full release. A version that is not listed goes everywhere. Tag and push as usual.

- With `fdroid`, the GitHub release holds only the libre APKs, is not marked latest and has no `latest.json`, so updaters and download links stay on the last full release. Without it there is no GitHub release.
- `main` is bumped afterwards as usual, and other channels skip the number. No beta is triggered.
- The next full release's notes cover everything since the last **full** release, not since the limited one.

## After a release, and betas

- `bump-next` in `release.yml` runs after every channel's job succeeds and pushes `Bump to <next patch>` to main (with the workflow token, so it does not start an alpha build). It skips itself if main is already past the released version. It waits for every channel job to finish but runs as long as at least one of `publish-msstore`, `publish-appstore-ios`, `publish-appstore-mac` or `publish` succeeded, so one failed channel does not block the bump; re-run the failed job afterwards. If every channel fails, nothing is bumped. Immediately after `bump-next` (in a full release), `trigger-betas` dispatches `beta.yml` on `main` so testers get stable's features right away.
- `.github/workflows/beta.yml` builds main for iOS and macOS (`appstore-ios`, `appstore-mac`) on demand (Actions > Beta > Run workflow; tick Force to build an unchanged main) and uploads them with `fastlane ios beta` / `mac beta`. It skips the run when main has not moved since the `testflight-latest` tag, which the workflow moves after both uploads succeed. No updater sees these builds. The Apple builds go to App Store Connect only, uploaded without `TESTFLIGHT_GROUPS`, so nothing reaches external testers or Beta App Review. One-time setup: in App Store Connect create an internal TestFlight group (App Store Connect users only) and turn on Automatic distribution; both the iOS and macOS builds then land in it. "What to test" is the commit list since the last beta.
- `.github/workflows/libre-beta.yml` builds the signed Android libre APKs from main on demand (Actions > Libre beta > Run workflow). They stay workflow artifacts, so no updater sees them.
- Alpha builds Windows x64, Apple silicon Mac, Linux x86_64 and an arm64 Android APK. Windows ARM, Intel Mac, Linux ARM and the universal Android APK are built by `beta.yml` as workflow artifacts (and by every release), and iOS is compiled by the beta's TestFlight build. `build.yml`'s `targets` input holds the split.
- **Pinning a store release in review:** To keep a version in review on a commercial store while newer tags keep shipping elsewhere, set the matching repo variable (`PIN_APPSTORE_MAC`, `PIN_APPSTORE_IOS`, or `PIN_MSSTORE`) to the pinned version (e.g., `1.2.3`). On Apple stores, newer tags still upload to TestFlight (`beta`) and skip `submit_app_store_release` so the in-review submission is not cancelled; on the Microsoft Store, upload/submission is skipped. Clear or delete the variable to resume normal submissions.
- Build numbers for the appstore channels default to a UTC timestamp (`yydddHHMM`, year, day of year, hour, minute: nine digits, the most `build-tauri.mjs` accepts) in `store-build.yml`, shared by betas and releases, so a release build of a version always outranks its betas. Do not pass a small `build_number` by hand.
- **On a Mac, publish betas with `node build/beta-apple.mjs` first**, as GitHub often does not pick up the Apple jobs (they sit queued, then are cancelled). Commit and push, then run it. It builds and uploads the iOS and macOS betas as the workflow does and moves `testflight-latest` once both are up. `--check` says whether everything it needs is here; its header lists the `.env` names. It does not build the Android libre APKs: run the Beta workflow when those are wanted, and when the script cannot run here. The workflow also builds the Apple betas, so cancel its Apple jobs if the script has already uploaded them, and any Retry run waiting for it. Releases have no local fallback.
- The beta workflow fails if `tauri.conf.json` is not ahead of the newest `v*` tag (a released version's train is closed in App Store Connect). Fix: `node build/bump-version.mjs` on main.

## Release notes

`support/listing/changelogs/<version>.txt` (e.g. `1.0.9.txt`) is the single source of release notes. `build/release-notes.mjs` prints it for the current version and fails if it is missing, still the "Bug fixes and improvements." placeholder, over 1500 characters, or if a fastlane copy is missing or out of date. It feeds F-Droid, Flatpak metainfo, Microsoft Store (`msstore_listing.py`), the GitHub release body, and `latest.json`. `release.yml` fails the tag if the notes are not written. Alpha builds have no notes. A bump leaves the default line in the file, which the check accepts, so an unedited default would ship: always overwrite it when cutting.

F-Droid and Play read `fastlane/metadata/android/en-US/changelogs/<versionCode>.txt` from the repo, and **both show the same lines: the Android ones**, filtered as for `--platform android`. Those files are committed copies written by `node build/release-notes.mjs --write`; run it after every edit of the canonical file and never edit them by hand. (`short_description.txt` and `full_description.txt` one level up stay symlinks.) Older versions' changelogs remain symlinks.

- **Agents draft, a human approves.** When bumping the version (or when asked), draft the notes from `git log <previous tag>..HEAD` and show them in chat. Do not write or change the changelog file until the user approves the text. Never reuse the placeholder.
- **Only changes users notice:** new features, UX changes, fixes to behavior they could hit, new platforms or formats. Leave out CI, build, signing, store-listing, docs, refactor, dependency and version-bump commits.
- **Say what changed for whom:** when something did not work before, word it as new ("guests with control can now share a music pack's tab"). Check the previous tag's code rather than relying on the commit subject, and do not promise more than works (here the tab is shared, not the whole pack).
- **Platform filtering:** `release-notes.mjs --platform` keeps a line that names a platform (the `PLATFORM_TERMS` words, such as Windows, Linux, Android, iPhone, Mac) only for the platforms it names, and a line with iCloud, App Store or TestFlight and no platform name only for iOS and macOS. A leading platform list (`- Windows, iPhone and Android: ...`) is cut down to the target's own names, and iOS and macOS drop a line that still mentions Android. Start a platform-only line with the platform (`- Linux: ...`), one line per platform, and keep those words out of lines meant for everyone. F-Droid and Play get the Android lines. The GitHub release and `latest.json` show every line unfiltered. Before asking for approval, say which lines each channel will show.
- **Brief:** 1 to 5 plain-text lines starting with `- `, sentence case, no trailing periods, under 500 characters (F-Droid shows no more of its Android lines; a longer note, up to 1500, is fine when the user allows it), no markdown, no commit hashes. If nothing user-visible changed, write `- Bug fixes and stability improvements` (the check only rejects the exact placeholder sentence).
- Creating the new version's changelog file and its fastlane copies is part of the version bump (see `build/AGENTS.md`); leave previous versions' files in place.
- The Flatpak metainfo template (`build/tauri/flatpak/net.zathu.majestictab.metainfo.xml`) is filled in by `render-metainfo.mjs` from the version and these notes: add `fastlane/metadata/android/en-US/changelogs/<versionCode>.txt` for every version, or the Linux build fails.

## Maintaining the F-Droid recipe

The live recipe is `metadata/net.zathu.majestictab.yml` on `master` of F-Droid's `fdroiddata` (gitlab.com/fdroid/fdroiddata). Nothing here pushes to it: F-Droid's auto-update (`UpdateCheckMode: Tags`, `AutoUpdateMode: Version`) finds each new `v*` tag and adds the version by copying the previous build blocks with the new `versionName`, `versionCode` and `commit`. An ordinary release needs no work.

### Changes that require a merge request

Auto-update copies the old build steps, so anything else in the recipe changes only through a merge request to `fdroid/fdroiddata`, from a branch of our fork (`~/code/fdroiddata`) based on current upstream `master`:

- Toolchain: the Rust version, NDK, JDK, Node, or a Debian package the build needs
- Build steps: the `build-tauri.mjs` command or its flags, the channel, `sudo`, `prebuild`, environment variables, the output path, a new source library
- Source tree: renaming or removing a path in the recipe's `rm` list, or adding one F-Droid's scanner rejects
- Versions and releases: the ABI set, the versionCode scheme (`VercodeOperation`), the files or format `UpdateCheckData` reads, the tag format, the release APK names (`binary:`)
- Identity: the signing key (`AllowedAPKSigningKeys`), application ID, source repository, license, author and links, categories
- Policy: a new dependency or network service that needs an `AntiFeatures` entry, or a removal that drops one

**Every such change needs a justification.** Before making it, tell the user what has to change in the recipe and why the app needs it; get their approval. Put the same reason in the merge request description, since F-Droid's reviewers have to accept it.

A toolchain or build change affects the next release: its auto-generated blocks carry the old steps. Open the merge request once the release has uploaded the three signed `libre` APKs, with the blocks for that version corrected (or added, if auto-update has not run yet).

### Editing the recipe

- There are three blocks per version, one per ABI (armeabi-v7a, arm64-v8a, x86_64), since F-Droid has no ABI-split support. They differ only in `versionCode` (`10 * <versionCode> + 1|2|4`), `binary:`, `--abi=<abi>` and the packages only some ABIs need. Do not hand-write them with YAML anchors: `fdroid rewritemeta` flattens the file.
- `commit` is the full hash of the tag's commit (`git rev-parse v<version>^{commit}`).
- Run `fdroid lint` and `fdroid rewritemeta net.zathu.majestictab` where `fdroidserver` is installed, and verify with a local `fdroid build`.
- **Reading a failed CI job:** `curl -sL <job url>/raw`, strip colour codes with `sed 's/\x1b\[[0-9;]*m//g'`, and look for the `Building net.zathu.majestictab:<versionCode>` line and the `error:` after it, which tells you which block failed.
- **A version that fails to build because of its source** is fixed by a new release, not by re-pointing its block: `commit:` and `binary:` must stay the pair the release workflow built. A block that failed only because of stale build steps can be corrected by merge request.
