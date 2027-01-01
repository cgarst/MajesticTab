![MajesticTab — The open source guitar tab reader for all your devices](support/store/github/social-preview-all-devices-1280x640.png)

<div align="center">

# MajesticTab

[![License: MPL 2.0](https://img.shields.io/badge/license-MPL--2.0-blue.svg)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/cgarst/MajesticTab?label=release)](https://github.com/cgarst/MajesticTab/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/cgarst/MajesticTab/total)](https://github.com/cgarst/MajesticTab/releases)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android%20%7C%20iOS-informational)](#download)

[**Website**](https://majestictab.zathu.net/) · [**Download**](#download) · [**Features**](#features) · [**Contributing**](CONTRIBUTING.md) · [**Report an issue**](https://github.com/cgarst/MajesticTab/issues)

</div>

Mute the guitar on your favorite recording and play it yourself. MajesticTab is a guitar tab reader and practice app that splits an audio file into stems, shows you the tab and follows the recording bar by bar. Plug in your guitar and play through the built-in NAM amp rig. It opens Guitar Pro files (`.gp`, `.gp3` to `.gp5`, `.gpx`), PDFs, text tabs, and Music Pack (`.mpak`) song files, and works offline. It organizes your tabs by song, can rewrite them to fit a different guitar's tuning or string count, and lets your friends follow along over the local network.

## Download

<p align="center">
  <a href="https://apps.microsoft.com/detail/9p7mb2c84cfv?referrer=appbadge"><img src="docs/img/ms-store-badge.svg" alt="Get it from Microsoft Store" height="44" valign="middle"></a>&nbsp;&nbsp;<a href="https://apps.apple.com/us/app/majestictab/id6833538312"><img src="docs/img/app-store-badge.svg" alt="Download on the App Store" height="44" valign="middle"></a>&nbsp;&nbsp;<a href="https://f-droid.org/en/packages/net.zathu.majestictab/"><img src="docs/img/fdroid-badge.svg" alt="Get it on F-Droid" height="44" valign="middle"></a>&nbsp;&nbsp;<a href="https://flatpark.org/apps/net.zathu.majestictab/"><img src="docs/img/flatpark-badge.svg" alt="Get it on FlatPark" height="44" valign="middle"></a>
</p>

Direct installers and packages are published on [GitHub Releases](https://github.com/cgarst/MajesticTab/releases/latest):

| Platform | Store and packages | Direct downloads |
| --- | --- | --- |
| **Windows** | [Microsoft Store](https://apps.microsoft.com/detail/9p7mb2c84cfv) | `.exe`: [x86_64](https://github.com/cgarst/MajesticTab/releases/latest) · [ARM64](https://github.com/cgarst/MajesticTab/releases/latest) |
| **macOS** | [Mac App Store](https://apps.apple.com/us/app/majestictab/id6833538312) | `.dmg`: [Apple silicon](https://github.com/cgarst/MajesticTab/releases/latest) · [Intel](https://github.com/cgarst/MajesticTab/releases/latest) |
| **Linux** | [FlatPark](https://flatpark.org/apps/net.zathu.majestictab/) | AppImage: [x86_64](https://github.com/cgarst/MajesticTab/releases/latest) · [ARM64](https://github.com/cgarst/MajesticTab/releases/latest) |
| **Android** | [F-Droid](https://f-droid.org/en/packages/net.zathu.majestictab/) | `.apk`: [Universal](https://github.com/cgarst/MajesticTab/releases/latest) |
| **iPhone and iPad** | [App Store](https://apps.apple.com/us/app/majestictab/id6833538312) | [Build it yourself](CONTRIBUTING.md#building-native-packages) |
| **Docker (self-hosted web app)** | — | [Build with Docker Compose](build/tauri/server/README.md) |

The Linux AppImage needs Ubuntu 24.04, Debian 13, or another system that is at least as new. The Flatpak from FlatPark does not.

> [!NOTE]
> MajesticTab is free on FlatPark, F-Droid, and as a direct download. Commercial app stores (the Microsoft Store and the Apple App Store) charge a one-time fee to support store distribution costs. One Apple purchase covers Mac, iPhone, and iPad.

## Features

### Play the guitar part yourself

Take out the recorded guitar and play its part with the rest of the band, or solo it to hear exactly what to play. You don't need to find a backing track: MajesticTab makes one from your audio file by splitting it into stems, which are separate tracks for guitar, bass, drums, keys, vocals and everything else.

![The mixer with the guitar muted and bass, drums, keys and vocals playing](docs/img/app/stems.webp)

- **Backing** plays the band without your guitar (or bass, in bass mode).
- **Guitars** plays your part on its own.
- **Mixer** sets the volume of each instrument.

It runs on your device and nothing is uploaded. It works in the Windows app, on Macs with Apple silicon, in the Linux app, on 64-bit Android devices and on iPhones and iPads. Phones and tablets work best with 8 GB of memory or more. The first split downloads a model of about 75 MB. The parts are estimates, so you can often hear a little of one instrument in another.

### Play along with the original recording

Add a song's audio file to its Guitar Pro tab and the cursor follows the recording bar by bar, with nothing to line up by hand. MajesticTab listens to the file, compares it with the notes of the tab and places every bar, and tells you which ones are worth checking.

To map a recording precisely, or to correct one, select **Not mapped** or **Mapped** and then **Tap along**, and tap each bar as you hear it. The cursor, metronome, and count-in follow the recording through tempo changes and drift. Staff-based text tabs with a linked MIDI file are aligned to it automatically, and scroll along as it plays. Other PDF and text tabs aren't mapped to a recording automatically, but you can tap along to a recording to map their pages or lines.

Without a recording, the built-in SoundFont synth plays Guitar Pro tabs offline. It allows per-track mixing, custom `.sf2` and `.sf3` SoundFonts, speed adjustment, and looping.

![The Sound panel with the original recording and a backing track](docs/img/app/original.webp)

### Play through NAM Rig

Plug your guitar into an audio interface and play along through Neural Amp Modeler (NAM) amp captures and pedals.

- Start with the sample rigs, or load your own `.nam` captures and `.wav` cabinet files.
- Presets switch between clean, rhythm and lead as a Guitar Pro tab plays. You can change any part it picks.
- Keep a rig with a song, share it as a `.mrig` file, or include it in an exported pack.
- Shift your sound to a tab's tuning without retuning your guitar.

It works in the Windows, Mac, Linux, Android (10 or later), iPhone and iPad apps, not on TVs or in a browser. [How to set up NAM Rig](https://majestictab.zathu.net/guide/nam-rig.html).

![NAM Rig with an amp capture, a cabinet and two pedals](docs/img/app/rig.webp)

### Library

MajesticTab organizes your tabs by artist, album, and song.

- Link several Guitar Pro, PDF, text tabs, audio tracks, stems, and/or YouTube links to one song.
- Group your library by tuning (Standard, Drop D, D Standard, DADGAD, 7-string, 8-string, or custom).
- Build setlists for rehearsals and gigs.
- Keep your library on your device, sync it through a folder in iCloud Drive, Google Drive, Dropbox, Syncthing, or Nextcloud, and back it up to one file.

![The MajesticTab library with an artist selected, showing albums, tracklists, and linked tabs](docs/img/app/library.webp)

### Fit a tab to your guitar

Show a Guitar Pro tab on 6, 7, or 8 strings, or rewrite the frets to suit your tuning or capo. Every note keeps its pitch. You can also transpose the song. Your choices are saved with the song on your device.

![The Guitar panel showing the strings a tab is written for, 7 and 8 string options, and a rewrite for your own tuning](docs/img/app/guitar.webp)

### Reader

The reader's controls are in five menus: **View**, **Practice**, **Sound**, **Guitar**, and **Tools**.

- Show several guitar parts together in vertical scroll, horizontal scroll, or multi-page book layout. Automatically strips empty staves, as well as drums, bass, keys, and vocals parts. Export what you see as PDF to take the consolidated view somewhere else.
- See the notes of the current beat light up on a virtual fretboard in per-track colors, with left-handed and upside down options.
- Open the chord library, scale reference, circle of fifths, chromatic microphone tuner, and metronome from the score.
- Pick from nine themes with light or dark sheets.
- Turn pages or control playback with a Bluetooth foot pedal (AirTurn, PageFlip, Donner) or a game controller (Xbox, PlayStation, Steam Deck).

![The MajesticTab reader showing a Guitar Pro score with the virtual fretboard and practice controls](docs/img/app/practice.webp)

### Jam

Host a Jam session on your local network. Others join from their own phone, tablet, or laptop by scanning a QR code. Playback position and audio stay in sync across devices, and the host can assign each guitarist a track.

## Use it from a browser, or self-host it

You can use your library from a web browser on a home network or VPN, including splitting recordings into stems and casting to a TV. In the desktop app, turn on **Remote access** in Settings.

To self-host MajesticTab as a web service, for example on a home server or NAS, run it with Docker: see [build/tauri/server](build/tauri/server/README.md).

## Running from source

For basic local testing, the frontend in `src/` runs in a browser. It needs Node.js and Rust, to build the `.mpak` code to WebAssembly (`run_web.sh` does that). It has only part of the app: there is no library, and features that live in the native code do not work.

```bash
./run_web.sh
```

Then open `http://localhost:8000/src/`.

To run the desktop app in development mode, install [Node.js, Rust, and the Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/), then run:

```bash
./run.sh
```

[CONTRIBUTING.md](CONTRIBUTING.md) covers packaging for `macos`, `windows`, `linux`, `android`, and `ios`, PDF optimization tips, and the project architecture.

## Acknowledgments

- [AlphaTab](https://github.com/CoderLine/alphaTab) for Guitar Pro rendering and playback support
- [chords-db](https://github.com/tombatossals/chords-db) by David Rubert for guitar chord data (MIT License)
- [nam-wasm](https://github.com/tone-3000/nam-wasm) by TONE3000 for the amp captures and cabinet responses of NAM Rig's sample rigs (MIT License)
- [Chord Options](https://chordoptions.com/shapes/) for the default movable shape of each chord type (the root position fret patterns only; CC BY 4.0, and the common shapes it lists come from chords-db)
- [PitchCraft](https://github.com/indjoov/pitchcraft) for the chromatic tuner
- [pitchy](https://github.com/ianprime0509/pitchy) by Ian Johnson for the tuner's pitch detection, the McLeod Pitch Method (0BSD)
- [The Minimal Metronome](https://github.com/ZaneH/metronome) by Zane Helton for the metronome's tempo tapper, time signatures, swing-arm display and keyboard controls
- [rust_cast](https://github.com/azasypkin/rust-cast) by Aleh Zasypkin for Cast to TV, vendored with one change so receivers with an old certificate format connect (MIT License)
- [Classtab](https://www.classtab.org/) for the classical guitar tabs and MIDI files in the Classical tab browser; the archive is downloaded by the user and never shipped
- [PDF.js](https://mozilla.github.io/pdf.js/) for PDF rendering
- [Bootstrap](https://getbootstrap.com/) for the layout, form and button styles in `src/base.css` (a cut-down adaptation of its stylesheet), and [Bootstrap Icons](https://icons.getbootstrap.com/) for the icons
- [jsPDF](https://github.com/parallax/jsPDF) for export functionality
- [Scanic](https://github.com/marquaye/scanic) by marquaye (MIT License, used unmodified) for finding and flattening a photographed page in Scan pages
- [Mediabunny](https://github.com/Vanilagy/mediabunny) by Vanilagy (Mozilla Public License 2.0, used unmodified) for putting the video and sound of a Cast to TV picture into one MP4 file
- [SoundTouchJS](https://github.com/cutterbl/SoundTouchJS) (`@soundtouchjs/audio-worklet`, MPL-2.0, used unmodified) for slow-down practice that keeps the pitch of a local audio file
- [Demucs](https://github.com/facebookresearch/demucs) by Meta (MIT License): its htdemucs_6s model splits a recording into stems in the Windows, Apple silicon Mac, Linux, Android and iOS apps, and the spectrogram code of the splitter is ported from it. The model runs on [ONNX Runtime](https://github.com/microsoft/onnxruntime) by Microsoft (MIT License).
- [ASIO SDK](https://github.com/RustAudio/cpal) by Steinberg Media Technologies GmbH (GNU General Public License, version 3), used through cpal (Apache License 2.0) in NAM Rig on Windows

<p><img src="src/img/asio-compatible.svg" width="80" alt="ASIO compatible"><br>ASIO is a registered trademark of Steinberg Media Technologies GmbH.</p>

## License

MajesticTab is licensed under the [Mozilla Public License 2.0](LICENSE). Windows builds with ASIO are distributed under the GPLv3; see [Licensing of Windows builds](LICENSING-WINDOWS.md).

The Linux AppImage also carries libraries from Ubuntu, among them FFmpeg and x264, which are under the GPL. Each release that has an AppImage has their source beside it, in the file whose name ends in `third-party-sources.tar`.
