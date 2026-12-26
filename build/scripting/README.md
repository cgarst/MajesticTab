# The Scripting version

MajesticTab inside the [Scripting](https://scripting.fun) app on iOS: the app's own built frontend in a web view,
with a TypeScript bridge standing in for the native side. It is its own target, neither an iOS build nor the browser
build. It needs no Scripting PRO.

```sh
(cd build/tauri && npm ci)
rustup target add wasm32-unknown-unknown
node build/build-scripting.mjs
```

This writes `dist/scripting/MajesticTab/`, a script folder. Copy it into Scripting's scripts folder (in iCloud
Drive) and run it. A folder built this way does not update itself: build and copy again.

`alpha.yml` also publishes each build of `main` as `MajesticTab.scripting` on the `scripting-alpha` pre-release.
Importing that file gives a script that updates itself from the same address. Its version is the app's version with
the workflow run number appended.

| File in `app/` | What it does |
|---|---|
| `index.tsx` | Unpacks `app.zip`, serves it on `127.0.0.1`, shows the web view |
| `server.ts` | That server, on `node:net` |
| `bridge-page.ts` | The parts of `window.__TAURI__` the app uses, injected before it |
| `bridge.ts` | Those commands: files, the library folder, pickers, web requests |
| `files.ts` | Reading part of a file. Not `FileEntity.read`, which can return nothing |
| `nav.tsx` | The system tab bar and search field, in place of the `apple-nav` plugin |
| `providers.ts` | Search provider APIs, a port of `web-core/src/provider_api.rs` |
| `cast.ts`, `cast.py` | Casting: the video server, device search and the link to the TV, on Scripting's Python |
| `split.ts`, `split.py` | Stem splitting on Scripting's Python with `tinygrad` on Metal |

The build also makes `library_read.wasm` (the `library-read` crate) and `tinygrad.zip` (tinygrad 0.11.0, pinned by
checksum in the build script, with `tinygrad-ios.patch`).

## Keeping it in step

- **A new Tauri command or plugin call** the page makes on iOS needs a case in the bridge. One with none throws
  "not available in Scripting", logged once.
- **`providers.ts` is a second copy** of the provider protocol. Change it with `provider_api.rs`
  (`tests/scriptingProviders.test.mjs` runs the same cases).
- **`cast.py` follows `web-core/src/cast.rs`** (playlists, piece names, status names). Change them together.
  Scripting cannot browse for Cast devices, so it tries their port on every address of the Wi-Fi network's /24.
- **`split.py` follows the `separator` crate's** processing, and reads the same model.
- **`library-read` must build for `wasm32-unknown-unknown`**: no threads and no `std::fs` outside what `host.rs`
  provides.

## Testing

Only a device runs the whole thing. Scripting's dev server (`npx scripting-cli start`, in a folder outside the
repo) syncs a script folder to the phone and shows its log.

## Not there

Opening shared files and Jam.

Bulk fill and bulk pack export run in the page (`window.__TAURI__.scripting`): a fill stops when the app is left, and
an export holds every pack in memory until they are saved.
