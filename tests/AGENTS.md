# Test procedures

Read when running the app, driving it over CDP or debugging.

## Local dev server and debug browser

Serve from the project root, then open the app with a fixture via `?test=<filename>` (auto-loads from `tests/`, bypassing the file picker):

```bash
node build/tauri/build-pack-wasm.mjs      # src/mpak/pack.wasm, which opening a .mpak needs
python3 -m http.server 8000 &
python3 tests/debug_browser.py &        # Playwright Chromium, CDP on 9333, opens the Duo fixture
```

`tests/debug_browser.py` launches Playwright's own Chromium with a temporary profile that is deleted when it exits, so there is no profile left on disk and none of the user's extensions or sign-ins. **Never test in the user's everyday Edge or Chrome, and never create a `--user-data-dir` by hand.** Pass a URL as the first argument, `--port N`, `--headless`, or any other browser flag, which goes straight to the browser (for example the Jam flags in `src/jam/AGENTS.md`). Stop it with Ctrl+C or by killing the process. It needs `pip3 install playwright websockets` and `playwright install chromium`.

Ports 9222/9223 are often held by `adb` forwards (`lsof -i :<port>`), which is why the default is 9333.

Never put a `.gp*` file or tab PDF in the served repo root to test a download. Serve it from a second directory on another port (see Repository Content Rules).

Fixtures: `Duo No 2 In G Major.gp5`, `Haken - 1985.gp5` and `nightterror.gp5` (large GP5), `octavarium.gp3` (GP3). Add new cases to `tests/`.

## Testing with a `.mpak` song bundle

`?test=` does not open `.mpak` files. To test with a bundle (for example one the user points at, such as in `~/Documents`), serve a copy from a directory outside the repo with CORS on another port, then call `openMpak` from the page through `tests/cdp.py`. A plain `python3 -m http.server` sends no CORS header, so write a small handler that adds `Access-Control-Allow-Origin: *` (keep it in the scratchpad, not the repo):

```bash
mkdir -p $SCRATCH/fx && cp "/path/to/song.mpak" $SCRATCH/fx/song.mpak
python3 $SCRATCH/corsserve.py $SCRATCH/fx 8001 &     # SimpleHTTPRequestHandler + the CORS header; check `lsof -i :8001` for a stale server first
python3 tests/cdp.py eval "(() => { window.__r='pending'; (async()=>{ try {
  const b = await (await fetch('http://localhost:8001/song.mpak')).blob();
  const m = await import('/src/mpak.js');
  await m.openMpak(new File([b], 'song.mpak'));
  await new Promise(r => setTimeout(r, 3500));
  window.__r = 'opened';
} catch (e) { window.__r = 'ERR ' + e.message } })(); return 1 })()"
python3 tests/cdp.py eval "window.__r"                # eval does not await: poll the global
```

`openMpak` loads the tab and attaches the bundle's recordings but never adds to the library (only a file opened after a web search started for a chosen song does), so the song has no `librarySongId`. To test audio on a library song, add it as the bulk import does: `window.majesticFolderLibrary.addAudio(path, { name, data, role })`, then `setSelected(path, { role, recordingId })`. A bundle is a copyrighted tab: keep the extracted `.gp` and the bundle out of the repo.

## Node tests and the Rust

The library read and the rules of the files it writes are Rust, so Node tests need `cargo`: they build and run `library-read-cli`. A test that writes song.json, book.json or stems.json imports `tests/helpers/libraryRules.mjs`, directly or through `helpers/memoryStore.js` or `storage/nativeReadHarness.mjs`; without it the write fails with "A library is kept by the app only".

The `.mpak` code is Rust too: a test that reaches `src/mpak/pack.js` (directly, or through `mpak.js`, rigs, backups or pack summaries) imports `tests/helpers/packWasm.mjs`, which builds `src/mpak/pack.wasm` and loads it.

## Debugging workflow

- **Reproduce first:** script the user's literal steps (e.g. scroll, then click, then read cursor/tick state) and confirm it fails before editing. Re-run after the fix. No speculative fixes.
- **Use `tests/cdp.py`, not one-off websocket scripts.** Batch several probes into one `eval`. Set `CDP_PORT` if not 9333.
  ```bash
  python3 tests/cdp.py reload
  python3 tests/cdp.py logs                # reload and print console output/exceptions
  python3 tests/cdp.py eval "(() => ({ tick: window.gpState.canvases[0].api.tickPosition }))()"
  python3 tests/cdp.py screenshot /tmp/shot.png
  ```
  Wait for the `[GP Mode Switch] Page mode rendered` log before screenshotting. Screenshots are at device pixel ratio (2x on Retina).
- **Do not grep `build/`** (Rust/Android binaries and large artifacts); restrict searches to `src/`.
- **A browser keeps no library:** `src/libraryHere.js` is true only in the app (Tauri) and outside a browser (node), so a browser shows Open and Tools only (no Classical tab browser, no library tools), writes nothing to the library stores except an opened pack's own recordings and sync points, and runs no sync. There is no flag to turn it on; test library behavior in the app or in node.
- **`cdp.py reload` can keep old ES modules:** a module the page imported before stays cached across the reload, so a page can run old code after an edit. When a change does not show, send CDP `Network.clearBrowserCache` and navigate again (or check the module's source in the page) before suspecting the app.
- **Stop after two failed approaches:** re-read the code path and compare its assumptions against the library's actual behavior instead of probing minified code.
- **Ignore known noise:** `Unchecked runtime.lastError`, `Tracking Prevention blocked access to storage for cdn.*`, and `AlphaTab container was invisible while autosizing`.
