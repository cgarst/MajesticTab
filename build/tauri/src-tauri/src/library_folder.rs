//! Where the folder library lives on this device (decided 2026-11-28):
//!   - macOS, Windows, Linux: a visible folder, by default `MajesticTab Library` in the Music folder; the person can choose another.
//!     A library already in the earlier default (`MajesticTab` in the Music folder) stays there while the new one does not exist yet.
//!   - iOS and iPadOS: `MajesticTab Library` in the app's Documents folder (shown under On My iPhone in the Files app), or any folder the person
//!     chose in the Files app (plugins/ios-folder holds the grant; `chosen` is the path it restored, which is an ordinary path while access is on)
//!   - Android: the app's own private folder. A folder chosen through the storage picker has no path, so it is not here at all: the webview
//!     reaches it by content URI through tauri-plugin-android-fs (src/storage/safFolderStore.js).
//! The folder is created when missing and added to the fs plugin scope, so the webview reads and writes it through the fs plugin
//! (src/storage/folderStore.js, createNativeFolderStore). Nothing else is read or written here.

use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use tauri_plugin_fs::FsExt;

fn default_root(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(target_os = "ios")]
    {
        return app.path().document_dir().map(|d| d.join("MajesticTab Library")).map_err(|e| e.to_string());
    }
    #[cfg(target_os = "android")]
    {
        return app.path().app_data_dir().map(|d| d.join("library")).map_err(|e| e.to_string());
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let music = app
            .path()
            .audio_dir()
            .or_else(|_| app.path().home_dir().map(|h| h.join("Music")))
            .map_err(|e| e.to_string())?;
        let root = music.join("MajesticTab Library");
        // The earlier default: a library already there keeps opening from it (moving it is the person's choice, under Library folder)
        let old = music.join("MajesticTab");
        let has_files = std::fs::read_dir(&old).map(|mut d| d.next().is_some()).unwrap_or(false);
        if has_files && !root.exists() {
            return Ok(old);
        }
        Ok(root)
    }
}

/// The folder library's root: `chosen` when the person picked one (a path on the desktop; on iOS the path the folder grant restored; never on
/// Android), else the default. On the desktop the folder is created when missing; on iOS a chosen folder must already be there, because it
/// exists only while the grant is on (making it would write into the app's own storage under a path that is not the person's folder).
/// Allowed in the fs scope. Returns the absolute path.
#[tauri::command]
pub async fn library_folder_root(app: AppHandle, chosen: Option<String>) -> Result<String, String> {
    let picked = chosen.filter(|c| !c.trim().is_empty() && cfg!(not(target_os = "android")));
    let from_grant = cfg!(target_os = "ios") && picked.is_some();
    let root = match picked {
        Some(c) => PathBuf::from(c),
        None => default_root(&app)?,
    };
    if from_grant {
        if !root.is_dir() {
            return Err("The chosen library folder is not available. Choose it again, or use the default folder.".into());
        }
    } else {
        std::fs::create_dir_all(&root).map_err(|e| format!("Could not create the library folder: {e}"))?;
    }
    app.fs_scope().allow_directory(&root, true).map_err(|e| e.to_string())?;
    Ok(root.to_string_lossy().into_owned())
}

/// One file of the library folder, as the fs plugin's `stat` reports it (src/storage/folderStore.js builds the same version from these:
/// `<mtime ms>:<size>[:<inode>]`), so a listing from here and one from readDir + stat give each file the same version.
#[derive(serde::Serialize)]
pub(crate) struct ListedFile {
    path: String,
    size: u64,
    mtime: Option<u64>,
    ino: Option<u64>,
    /// An iCloud placeholder (`.name.icloud`) listed under the real name: the file is in iCloud and not on this device yet
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    evicted: bool,
}

fn to_msec(t: std::io::Result<std::time::SystemTime>) -> Option<u64> {
    t.ok().map(|t| {
        t.duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or_else(|e| e.duration().as_millis() as u64)
    })
}

/// Walks `dir` the way folderStore.js's walk does: names starting with "." are skipped (files and folders), symbolic links are neither
/// followed nor listed, and `.part` files (a write in progress) are left out. A folder that disappears meanwhile is skipped.
/// With `stubs`, an iCloud placeholder (`.name.icloud`, unless the real file is there too) is listed as the file it stands for, `evicted`,
/// instead of being skipped as a hidden name (the folder of a library kept in iCloud Drive on iOS).
fn walk(dir: &std::path::Path, rel: &str, stubs: bool, out: &mut Vec<ListedFile>) -> Result<(), String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    };
    let entries: Vec<_> = entries.collect::<Result<_, _>>().map_err(|e: std::io::Error| e.to_string())?;
    let names: std::collections::HashSet<String> = entries.iter().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else { continue };
        if stubs && kind.is_file() && name.starts_with('.') && name.ends_with(".icloud") && name.len() > ".icloud".len() + 1 {
            let real = &name[1..name.len() - ".icloud".len()];
            if !names.contains(real) {
                let child = if rel.is_empty() { real.to_string() } else { format!("{rel}/{real}") };
                out.push(ListedFile { path: child, size: 0, mtime: None, ino: None, evicted: true });
            }
            continue;
        }
        if name.starts_with('.') {
            continue;
        }
        let child = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        if kind.is_dir() {
            walk(&entry.path(), &child, stubs, out)?;
        } else if kind.is_file() && !name.ends_with(".part") {
            let Ok(meta) = std::fs::metadata(entry.path()) else { continue };   // removed meanwhile
            if !meta.is_file() {
                continue;
            }
            #[cfg(unix)]
            let ino = {
                use std::os::unix::fs::MetadataExt;
                Some(meta.ino())
            };
            #[cfg(not(unix))]
            let ino = None;
            out.push(ListedFile { path: child, size: meta.len(), mtime: to_msec(meta.modified()), ino, evicted: false });
        }
    }
    Ok(())
}

/// Every file under `root`/`prefix` in one call (src/storage/folderStore.js `list` for the library folder): a library of a couple of thousand files
/// took about 1.2 s as one readDir per folder plus one stat per file, each a message between the page and the app. Only a folder the fs scope
/// allows (library_folder_root adds the library folder) is read.
#[tauri::command]
pub async fn library_folder_list(app: AppHandle, root: String, prefix: Option<String>, stubs: Option<bool>) -> Result<Vec<ListedFile>, String> {
    let base = PathBuf::from(&root);
    if !app.fs_scope().is_allowed(&base) {
        return Err(format!("{root} is outside the app's file access"));
    }
    let prefix = prefix.unwrap_or_default().trim_end_matches('/').to_string();
    if prefix.split('/').any(|p| p == ".." || p == ".") {
        return Err("invalid prefix".into());
    }
    let dir = if prefix.is_empty() { base } else { base.join(&prefix) };
    let stubs = stubs.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        walk(&dir, &prefix, stubs, &mut out).map(|_| out)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The same listing for web access (web_host.rs), which has resolved `dir` inside the library itself.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub(crate) fn list_files(dir: &std::path::Path, prefix: &str) -> Result<Vec<ListedFile>, String> {
    let mut out = Vec::new();
    walk(dir, prefix, false, &mut out).map(|_| out)
}

#[cfg(test)]
mod tests {
    // Lists a real folder for a comparison with the app's own listing: MAJESTICTAB_LIST_DIR=<folder> MAJESTICTAB_LIST_OUT=<file.json>
    // cargo test --lib library_folder::tests::dump_listing -- --ignored
    #[test]
    #[ignore]
    fn dump_listing() {
        let dir = std::env::var("MAJESTICTAB_LIST_DIR").expect("MAJESTICTAB_LIST_DIR");
        let out_path = std::env::var("MAJESTICTAB_LIST_OUT").expect("MAJESTICTAB_LIST_OUT");
        let mut out = Vec::new();
        super::walk(std::path::Path::new(&dir), "", false, &mut out).unwrap();
        std::fs::write(out_path, serde_json::to_string(&out).unwrap()).unwrap();
    }
}
