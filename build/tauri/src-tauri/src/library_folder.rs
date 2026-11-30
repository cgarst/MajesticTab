//! Where the folder library lives on this device (decided 2026-11-28):
//!   - macOS, Windows, Linux: a visible folder, by default `MajesticTab Library` in the Documents folder; the person can choose another.
//!     A library already in the earlier default (`MajesticTab` in the Music folder) stays there while the new default does not exist yet.
//!   - iOS and iPadOS: `MajesticTab Library` in the app's Documents folder (shown under On My iPhone in the Files app)
//!   - Android: the app's own private folder (a folder chosen through the storage picker comes later)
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
        let home = app.path().home_dir().map_err(|e| e.to_string());
        let documents = app
            .path()
            .document_dir()
            .or_else(|_| home.clone().map(|h| h.join("Documents")))?;
        let root = documents.join("MajesticTab Library");
        // The earlier default: a library already there keeps opening from it (moving it is the person's choice, under Library folder)
        let music = app.path().audio_dir().or_else(|_| home.map(|h| h.join("Music")));
        if let Ok(old) = music.map(|m| m.join("MajesticTab")) {
            let has_files = std::fs::read_dir(&old).map(|mut d| d.next().is_some()).unwrap_or(false);
            if has_files && !root.exists() {
                return Ok(old);
            }
        }
        Ok(root)
    }
}

/// The folder library's root: `chosen` when the person picked one (desktop only; ignored on phones), else the default.
/// Created when missing and allowed in the fs scope. Returns the absolute path.
#[tauri::command]
pub async fn library_folder_root(app: AppHandle, chosen: Option<String>) -> Result<String, String> {
    let picked = chosen.filter(|c| !c.trim().is_empty() && cfg!(not(any(target_os = "ios", target_os = "android"))));
    let root = match picked {
        Some(c) => PathBuf::from(c),
        None => default_root(&app)?,
    };
    std::fs::create_dir_all(&root).map_err(|e| format!("Could not create the library folder: {e}"))?;
    app.fs_scope().allow_directory(&root, true).map_err(|e| e.to_string())?;
    Ok(root.to_string_lossy().into_owned())
}
