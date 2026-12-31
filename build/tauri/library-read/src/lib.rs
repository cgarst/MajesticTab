//! Reads the folder library natively. Stage 1: listing, reconcile and score hashes (see src/storage/songFolderReconcile.js, which
//! this must match exactly; tests/libraryReadParity.test.mjs compares the two on the same folders).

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
pub mod gather;
pub mod provider;
pub mod tree_provider;
pub mod task;
pub mod run;
pub mod zip_write;
pub mod export;
pub mod song_data;
