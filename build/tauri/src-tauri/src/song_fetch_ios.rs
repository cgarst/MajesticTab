//! Brings all of a song's files onto the iPhone or iPad at once when it is opened from a cloud folder. It is done here because iOS
//! may suspend the page once the app is left: the page would ask for one file, then not ask for the next until the person came back.
//! iCloud goes on downloading what was asked for by itself; another provider's file is waited for by a coordinated read, under a
//! background task (library_task_ios.rs) that begins and ends here, so it needs nothing from the page either.

use std::path::{Path, PathBuf};
use std::ptr::NonNull;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use block2::RcBlock;
use objc2_foundation::{NSError, NSFileCoordinator, NSFileCoordinatorReadingOptions, NSFileManager, NSString, NSURL};
use tauri::AppHandle;
use tauri_plugin_fs::FsExt;

use crate::library_task_ios::{begin_song_task, end_song_task, library_task_progress};

/// A song whose files are here sooner than this needs no task (and so shows nothing).
const DELAY: Duration = Duration::from_millis(500);
/// How long the task is held for a provider that never answers.
const LIMIT: Duration = Duration::from_secs(600);

/// Starts fetching every file under `folder` (a song's or a book's) and returns at once.
#[tauri::command]
pub fn song_fetch(app: AppHandle, folder: String, title: Option<String>) -> Result<(), String> {
    let folder = PathBuf::from(folder);
    if !app.fs_scope().is_allowed(&folder) {
        return Err("That folder is not part of the library.".into());
    }
    std::thread::spawn(move || fetch_all(&app, &folder, title.as_deref().unwrap_or_default()));
    Ok(())
}

fn fetch_all(app: &AppHandle, folder: &Path, title: &str) {
    let started = Instant::now();
    let (sent, done) = mpsc::channel();
    let folder = folder.to_path_buf();
    // The listing is a thread of its own too: a provider may have to fetch it, and the task must not wait for that
    std::thread::spawn(move || {
        fetch(&folder);
        let mut files = Vec::new();
        list(&folder, &mut files);
        let _ = sent.send(Step::Listed(files.len()));
        for file in files {
            let sent = sent.clone();
            std::thread::spawn(move || {
                fetch(&file);
                let _ = sent.send(Step::Fetched);
            });
        }
    });

    let (mut total, mut fetched, mut task, mut asked) = (None, 0, 0, false);
    while total != Some(fetched) && started.elapsed() < LIMIT {
        match done.recv_timeout(DELAY) {
            Ok(Step::Listed(n)) => total = Some(n),
            Ok(Step::Fetched) => fetched += 1,
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        if !asked && total != Some(fetched) && started.elapsed() >= DELAY {
            asked = true;
            task = begin_song_task(app, title, false);
        }
        if task != 0 {
            library_task_progress(fetched, total.unwrap_or(0));
        }
    }
    if task != 0 {
        end_song_task(task, total == Some(fetched));
    }
}

enum Step {
    Listed(usize),
    Fetched,
}

/// The files under `dir`, one that iCloud holds (a hidden ".name.icloud" stub) by its real name. Other hidden files are left.
fn list(dir: &Path, files: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        if let Some(real) = name.strip_prefix('.').and_then(|n| n.strip_suffix(".icloud")) {
            let real = dir.join(real);
            if !real.exists() {
                files.push(real);
            }
        } else if name.starts_with('.') {
            continue;
        } else if path.is_dir() {
            list(&path, files);
        } else {
            files.push(path);
        }
    }
}

/// Asks for one file and waits until it is here: a coordinated read makes a provider download it. A failure is left to the page's own
/// read, which reports it.
fn fetch(path: &Path) {
    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    // Not an iCloud item: an error, which says nothing here
    let _ = NSFileManager::defaultManager().startDownloadingUbiquitousItemAtURL_error(&url);
    let coordinator = NSFileCoordinator::new();
    let read = RcBlock::new(|_: NonNull<NSURL>| {});
    let mut error: Option<objc2::rc::Retained<NSError>> = None;
    coordinator.coordinateReadingItemAtURL_options_error_byAccessor(&url, NSFileCoordinatorReadingOptions(0), Some(&mut error), &read);
}
