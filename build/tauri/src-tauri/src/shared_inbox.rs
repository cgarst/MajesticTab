//! Files the iOS share extension (`build/tauri/ios-share-extension`) left in the app group's Inbox.

use crate::OpenedFilePayload;

/// Takes what has been shared since the last call, oldest first. Empty on every system but iOS.
#[tauri::command]
pub fn take_shared_files() -> Vec<OpenedFilePayload> {
    #[cfg(target_os = "ios")]
    return take();
    #[cfg(not(target_os = "ios"))]
    Vec::new()
}

#[cfg(target_os = "ios")]
fn take() -> Vec<OpenedFilePayload> {
    use objc2_foundation::{NSFileManager, NSString};

    // A song pack is read piece by piece while it is open, so what was taken stays until the next run
    static CLEARED: std::sync::Once = std::sync::Once::new();
    let kept = std::env::temp_dir().join("shared");
    CLEARED.call_once(|| {
        let _ = std::fs::remove_dir_all(&kept);
    });

    let group = NSString::from_str("group.net.zathu.majestictab");
    let Some(inbox) = NSFileManager::defaultManager()
        .containerURLForSecurityApplicationGroupIdentifier(&group)
        .and_then(|url| url.path())
        .map(|path| std::path::PathBuf::from(path.to_string()).join("Inbox"))
    else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&inbox) else {
        return Vec::new();
    };
    let mut folders: Vec<_> = entries
        .flatten()
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| (e.metadata().and_then(|m| m.modified()).ok(), e.path(), e.file_name()))
        .collect();
    folders.sort();

    let mut taken = Vec::new();
    for (_, folder, id) in folders {
        let target = kept.join(id);
        if std::fs::create_dir_all(&kept).and_then(|_| std::fs::rename(&folder, &target)).is_err() {
            continue;
        }
        let file = std::fs::read_dir(&target).ok().and_then(|mut d| d.next()?.ok());
        if let Some(payload) = file.and_then(|f| crate::load_file_from_path_or_url(f.path().to_str()?)) {
            taken.push(payload);
        }
    }
    taken
}
