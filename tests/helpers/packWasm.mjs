// The page's .mpak code in node: builds src/mpak/pack.wasm from the Rust (cargo is asked every run, so a module left from before a change
// is rebuilt, not tested) and loads it, so that the functions that do not wait (checkEntryName, placeBarTimes) work too.
import { buildPackWasm } from '../../build/tauri/build-pack-wasm.mjs';
import { packReady } from '../../src/mpak/pack.js';

await buildPackWasm();
await packReady();
