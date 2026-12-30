//! Delete all data: removes the files the app keeps in its private space (src/utils/eraseDeviceData.js clears the page's databases, caches and
//! settings). A library folder outside that space (the desktop's, a chosen one, iCloud Drive) is never touched.
//! On Android and iOS the whole cache and temporary folders belong to the app. On the desktop those may also hold the running webview's own files,
//! so only the folders the app makes are removed.

use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use tauri::{AppHandle, Manager};

fn remove(path: &Path) -> Result<(), String> {
    // symlink_metadata: a link is removed, never followed
    let done = match fs::symlink_metadata(path) {
        Ok(found) if found.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) => Err(error),
    };
    match done {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(format!("Could not delete {}: {error}", path.display())),
        _ => Ok(()),
    }
}

/// Removes what is in `dir`, keeping the folder itself.
fn empty(dir: &Path) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(dir) else { return Ok(()) };
    for entry in entries.flatten() {
        remove(&entry.path())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn erase_private_files(app: AppHandle) -> Result<(), String> {
    let text = |error: tauri::Error| error.to_string();
    let cache = app.path().app_cache_dir().map_err(text)?;
    let local = app.path().app_local_data_dir().map_err(text)?;
    let config = app.path().app_config_dir().map_err(text)?;

    remove(&local.join("stem-models"))?;
    // The guitar rig's captures (src/rig.rs)
    remove(&app.path().app_data_dir().map_err(text)?.join("rig"))?;
    for name in ["web-access.json", "web-cert.json"] {
        remove(&config.join(name))?;
    }
    if cfg!(any(target_os = "android", target_os = "ios")) {
        // What the system or the webview holds open may refuse; these are caches
        let _ = empty(&cache);
        let _ = empty(&std::env::temp_dir());
    } else {
        for name in ["stem-split", "provider-staging", "library-read-spool", "bulk-export", "bulk-fill-staging"] {
            remove(&cache.join(name))?;
        }
    }
    // The default library folder of a phone is the app's own (library_folder.rs); iOS keeps it in Documents
    if cfg!(target_os = "android") {
        remove(&app.path().app_data_dir().map_err(text)?.join("library"))?;
    }
    if cfg!(target_os = "ios") {
        empty(&app.path().document_dir().map_err(text)?)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn empty_keeps_the_folder_and_does_not_follow_links() {
        let base = std::env::temp_dir().join(format!("mt-erase-test-{}", std::process::id()));
        let (inside, outside) = (base.join("inside"), base.join("outside"));
        std::fs::create_dir_all(inside.join("a")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("keep"), b"x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, inside.join("link")).unwrap();
        super::empty(&inside).unwrap();
        assert!(inside.is_dir() && std::fs::read_dir(&inside).unwrap().next().is_none());
        assert!(outside.join("keep").exists());
        std::fs::remove_dir_all(&base).unwrap();
    }
}
