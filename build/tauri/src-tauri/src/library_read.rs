//! The library read, natively: the Tauri command the page calls (src/libraryReadNative.js). Listing, reconcile, hashing and the pack and JSON
//! reading of every song folder run here, on a thread of their own, under the platform's background task (library_task.rs), so a first read of a
//! large library goes on when the app is left. The merge (src/storage/songFolderMerge.js) stays in the page, which gets what it needs of each
//! song as it is read. Anything Rust cannot read exactly as the page's code would is handed back (`needsJs`), and the page reads it as before.
//!
//! The page's cache is the cache: the state of the last read goes in and comes back (the format is the one the JavaScript read keeps, checked by
//! tests/libraryReadParity.test.mjs), so nothing new is stored, and nothing of this reaches a pack or a backup.

use library_read::path_source::{MirrorSource, PathSource};
use library_read::reconcile::State;
use library_read::run::{run, Event, Finish};
use library_read::source::{Entry, Source};
use library_read::task::{NoTask, Outcome, Reporter, TaskSink};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::ipc::Channel;
use tauri::AppHandle;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Place {
    /// A folder with a path (desktop, iOS, the Android default folder); `stubs`: iCloud placeholders are listed as the files they stand for.
    Path { root: String, #[serde(default)] stubs: bool },
    /// A folder picked with Android's file picker: the plugin's `FsUri` as JSON.
    Saf { uri: String },
    /// A library on a server: its listing, and the folder holding a copy of the files the read opens.
    Mirror { root: String, listing: Vec<Entry> },
}

static RUNNING: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);

/// Whether this build reads natively at all (the page asks before it tries).
#[tauri::command]
pub fn library_read_available() -> bool {
    true
}

#[tauri::command]
pub fn library_read_cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

struct Running;
impl Running {
    fn take() -> Option<Running> {
        (!RUNNING.swap(true, Ordering::SeqCst)).then_some(Running)
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

pub(crate) fn source_of(app: &AppHandle, place: Place) -> Result<Box<dyn Source + Sync>, String> {
    match place {
        Place::Mirror { root, listing } => Ok(Box::new(MirrorSource::new(root, listing))),
        Place::Path { root, stubs } => {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if stubs {
                return Ok(Box::new(PathSource::with_fetcher(root, stubs, |p| crate::icloud::fetch_evicted(p, &|| CANCEL.load(Ordering::SeqCst)))));
            }
            Ok(Box::new(PathSource::new(root, stubs)))
        }
        #[cfg(target_os = "android")]
        Place::Saf { uri } => {
            use tauri::Manager;
            let spool = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("library-read-spool");
            let _ = std::fs::remove_dir_all(&spool);
            std::fs::create_dir_all(&spool).map_err(|e| e.to_string())?;
            let root = crate::library_source_saf::SafProvider::<tauri::Wry>::root_id(&uri).map_err(|e| e.to_string())?;
            Ok(Box::new(library_read::provider::ProviderSource::new(crate::library_source_saf::SafProvider::new(app.clone()), root, spool)))
        }
        #[cfg(not(target_os = "android"))]
        Place::Saf { uri } => {
            let _ = (app, uri);
            Err("A folder chosen with the file picker is read on Android only".into())
        }
    }
}

/// Reads the library. Sends `{ type: 'listed', found }`, `{ type: 'reconciled', result }`, `{ type: 'song', path, inputs | needsJs }` and
/// `{ type: 'progress', done, total }` as it goes; returns `{ status: 'done', hashes }`, `{ status: 'needsJs', why }` or `{ status: 'cancelled' }`.
#[tauri::command]
pub async fn library_read(app: AppHandle, place: Place, state: Option<State>, known: Option<BTreeMap<String, String>>, announce: Option<bool>, on_event: Channel<Value>) -> Result<Value, String> {
    let guard = Running::take().ok_or_else(|| "A library read is already running".to_string())?;
    CANCEL.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let source = source_of(&app, place)?;
        // a reread of a library the page already lists posts no task
        let sink: Box<dyn TaskSink> = if announce.unwrap_or(true) { crate::library_task::sink(&app) } else { Box::new(NoTask::default()) };
        let reporter = Mutex::new(Reporter::new(sink, Box::new(now_ms)));
        let mut last_listed_at: Option<std::time::Instant> = None;
        let mut last_hashed_at: Option<std::time::Instant> = None;
        let min_ipc_gap = std::time::Duration::from_millis(150);
        let finish = run(
            source.as_ref(),
            state,
            &known.unwrap_or_default(),
            &mut |event| match event {
                Event::Listed(found) => {
                    reporter.lock().unwrap().listing(found);
                    let now = std::time::Instant::now();
                    if last_listed_at.map_or(true, |t| now.duration_since(t) >= min_ipc_gap) {
                        last_listed_at = Some(now);
                        let _ = on_event.send(json!({ "type": "listed", "found": found }));
                    }
                }
                Event::Hashed { done, total } => {
                    reporter.lock().unwrap().hashing(done, total);
                    let now = std::time::Instant::now();
                    if done == 0 || done >= total || last_hashed_at.map_or(true, |t| now.duration_since(t) >= min_ipc_gap) {
                        last_hashed_at = Some(now);
                        let _ = on_event.send(json!({ "type": "hashed", "done": done, "total": total }));
                    }
                }
                Event::Reconciled(result) => {
                    let _ = on_event.send(json!({ "type": "reconciled", "result": result }));
                }
                Event::Song { path, inputs } => {
                    let _ = on_event.send(match inputs {
                        Ok(inputs) => json!({ "type": "song", "path": path, "inputs": inputs }),
                        Err(why) => json!({ "type": "song", "path": path, "needsJs": why }),
                    });
                }
                Event::Progress { done, total } => {
                    reporter.lock().unwrap().progress(done, total);
                    let _ = on_event.send(json!({ "type": "progress", "done": done, "total": total }));
                }
            },
            &mut || CANCEL.load(Ordering::SeqCst) || reporter.lock().unwrap().cancelled(),
        );
        let mut reporter = reporter.into_inner().unwrap();
        match finish {
            Ok(Finish::Done { hashes }) => {
                reporter.end(Outcome::Done);
                on_event.send(json!({ "type": "done" })).map_err(|e| e.to_string())?;
                Ok(json!({ "status": "done", "hashes": hashes, "channelDone": true }))
            }
            Ok(Finish::NeedsJs(why)) => {
                // the page reads it all, with its own task
                reporter.end(Outcome::Cancelled);
                Ok(json!({ "status": "needsJs", "why": why }))
            }
            Ok(Finish::Cancelled) => {
                reporter.end(Outcome::Cancelled);
                Ok(json!({ "status": "cancelled" }))
            }
            Err(e) => {
                reporter.end(Outcome::Error);
                Err(e)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
