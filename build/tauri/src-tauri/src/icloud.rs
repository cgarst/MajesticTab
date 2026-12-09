// iCloud Drive access through the operating system, with no network code of our own.
// Signed builds with the iCloud entitlement (iOS and Mac App Store) use the app's ubiquity container,
// which the system syncs and shows as the MajesticTab folder in iCloud Drive / the Files app.
// Unsandboxed macOS builds (direct DMG, no provisioning profile) fall back to ~/Library/Mobile Documents/com~apple~CloudDocs/MajesticTab.
// Either way the JS side reads and writes plain files through the fs plugin.
use std::path::PathBuf;
use objc2_foundation::NSFileManager;
use tauri::AppHandle;
use tauri_plugin_fs::FsExt;

fn ubiquity_documents_root() -> Result<Option<PathBuf>, String> {
    // Nil unless iCloud Drive is on, the user is signed in, and the build carries the iCloud entitlement
    let container = NSFileManager::defaultManager().URLForUbiquityContainerIdentifier(None);
    let Some(path) = container.and_then(|url| url.path()) else { return Ok(None) };
    // Only the Documents folder of a container is shown in Finder / the Files app
    let root = PathBuf::from(path.to_string()).join("Documents");
    std::fs::create_dir_all(&root).map_err(|e| format!("Could not create the iCloud Drive folder: {e}"))?;
    Ok(Some(root))
}

#[cfg(target_os = "macos")]
fn drive_root() -> Result<Option<PathBuf>, String> {
    if let Some(root) = ubiquity_documents_root()? {
        return Ok(Some(root));
    }
    let Some(home) = std::env::var_os("HOME") else { return Ok(None) };
    let cloud_docs = PathBuf::from(home).join("Library/Mobile Documents/com~apple~CloudDocs");
    if !cloud_docs.is_dir() {
        return Ok(None);
    }
    let root = cloud_docs.join("MajesticTab");
    std::fs::create_dir_all(&root).map_err(|e| format!("Could not create the iCloud Drive folder: {e}"))?;
    Ok(Some(root))
}

#[cfg(target_os = "ios")]
fn drive_root() -> Result<Option<PathBuf>, String> {
    ubiquity_documents_root()
}

/// The folder MajesticTab uses inside iCloud Drive, or None when iCloud Drive is unavailable.
/// The folder is added to the fs plugin scope so the webview can read and write it.
#[tauri::command]
pub async fn icloud_drive_root(app: AppHandle) -> Result<Option<String>, String> {
    let Some(root) = drive_root()? else { return Ok(None) };
    app.fs_scope().allow_directory(&root, true).map_err(|e| e.to_string())?;
    Ok(Some(root.to_string_lossy().into_owned()))
}

/// Asks iCloud to bring an evicted file back to this device. The call returns at once; the file appears at `path`
/// when the download finishes, and the caller waits for that.
#[tauri::command]
pub async fn icloud_download(path: String) -> Result<(), String> {
    start_download(std::path::Path::new(&path))
}

fn start_download(path: &std::path::Path) -> Result<(), String> {
    use objc2_foundation::{NSString, NSURL};
    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    NSFileManager::defaultManager()
        .startDownloadingUbiquitousItemAtURL_error(&url)
        .map_err(|e| e.localizedDescription().to_string())
}

/// Requests an evicted iCloud file and waits up to 120s (checking `cancelled`) until the real file is on disk.
pub fn fetch_evicted(path: &std::path::Path, cancelled: &dyn Fn() -> bool) -> Result<(), String> {
    if path.exists() {
        return Ok(());
    }
    start_download(path)?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
    while !path.exists() {
        if cancelled() {
            return Err("cancelled".into());
        }
        if std::time::Instant::now() >= deadline {
            return Err(format!("iCloud has not finished downloading {}. Try again in a moment.", path.display()));
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    Ok(())
}
