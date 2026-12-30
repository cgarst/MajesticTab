# MajesticTab — Development Guide

This file holds only what applies to every task. Domain guides hold the rest: **before you work in an area, read its guide.** Nested guides sit next to the code; the UI and reader guides are in `agents/` so that logic, build and test work does not load them.

## Where to look

| You are touching | Read first |
|---|---|
| Any screen, list, control, spacing, animation | `agents/ui-principles.md`, then `agents/ui-layout.md` |
| A theme, its colours, a themed button, modal or form control | `agents/ui-themes.md` |
| UI text, headings, website or store copy | `agents/ui-copy.md` |
| Reader chrome: the five words, dock, bar ruler, phone layout, Reading mode | `agents/reader.md` |
| Folding iPhone: tabletop, book, `foldState.js` | `agents/reader-duo-fold.md` |
| Playback ticks, cursors, AlphaTab bounds (`src/gpProcessor/`) | `src/gpProcessor/AGENTS.md` |
| Chord library data (`referenceLibrary.js`, `extendedRangeChords.js`) | `support/tools/chord-voicings/AGENTS.md` |
| Jam mode (`src/jam/`) | `src/jam/AGENTS.md` |
| The Scripting version (`build/scripting`) | `build/scripting/README.md` |
| The server container (`build/tauri/server`, `web-core`) | `build/tauri/server/README.md`, `build/tauri/AGENTS.md` |
| Build scripts, toolchain pins, Cargo, lockfiles, Flatpak, F-Droid | `build/AGENTS.md` |
| Cutting a release, a TestFlight or beta, release notes, the F-Droid recipe | `build/RELEASING.md` |
| Native Tauri shell, iOS simulator | `build/tauri/AGENTS.md` |
| `docs/` website, the user guide in `docs/guide/`, store listing, screenshots, branding | `support/AGENTS.md` |
| Running the app, CDP, fixtures, debugging | `tests/AGENTS.md` |

## Always true

### Repository content

- **Never commit tabs to the repo:** Agents must not add, commit, or push Guitar Pro files (`.gp`, `.gp3`, `.gp4`, `.gp5`, `.gpx`) or tab PDFs anywhere in the repository. These are copyrighted. The only exception is the `Duo No 2 In G Major.gp5` fixture in `tests/`. Use local, untracked copies for ad-hoc testing and keep them out of commits.
- **Never distribute iOS or iPadOS builds outside Apple's channels:** The Apple Developer Program License Agreement (section 7.6) allows only the App Store, Custom App Distribution, Ad Hoc to registered devices and TestFlight. Do not attach an `.ipa` to a GitHub release or workflow artifact, build a SideStore, AltStore or LiveContainer source, or write sideloading instructions. The alternative we offer is build-it-yourself (`CONTRIBUTING.md`). Do not link to TestFlight. macOS `.dmg` downloads are not affected.
- **Name tab sites only as built-in providers and in the website comparison:** the built-in search providers (with their allowed hosts) and the comparison tables in `docs/index.html` may name them. Don't name them anywhere else, including UI text beyond those providers, comments, tests, docs and commit messages; describe them generically ("tab sites", "search the web"). General search engines (DuckDuckGo, Google) are not tab sites and may be named.

- **The browser build is for local testing only:** `./run_web.sh` serves `src/` for basic testing. It is not published or supported: do not deploy it, link to it or describe a web version in the website, guide, README or store text, and do not build features for it. A browser that joins a Jam host is different: the native app serves that page. **The one exception is the server container** (`build/tauri/server`): it is a supported way to use a library from a browser on a home network or VPN, so it may be documented (its README, the repository README, the user guide and the website) and have features built for it. The rules above still hold for a public web version and for `run_web.sh`.

- **The Scripting version is its own target.** It runs the app's frontend inside the Scripting app on iOS, with a TypeScript bridge in place of the native side. It is neither an iOS build nor the browser build, so the rules for those do not apply to it. It may be documented and have features built for it.

### The mpak standard

The mpak format is specified in the [MusicPackSpec repository](https://github.com/cgarst/MusicPackSpec) (`SPEC.md`, `schema/`, `CHANGELOG.md`), which we maintain. Read it before changing how `src/mpak.js` reads or writes a pack. **Never change anything in that repository, or in a local checkout of it, without the user's explicit approval**: not the spec text, the schema, the examples, the conformance files or the changelog. That includes a new optional field. When a feature needs a format change, describe the change and ask first. Until it is approved, keep the data in app-internal storage and do not write it into exported packs.

### Provenance: say where a tab or an audio file came from

Every tab and audio file the app adds carries a `provenance` (`src/provenance.js`, MusicPackSpec section 6.5): `{ method, tool?, service?, date?, note? }`. It lives in song.json (a tab's details, a recording) and stems.json (a stem), and an exported pack carries it on the score, the recording, the stem and the source. Rules:

- **A new way to add a tab or audio sets it:** `supplied` for a person's own file, `downloaded` or `service` when a site or search provider gave it (name it in `service`), `generated` with `tool` for what software made (the stem split), `authored` for typed text. Pass it through `addMusic` or `addAudio`; do not invent a claim for data the app did not add.
- **Never an address or a token in it.** `cleanProvenance` drops any value with a URL. A tab's `sourceUrl` stays in song.json and is never exported.
- **It is a claim, not a statement of rights,** and nothing reads it to change behaviour.

### Settings: persist on the device, do not sync

- **Settings never sync.** A preference (view, size, Reading mode, SoundFont choice, instrument mode and the like) lives on the device only.
- **Per-song settings persist on the device**, keyed by the song or tab, so they are still there the next time it opens. Sound off is the exception by design: it is a session toggle and ends when another file opens. A file opened outside the library is the other: what is added or chosen for it lasts until the app closes, unless Save to library moves it to the song (`src/looseStorage.js`). A new per-tab store keys by `getTabStorageId` or the player's song key so it follows this.
- **Nothing in Practice persists.** Speed, the auto-scroll pace, loop, parts, metronome (with "Without drums"), count-in and the free click tempo start fresh each time a song opens. Settings → Default practice still sets the metronome and count-in a song opens with.
- **The fretboard toggle does not persist either:** Settings → Reading says whether songs open with the fretboard shown; the dock button and F change it for the open song only.
- **The one exception is what the mpak spec already carries**: media selection such as which stem or file is chosen over another, recordings and sync points. These travel in the pack, and only because the spec has a place for them. Do not add a field to the pack for anything else; a format change needs the user's approval (see the mpak standard above).
- **Pins are library data, not settings, and all of them persist and sync:** pinned songs (on the song record), pinned artists and pinned Classical tab composers and pieces. They stay in the backup and the sync store.
- **Search providers sync:** the list in Settings → Search providers (`majestictab_tab_sources`, with its deleted markers, including which one is the default) is where web search opens, in the system browser (there is no in-app browser), and stays synced with its own merge: it lives in the library folder as `_library/settings/search-providers.json`, merged with each device's list when the library is read and when the list is edited (`src/folderLibraryProviders.js`).
- A new preference is therefore local by default: do not add its key to `BACKUP_SETTINGS_KEYS` or to a song folder's records.

### Attribution

When code, data or design is ported or adapted from another project (not merely used as a dependency you didn't modify), credit it in all three places in the same change:

- **Source header:** a comment at the top of the ported file naming the project, author, URL and license, and saying what was taken and what was left out.
- **README:** a line in the Acknowledgments section of `README.md`, with a link and what it was used for.
- **About page:** a line in the "Third-party software" list of the About and licenses modal in `src/index.html` (`#aboutModal`), with a link and the license.

Check the upstream license first. Only port code whose license allows it, and keep its copyright notice where the license requires it.

### URLs in `src/`

`build/tauri/prepare-tauri-frontend.mjs` fails every Tauri build (CI only, not the dev server) on an `http(s)://` host under `src/` that is not in `allowedRemoteHosts`, comments and placeholders included. Never write a full URL in a comment, JSDoc or placeholder unless the host is really used and approved; describe it in words instead. A new host goes into `allowedRemoteHosts` in the same change. Details: `build/AGENTS.md`.

### The look in one paragraph

On all five targets the UI is: flat, tone steps instead of outlines, colour only on the primary action, the playhead and the inlay dot (on a selected row or a changed setting, never on a stacked nav item), rows not cards, no pills or decorative glyphs, one primary action and one title per screen, sentence case. Look CSS goes in `src/design.css`, never `style.css`. The notation is never restyled. The full rules are in `agents/ui-principles.md`.

### Debugging

Reproduce first, with the user's literal steps, before editing. Stop after two failed approaches: re-read the code path and compare its assumptions with the library's actual behavior. Use `tests/cdp.py`, not one-off websocket scripts. Do not grep `build/`; restrict searches to `src/`. Details: `tests/AGENTS.md`.
