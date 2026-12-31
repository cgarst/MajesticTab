//! Reads the folder library natively: listing, reconcile and score hashes (reconcile.rs), what each song folder holds (gather.rs) and its
//! merge into the song view the page shows (merge.rs), all run by run.rs; the export of songs as packs (export.rs); and the rules of the
//! files the page writes (rules.rs). The .mpak code (zip.rs, zip_write.rs, check.rs, mpak.rs) is also built as the page's WebAssembly
//! module (wasm.rs, build/tauri/build-pack-wasm.mjs), so the format is read and written once.

pub mod hash;
pub mod names;
pub mod path_source;
pub mod reconcile;
pub mod source;
pub mod fail;
pub mod zip;
pub mod check;
pub mod jsval;
pub mod mpak;
pub mod docs;
pub mod merge;
pub mod gather;
pub mod provider;
pub mod tree_provider;
pub mod task;
pub mod run;
pub mod zip_write;
pub mod export;
pub mod song_data;
pub mod rules;
#[cfg(target_arch = "wasm32")]
mod wasm;
