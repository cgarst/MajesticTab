//! The library read's way into a folder the person picked with the Android file picker. Android gives such a folder no path, only a content
//! URI, so the read goes through tauri-plugin-android-fs, the same plugin the page uses (src/storage/safFolderStore.js): `read_dir` lists a folder
//! (names, sizes and times in one query) and `open_file_readable` hands back a read-only file descriptor that `std::fs::File` can read. The rest
//! of the read (library-read's `ProviderSource`) works on those two calls; what it does with them is checked against the JavaScript store by
//! tests/libraryReadParity.test.mjs, over a fake of the plugin with the same listing rules.
//!
//! A document id is the JSON of the plugin's `FsUri`, so the read can hand it back to the plugin untouched.

use library_read::provider::{DocEntry, DocProvider};
use std::fs::File;
use std::io::{Error, ErrorKind, Result};
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Runtime};
use tauri_plugin_android_fs::{AndroidFsExt, Entry, FsUri};

pub struct SafProvider<R: Runtime> {
    app: AppHandle<R>,
}

impl<R: Runtime> SafProvider<R> {
    pub fn new(app: AppHandle<R>) -> Self {
        SafProvider { app }
    }

    /// The id of the picked folder itself, from the `FsUri` JSON the page holds (`{"uri": ..., "documentTopTreeUri": ...}`).
    pub fn root_id(uri_json: &str) -> Result<String> {
        FsUri::from_json_str(uri_json).map_err(to_io)?;
        Ok(uri_json.to_string())
    }
}

/// The same split safFolderStore.js makes: a message that says the document is not there is `NotFound` (the folder was removed under us and is
/// skipped), anything else keeps its text (a revoked grant reads "permission denied" and must stop the read, not look like an empty folder).
fn to_io(err: impl std::fmt::Display) -> Error {
    let text = err.to_string();
    let lower = text.to_lowercase();
    let missing = ["not found", "no such", "does not exist", "doesn't exist", "filenotfound", "unknown uri", "failed to find", "not exist"].iter().any(|m| lower.contains(m));
    Error::new(if missing { ErrorKind::NotFound } else { ErrorKind::Other }, text)
}

fn ms(t: std::time::SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl<R: Runtime> DocProvider for SafProvider<R> {
    fn read_dir(&self, id: &str) -> Result<Vec<DocEntry>> {
        let uri = FsUri::from_json_str(id).map_err(to_io)?;
        let rows = self.app.android_fs().read_dir(&uri).map_err(to_io)?;
        rows.into_iter()
            .map(|e| {
                let id = e.uri().to_json_string().map_err(to_io)?;
                Ok(match &e {
                    Entry::File { name, last_modified, len, .. } => DocEntry { name: name.clone(), is_dir: false, size: *len, mtime_ms: ms(*last_modified), id },
                    Entry::Dir { name, last_modified, .. } => DocEntry { name: name.clone(), is_dir: true, size: 0, mtime_ms: ms(*last_modified), id },
                })
            })
            .collect()
    }

    fn open(&self, id: &str) -> Result<File> {
        let uri = FsUri::from_json_str(id).map_err(to_io)?;
        self.app.android_fs().open_file_readable(&uri).map_err(to_io)
    }
}

/// Reads `len` bytes from `start` of a picked-folder document (`FsUri` JSON) using a seekable file descriptor,
/// so range reads on large `.mpak` files do not stream from byte 0.
#[tauri::command]
pub async fn read_saf_file_range<R: Runtime>(
    app: AppHandle<R>,
    uri: String,
    start: u64,
    len: u64,
) -> std::result::Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::{Read, Seek, SeekFrom};
        let parsed = FsUri::from_json_str(&uri).map_err(|e| e.to_string())?;
        let mut file = app.android_fs().open_file_readable(&parsed).map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        file.take(len).read_to_end(&mut buf).map_err(|e| e.to_string())?;
        Ok(tauri::ipc::Response::new(buf))
    })
    .await
    .map_err(|e| e.to_string())?
}
