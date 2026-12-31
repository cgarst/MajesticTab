//! The page's side of the song downloads (the library-server crate's download.rs) on phones and tablets. On the iPhone or iPad it also holds the background task
//! (library_task_ios.rs) that keeps the app going while a song's files arrive from a library server; on Android the page asks for
//! that task itself (src/utils/songLoadHold.js).

use std::path::{Component, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

#[cfg(target_os = "ios")]
use crate::library_task_ios::{begin_song_task, end_song_task, library_task_progress};
use crate::library_server_commands::{check_url, LIBRARY};
use library_server::download::{Downloader, Wanted};

/// A song whose files are here sooner than this needs no task (and so shows nothing).
#[cfg(target_os = "ios")]
const DELAY: Duration = Duration::from_millis(500);
/// How long the task is held for a server that stops answering.
#[cfg(target_os = "ios")]
const LIMIT: Duration = Duration::from_secs(600);

static DOWNLOADS: LazyLock<Arc<Downloader>> = LazyLock::new(Arc::default);

/// Starts downloading `files` into `dir`, a folder of the app's cache, and returns at once.
#[tauri::command]
pub async fn server_fetch(app: AppHandle, url: String, key: String, dir: String, title: Option<String>, files: Vec<Wanted>) -> Result<(), String> {
    let dir = PathBuf::from(dir);
    let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    if check_url(&url).is_err() || !dir.starts_with(&cache) || dir.components().any(|c| c == Component::ParentDir) {
        return Err("That download is not allowed.".into());
    }
    if files.iter().any(|f| f.name.is_empty() || !f.name.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Err("That file name is not allowed.".into());
    }
    sweep(&dir);
    #[cfg(target_os = "ios")]
    let (names, total): (Vec<String>, u64) = (files.iter().map(|f| f.name.clone()).collect(), files.iter().map(|f| f.size).sum());
    DOWNLOADS.add(LIBRARY.client(&url, &key), dir, files).await.map_err(|e| e.message)?;
    #[cfg(target_os = "ios")]
    tauri::async_runtime::spawn(hold(app, names, total, title.unwrap_or_default()));
    #[cfg(not(target_os = "ios"))]
    let _ = title;
    Ok(())
}

/// Resolves when the file `name` is here (true) or cannot be had (false), telling `on_bytes` how much of it has arrived.
#[tauri::command]
pub async fn server_fetch_wait(name: String, on_bytes: Channel<u64>) -> bool {
    DOWNLOADS
        .wait(&name, |got| {
            let _ = on_bytes.send(got);
        })
        .await
}

/// Holds the background task while the files are on their way. A later song's task takes this one's place.
#[cfg(target_os = "ios")]
async fn hold(app: AppHandle, names: Vec<String>, total: u64, title: String) {
    tokio::time::sleep(DELAY).await;
    if DOWNLOADS.pending(&names).is_none() {
        return;
    }
    let task = begin_song_task(&app, &title, true);
    if task == 0 {
        return;
    }
    let started = std::time::Instant::now();
    while DOWNLOADS.pending(&names).is_some() && started.elapsed() < LIMIT && crate::library_task_ios::is_current(task) {
        library_task_progress(DOWNLOADS.got(&names) as usize, total as usize);
        tokio::time::sleep(DELAY).await;
    }
    end_song_task(task, DOWNLOADS.pending(&names).is_none());
}

/// Removes what an earlier run left and the page never took over.
fn sweep(dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let old = entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > Duration::from_secs(86_400));
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}
