//! What the reconcile reads from: a listing of files, and a way to open one. The path store (desktop, iOS, the Android default
//! folder) is `PathSource`; the Android picked-folder store is a second implementation in src-tauri (stage 3).

use serde::{Deserialize, Serialize};
use std::fs::File;

/// One file as the store's `list()` reports it (contract.js): the version is the store's opaque change marker.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub path: String,
    pub size: u64,
    pub version: String,
    pub modified_time: String,
    /// The SHA-256 of the file, where a server's list gives it: the file is then not read to work it out
    #[serde(default, skip_serializing)]
    pub sha256: Option<String>,
    /// A file kept in the cloud only or evicted by iCloud: its bytes are not here, so Rust never reads it
    #[serde(default, skip_serializing)]
    pub remote_only: bool,
}

pub trait Source {
    /// Every visible file under the library root, sorted by UTF-16 path order.
    fn list(&self) -> Result<Vec<Entry>, String>;
    /// Same as `list`, calling `on_found` with the running count of files discovered so far.
    fn list_with_progress(&self, _on_found: &mut (dyn FnMut(usize) + Send)) -> Result<Vec<Entry>, String> {
        self.list()
    }
    /// The files under the folders `dirs` (library paths), for a reader that needs one song and not the whole library. A source that
    /// can walk only part of itself does; the others list everything and keep what is under them.
    fn list_under(&self, dirs: &[String]) -> Result<Vec<Entry>, String> {
        let mut out = self.list()?;
        out.retain(|e| dirs.iter().any(|d| e.path.strip_prefix(d.as_str()).is_some_and(|rest| rest.starts_with('/'))));
        Ok(out)
    }
    /// The file's bytes, read-only. A read from start to end is all it promises: a file behind a content provider may be a pipe.
    fn open(&self, path: &str) -> std::io::Result<File>;
    /// The same, for a reader that jumps around (a pack's directory is at its end). Sources whose files may not be seekable spool them.
    fn open_seekable(&self, path: &str) -> std::io::Result<File> {
        self.open(path)
    }
    /// Brings a `remote_only` file onto this device so `open` can read it.
    /// Returns `Ok(true)` once local, `Ok(false)` when this source cannot fetch remote files.
    fn fetch(&self, _path: &str) -> Result<bool, String> {
        Ok(false)
    }
}
