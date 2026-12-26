//! Reads the folder library natively. Stage 1: listing, reconcile and score hashes (see src/storage/songFolderReconcile.js, which
//! this must match exactly; tests/libraryReadParity.test.mjs compares the two on the same folders).

pub mod hash;
pub mod names;
#[cfg(not(target_family = "wasm"))]
pub mod path_source;
#[cfg(target_family = "wasm")]
pub mod host;
pub mod reconcile;
pub mod source;
pub mod fail;
pub mod zip;
pub mod check;
pub mod jsval;
pub mod mpak;
pub mod docs;
pub mod gather;
#[cfg(not(target_family = "wasm"))]
pub mod provider;
#[cfg(not(target_family = "wasm"))]
pub mod tree_provider;
pub mod task;
pub mod run;
#[cfg(not(target_family = "wasm"))]
pub mod zip_write;
#[cfg(not(target_family = "wasm"))]
pub mod export;
