//! The Downloads folder, for the file a web search in the system browser was for (`src/downloadsWatch.js`). The page asks
//! for access first and lists only once it was given. Top level only, and `downloads_read` takes a bare file name.

use std::path::PathBuf;
use tauri::Manager;

/// Larger than any tab or recording the app takes.
const MAX_BYTES: u64 = 500 * 1024 * 1024;

#[derive(serde::Serialize)]
pub struct Download {
    id: String,
    name: String,
    size: u64,
    /// Milliseconds since 1970
    modified: u64,
}

fn dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().download_dir().map_err(|e| e.to_string())
}

/// True when the folder can be read. On macOS the first call raises the system's prompt and returns once it is answered,
/// so it runs off the main thread.
#[tauri::command]
pub async fn downloads_access(app: tauri::AppHandle) -> Result<bool, String> {
    let dir = dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || std::fs::read_dir(dir).is_ok())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn downloads_path(app: tauri::AppHandle) -> Result<String, String> {
    Ok(dir(&app)?.to_string_lossy().into_owned())
}

/// The files with one of these extensions. A file a browser is still writing has a `.part` twin or another extension.
#[tauri::command]
pub async fn downloads_list(app: tauri::AppHandle, extensions: Vec<String>) -> Result<Vec<Download>, String> {
    let dir = dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || list(&dir, &extensions))
        .await
        .map_err(|e| e.to_string())?
}

fn list(dir: &std::path::Path, extensions: &[String]) -> Result<Vec<Download>, String> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let extension = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
        if name.starts_with('.') || !extension.is_some_and(|e| extensions.contains(&e)) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() || meta.len() > MAX_BYTES || dir.join(format!("{name}.part")).exists() {
            continue;
        }
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as u64);
        found.push(Download { id: name.clone(), name, size: meta.len(), modified });
    }
    Ok(found)
}

#[tauri::command]
pub async fn downloads_read(app: tauri::AppHandle, name: String) -> Result<tauri::ipc::Response, String> {
    if name.contains(['/', '\\']) || name == ".." {
        return Err("Not a file in Downloads".into());
    }
    let path = dir(&app)?.join(name);
    tauri::async_runtime::spawn_blocking(move || {
        let size = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
        if size > MAX_BYTES {
            return Err("That file is too large".to_string());
        }
        std::fs::read(path).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
