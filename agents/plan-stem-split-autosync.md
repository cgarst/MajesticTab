# Plan: native stem splitting and automatic sync

Status, 2026-12-05: Phase 1 is built and measured (not yet at the proposed bar, see Results). Phase 2: the Windows x64 spike is done (see Spike results), macOS is not. Phase 3 was tried and not built.

Goal: split a local recording into stems inside MajesticTab, and build its sync points automatically, using the stems where they help.

Order: build the aligner first (JavaScript), then port the separator (Rust), then let the stems improve the aligner. The aligner is useful on its own and works on every target, including the web app.

## What already exists

| Piece | Where | Use |
|---|---|---|
| Stem separator in Rust: chunking, spectrogram, ONNX Runtime, checked model download | An existing Rust crate of ours (about 1,200 lines) | Bring it into this repo |
| Score to recording mapping and follower | `src/audioSync/syncMap.js`, `follower.js` | Unchanged |
| Sync records per song and recording, with `source: 'auto'` and restore points | `src/audioSync/syncStore.js` (`saveRecord`) | Where results go |
| Played bars with repeats expanded | `src/audioSync/scorePositions.js` | Score side of the aligner |
| Onset detection and snapping | `src/audioSync/onsets.js` | Features and final snap |
| Stem sets, with `splitFrom` and `stemsComplete` | `src/audioSync/stemSet.js`, `recordingMeta.js`, `src/mpak.js` | Where split stems are saved |
| Correction tools: sync timeline, tap mode, re-tap, point editor | `src/audioSync/` | No new correction UI needed |

Design consequences:

- The app does not use AlphaTab's `masterBar.syncPoints` or `updateSyncPoints` for this. The aligner writes ordinary sync records.
- No reference audio is rendered. The recording is compared with the notes themselves: expected onsets and pitch classes from the score timeline.
- No sidecar cache. The sync record already persists.
- Keep one point per bar. `syncFit` marks a map with under 90% of bars placed as "check", so thinning points by tempo drift would read as a poor sync.

## Phase 1: aligner on the full mix

New pure modules in `src/audioSync/`, run in a web worker and unit tested in Node.

1. **Score events.** From `playedBarsFromLookup` and AlphaTab's MIDI: notes and drum hits on the `scoreMs` axis.
2. **Audio features.** Decode with the webview's decoder. Compute chroma and onset strength at about 20 ms.
3. **Transposition.** Try all 12 chroma rotations before aligning, to cover capo and tuning differences.
4. **Alignment.** Coarse DTW with free start and end (intros, count-ins, silence, fade-outs), then a fine pass in a narrow band. A full fine-resolution matrix for a 6 minute song is about 324 million cells, too much for a phone.
5. **Bar points.** Read the path at each bar start and snap to a nearby onset (`nearestOnset`).
6. **Confidence.** Score each bar from its local cost. If the whole song fits badly (live version, different structure), save nothing and say why. Confidence stays app-internal.
7. **Manual fixes.** Points with source `tap` or `manual` are fixed anchors. A re-run aligns only the stretches between them.
8. **Saving.** `saveRecord` with `source: 'auto'`, keeping a restore point.
9. **UI.** One action in the Sync sheet, with progress and cancel. Flag low-confidence bars on the sync timeline.

### Measuring it

Use local, untracked songs with known sync, such as Guitar Pro files with embedded audio and stem packs with sync data. Never commit them.

**Reference set:** `G:\My Drive\Music\Guitar\Tabs\mpaks`. Every pack there has local audio stems and sync data, so it measures Phase 1 (against the full mix) and Phase 3 (with the stems).

- **The folder is read only.** Never write, rename, move or delete anything in it. Copy or extract into a temporary directory outside the repo and work there.
- Nothing from the packs goes into the repo: no tabs, audio or sync data in fixtures, tests or commits.
- **Hardest case for time changes:** Dream Theater, "The Dance of Eternity", from this set. Check every change to the aligner against it. First measurement (2026-12-05, full mix): median 31 ms, 95th percentile 252 ms, 89% of bars within 100 ms.

Proposed bar to ship: median bar error under 30 ms, and 95% of bars under 100 ms. Include songs with repeats, a long intro, a tempo change, a capo or lowered tuning, and one recording that should be rejected.

### What was built

`src/audioSync/`: `scoreEvents.js`, `alignFeatures.js`, `align.js`, `align.worker.js`, `autoMap.js`, `mapConfidence.js`, `mapDoubts.js`; "Map automatically" in the Map sheet; tests in `tests/audioSync/align.test.mjs`; measurement in `support/tools/autosync-eval.mjs`, fitting of the warnings in `support/tools/autosync-fit.mjs`.

What mattered in tuning, beyond the steps above:

- **Steady tempo.** Charging every step off the diagonal was the largest single gain.
- **Tuning.** Pitches are read from spectral peaks after measuring how far the recording is from concert pitch. Without this, a recording a quarter tone or more flat picked the wrong key.
- **Band onsets.** Low band against kick and bass, high band against cymbals, already on the full mix.
- **Refusal.** Path quality over 0.80, over 35% of bars sitting badly (poor fit or a tempo jump), or under 80% of bars placed. In calibration this kept 46 of 47 usable songs and let through 2 of 93 wrong pairings.
- **Tried and dropped:** smoothing bar times toward the local tempo, and per-pitch-class onsets.

### Results

Full reference set, full mix (stems summed), in Node on the desktop:

| Measure | Result |
|---|---|
| Packs | 290: 269 mapped, 10 refused, 11 not measurable (no bar mapping or unreadable score) |
| Median bar error, middle song | 28 ms (quarter of songs under 19 ms, three quarters under 43 ms) |
| Songs with median under 30 ms | 139 of 269 |
| Bars within 100 ms | 86% on average, 92% in the middle song |
| Songs meeting both parts of the bar | 86 of 269 |
| Songs badly wrong (median over 500 ms) | none |
| Time per song | 3 s median, 18 s longest |
| The Dance of Eternity | median 33 ms, 95th percentile 117 ms, 93% within 100 ms |

- **The reference has its own offsets.** 96 songs have a constant bias over 25 ms. Where checked against drum stem onsets, the reference points sit that far from the hits, so part of the measured error is the reference's.
- **Warnings (improved 2026-12-05).** A bar is worth checking when a logistic model puts it over 35% likely to be more than 100 ms off. Its main inputs are how much more a path costs that passes the bar elsewhere, and whether the nearby note starts agree with sounds. Five-fold by song: 6.9% of bars are flagged, 62% of those are really off, and they catch 30% of the 6,319 bad bars. At 5% flagged it catches 25%, with 71% right; at 10%, 36% with 51% right. The first rule (poor fit or tempo jump) flagged 5.6%, was right 20% of the time and caught 8%.
- **Warnings still miss most bad bars.** Adding the disagreement between differently weighted alignments gained almost nothing and was left out.
- **Not yet measured:** phones, and the WebKit webviews. Checked in the app only in Edge on Windows.

## Phase 2: port the separator

### Spike first

Build the crate inside the Tauri app on Windows x64 and macOS Apple Silicon. Measure installer size, peak memory and time per song.

### Spike results: Windows x64 (2026-12-05)

The separator, unchanged, built into a release build of the app as an optional dependency, in a copy outside the repo. Audio was decoded by WebView2, sent to Rust as 44.1 kHz float chunks and split with `chunks::separate`. Machine: 16 threads, Radeon RX 9070 XT with 16 GB.

| Measure | Without | With |
|---|---|---|
| Installer (NSIS) | 12.0 MB | 25.0 MB |
| Program file | 29.9 MB | 52.7 MB, plus `dxcompiler.dll` (16.8 MB) and `webgpu_dawn.dll` (6.5 MB) |

| Song | Device | Decode and send | Load and split | Peak memory of the app and webview (private bytes) |
|---|---|---|---|---|
| 3:41 | GPU | 1.3 s | 12.8 s | 4.4 GB, with 3.25 GB of GPU memory |
| 6:18 | GPU | 1.9 s | 17.6 s | 4.6 GB, with 3.25 GB of GPU memory |
| 3:41 | CPU | 1.5 s | 42.9 s | 2.7 GB |

- Times leave out encoding the stems. The command-line program, which decodes and encodes MP3 with ffmpeg, took 15 s on the GPU and 46 s on the CPU for the 3:41 song, with a peak working set of 0.5 GB on the GPU and 2.1 GB on the CPU.
- Idle, the app and its webview hold about 0.5 GB.
- The model (75 MB) downloads on first use.
- **No change to the separator was needed:** `model::ensure`, `engine::Ort` and `chunks::separate` are public and work on raw floats, so ffmpeg is not involved.
- The two DLLs have to be bundled. Naming ort's own copies in `target/release` as bundle resources fails (a link copied onto itself); bundle them from another folder.
- **Not tested:** a GPU with less memory, an integrated GPU, a machine without developer tools (whether another DLL is needed), MSIX, Windows ARM64, and stem alignment against the mix in playback.

### Integration

- **In this repo.** The separator is a crate of this repo (`build/tauri/src-tauri/separator`); it needs no restructuring.
- **Decoding.** Use the webview's decoder and send 44.1 kHz float PCM to Rust in chunks, written to a temporary file. The stems then share the player's timeline.
- **Encoding.** Encode MP3 in process. LAME is LGPL, so check static linking for store builds first. Test that encoder delay does not shift stems against the mix in each webview.
- **Tauri wiring.** Run on a blocking thread, report progress through events, support cancel, run one job at a time, keep the disk space check, and fall back from GPU to CPU.
- **Model.** About 75 MB, downloaded on first use after asking, checked by SHA-256, and removable in Settings.
- **Saving.** Save as the existing stem set: `splitFrom` the mix, `stemsComplete: true`, `piano` mapped to `keys`. Sync is stored under the mix and the stems inherit it. Export already handles this, so no mpak spec change is needed.
- **Attribution.** Source header, README and About page, for the spectrogram code derived from Demucs, the model, and ONNX Runtime.
- **Settings.** The device choice (GPU or CPU) is a local setting and does not sync.

### Where it can run

| Target | Status with `ort` 2.0.0-rc.15 |
|---|---|
| macOS Apple Silicon | Core ML. The separator needs macOS 13.4; the App Store config allows 12.0. |
| Windows x64 | WebGPU. The extra DLLs must go into the installer and MSIX. |
| Windows ARM64 | A prebuilt library exists (DirectML variant listed). Untested with this separator. |
| Linux x86_64 and ARM64 | Prebuilt libraries exist. Untested in the app's builds. |
| macOS Intel | No prebuilt library. Leave the feature off. |
| Android arm64 | Needs about 8 GB of memory. Gate on memory. |
| Android armv7 | No prebuilt library. Off. |
| iOS and iPadOS | Built: Core ML on the processor and Neural Engine (see iOS below). |
| F-Droid | Does not accept the prebuilt library. Off. |
| Web | No native separation. The aligner still works. |

Put the feature behind a Cargo feature and a channel capability in `build/channels.mjs`. `build/cargo-toml.mjs` must strip the dependency for the F-Droid build. Follow `build/AGENTS.md` when the lockfile changes, and check that every build that compiles from `Cargo.lock`, including offline ones, still resolves.

### Playback memory

Six decoded stereo stems are about 126 MB per minute, or about 630 MB for a 5 minute song. Test the streaming fallback with split songs, especially on phones.

### Built for macOS and Android (2026-12-05)

- **macOS Apple Silicon:** a 3:41 test signal took 22 s with Core ML (49 s the first time) and 40 s on the processor, with a peak footprint of about 4 GB (processor: 2.9 GB). The app's AAC output was checked against WKWebView and ffmpeg: no offset.
- **Android arm64:** checked on an 8 GB emulator (Android 15, webview 124): split, cancel, a killed model process and a second split, and no AAC offset. A 20 s signal took about 30 s on the emulator.
- **Not tested:** a physical Android device, a full-length song on Android, the app in the background during a split, an 8 GB Mac, and a split driven through the app’s dialog on either platform.

### iOS (2026-12-05)

Measured on an iPhone 15 Pro (iOS 27.2.1, app limit 3.4 GB, 6.1 GB with the increased memory entitlement) with a standalone test app and a synthetic signal.

| Core ML compute units or processor | 4 minutes of audio | Peak memory |
|---|---|---|
| All (graphics chip) | 47.5 s | 4.1 GB: killed without the entitlement; each new session leaked about 400 MB |
| Processor and Neural Engine | 47.2 s | 1.6 GB, no leak over ten sessions |
| Processor only | 120 to 124 s | 2.3 GB |

- Locking the screen without a background task suspends the split, which carries on afterwards.
- With a continued processing task it went on while locked, about five times slower, and showed on the lock screen. The phone has no background GPU.
- **Not tested:** the split inside the app, AAC encoding and six-stem playback on iOS, stem quality by ear, another heavy app in front, stopping from the system's progress display, other devices.

## Phase 3: use stems in the aligner

| Stem | Matched against | Gives |
|---|---|---|
| Drums | Drum track hits, by kick, snare and cymbal bands | The sharpest bar timing |
| Bass | Bass track pitches | Clear, mostly single-note pitch |
| Guitar and keys | Their tracks' chroma | Harmony without vocals or drums |
| Vocals | Nothing | Left out |

- Run one DTW on a combined cost. Weight each stem by whether it is active and whether the score has notes there, so a section without drums falls back to the others.
- Snap bar starts to drum onsets first, then bass, then the mix.
- Lower a bar's confidence where the stems disagree about it.
- Store the points under the mix, so the stems and the full mix both use them.

The flow becomes: add audio, split into stems (optional), sync automatically.

Compare Phase 3 with Phase 1 on the same songs. If stems do not clearly help, splitting is still worth having for backing tracks.

### First trial (2026-12-05): no clear gain, not built

Tried outside the repo on the reference set: the stems added to the alignment cost where their part plays, and bar starts snapped to drum onsets first.

| Full set | Full mix | Drum stem snap | Drum stem in cost (weight 1.5) and snap |
|---|---|---|---|
| Bars within 100 ms, average | 85.7% | 85.9% | 86.0% |
| Bars within 100 ms, middle song | 91.8% | 92.1% | 92.4% |
| Median bar error, middle song | 28 ms | 28 ms | 29 ms |
| Songs meeting the bar | 86 | 86 | 87 |
| Songs badly wrong | 0 | 0 | 1 |
| The Dance of Eternity, within 100 ms | 92.9% | 93.8% | 94.2% |

Adding bass and harmony stems at equal weights did no better (83 songs met the bar, one badly wrong). A third of the set suggested a larger gain for drums than the full set showed. The time per song nearly doubles with drums alone.

What is left of the error: 1,335 of the bad bars are over 500 ms off, in 147 songs, and 20 songs hold 821 of them. Those are whole passages that differ from the reference, which stems did not fix.

### The passages over 500 ms off (investigated 2026-12-05)

Where the aligner and the reference differ that much, both were scored against the separate stems (score drum hits on drum onsets; bass and harmony chroma against their stems).

| The stems agree better with | Bars |
|---|---|
| The aligner | 468 |
| The reference | 205 |
| Neither clearly (including stretches with no notes to compare) | 662 |

- **Part of it is the reference.** Some packs have bar points a millisecond apart, or bar lengths that double for a stretch while the drums keep the written tempo. The judge is not fully independent: the aligner heard the same sounds in the mix.
- **Real failures** include quiet or free-time openings, and a score much longer than its recording, which the aligner cannot follow because it never skips score in the middle.
- **Not the cause:** the coarse pass's resolution and the width of the fine band. Raising either changed almost nothing.
- **Tempo stiffness** (`BEND_SHARE`): 0.7 instead of 1 gives 1,255 bars over 500 ms (from 1,335), the same count over 100 ms and 87 songs meeting the bar (from 86). 0.4 is worse. Not changed.
- **Effect on the figures:** the 468 bars are about 1 of the 14.4 points of bars over 100 ms off. Most of the error is smaller than 500 ms and was not examined here.

## Limits

- YouTube recordings cannot be synced automatically, because the app never has their audio. This covers local files only.
- Recordings that skip or add sections are rejected at first. Aligning section by section between user anchors can come later.

## Open decisions

1. **Order.** Decided: aligner first.
2. **First platforms for splitting.** Suggested: Windows x64 and macOS Apple Silicon direct builds.
3. **Mac App Store minimum.** Decided 2026-12-05: plan to raise it to 13.4 if splitting works well.
4. **Separator crate.** No restructuring turned out to be needed.
5. **Ship bar for Phase 1.** The warnings are better; accuracy is below the proposed bar, and the reference set is not exact enough to judge all of it. Ship at this accuracy, or keep working on it first?
