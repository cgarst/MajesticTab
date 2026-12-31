//! Native export (library-read's export.rs): one song's pack, or one `.mpak` per song on a background thread under the platform's background task
//! (`library_task.rs`), so mobile backgrounding never stalls the export. The packs go into the folder the player chose,
//! or into `app_cache_dir` for the page to hand to the share sheet.

use crate::library_read::{source_of, Place};
use base64::Engine as _;
use library_read::export::{bar_time_scores, export_packs, export_song, SongPack};
use library_read::song_data::PlayedBars;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

static RUNNING: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);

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

#[tauri::command]
pub fn bulk_export_cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

/// The scores of `views` that a list of bar times maps a recording to, as `{ sha256, data (base64) }`: the page reads the bars
/// they play with alphaTab and gives them to `bulk_export_packs`.
#[tauri::command]
pub async fn bulk_export_bar_scores(app: AppHandle, place: Place, views: Vec<Value>) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let source = source_of(&app, place)?;
        let scores = bar_time_scores(source.as_ref(), &views)?;
        Ok(scores.into_iter().map(|s| json!({ "sha256": s.sha256, "data": base64::engine::general_purpose::STANDARD.encode(s.data) })).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// "Export as .mpak": one song's pack, written into `dir` (a folder of the app's cache that the page reads it from and removes).
#[tauri::command]
pub async fn export_song_pack(app: AppHandle, place: Place, view: Value, played_bars: Option<PlayedBars>, rig: bool, dir: String, now_ms: Option<u64>) -> Result<SongPack, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let source = source_of(&app, place)?;
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        export_song(source.as_ref(), &view, &played_bars.unwrap_or_default(), &PathBuf::from(dir), now_ms, rig)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn bulk_export_packs(
    app: AppHandle,
    place: Place,
    views: Vec<Value>,
    played_bars: Option<PlayedBars>,
    dir: Option<String>,
    now_ms: Option<u64>,
    on_event: Channel<Value>,
) -> Result<Value, String> {
    let guard = Running::take().ok_or_else(|| "An export is already running".to_string())?;
    CANCEL.store(false, Ordering::SeqCst);

    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let source = source_of(&app, place)?;
        let out_dir: PathBuf = match dir {
            Some(chosen) => PathBuf::from(chosen),
            None => {
                let cache_dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("bulk-export");
                let _ = fs::remove_dir_all(&cache_dir);
                fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
                cache_dir
            }
        };

        let mut sink = crate::library_task::sink_with_id(&app, "bulk-export");
        let mut last_sent = std::time::Instant::now() - std::time::Duration::from_secs(1);
        let summary = export_packs(source.as_ref(), &views, &played_bars.unwrap_or_default(), &out_dir, now_ms, sink.as_mut(), &CANCEL, |current, total, name| {
            if current == total || last_sent.elapsed() >= std::time::Duration::from_millis(200) {
                last_sent = std::time::Instant::now();
                let _ = on_event.send(json!({ "type": "progress", "current": current, "total": total, "name": name }));
            }
        })?;

        if summary.cancelled {
            return Ok(json!({ "status": "cancelled", "exported": summary.exported }));
        }
        if summary.exported == 0 && summary.failed.is_empty() {
            return Ok(json!({ "status": "empty", "failed": summary.failed }));
        }
        Ok(json!({
            "status": "done",
            "files": summary.files,
            "exported": summary.exported,
            "failed": summary.failed,
            "skipped": summary.skipped,
            "warnings": summary.warnings,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}
