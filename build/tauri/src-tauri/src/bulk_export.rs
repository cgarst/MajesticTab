//! Native bulk export: builds `.mpak` / file-tree Stored ZIPs on a background thread under the platform's background task
//! (`library_task.rs`), writing directly to a file in `app_cache_dir` so mobile backgrounding never stalls the export.

use crate::library_read::{source_of, Place};
use library_read::export::{export_files, export_packs};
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

#[tauri::command]
pub async fn bulk_export_save_to(src_path: String, dst_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        fs::copy(&src_path, &dst_path).map(|_| ()).map_err(|e| format!("Could not save export: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn bulk_export_cleanup(path: String) -> Result<(), String> {
    let _ = fs::remove_file(&path);
    Ok(())
}

#[tauri::command]
pub async fn bulk_export_zip(
    app: AppHandle,
    place: Place,
    mode: String,
    filename: String,
    views: Option<Vec<Value>>,
    now_ms: Option<u64>,
    on_event: Channel<Value>,
) -> Result<Value, String> {
    let guard = Running::take().ok_or_else(|| "An export is already running".to_string())?;
    CANCEL.store(false, Ordering::SeqCst);

    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let source = source_of(&app, place)?;
        let cache_dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("bulk-export");
        let _ = fs::remove_dir_all(&cache_dir);
        fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
        let safe_name: String = filename
            .chars()
            .map(|c| if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { '_' } else { c })
            .collect();
        let out_path: PathBuf = cache_dir.join(if safe_name.is_empty() { "export.zip".to_string() } else { safe_name });

        let mut sink = crate::library_task::sink_with_id(&app, "bulk-export");
        let mut last_sent = std::time::Instant::now() - std::time::Duration::from_secs(1);

        let summary = if mode == "files" {
            export_files(source.as_ref(), &out_path, sink.as_mut(), &CANCEL, |current, total, name| {
                if current == total || last_sent.elapsed() >= std::time::Duration::from_millis(200) {
                    last_sent = std::time::Instant::now();
                    let _ = on_event.send(json!({ "type": "progress", "current": current, "total": total, "name": name }));
                }
            })?
        } else {
            let list = views.unwrap_or_default();
            export_packs(source.as_ref(), &list, &out_path, now_ms, sink.as_mut(), &CANCEL, |current, total, name| {
                if current == total || last_sent.elapsed() >= std::time::Duration::from_millis(200) {
                    last_sent = std::time::Instant::now();
                    let _ = on_event.send(json!({ "type": "progress", "current": current, "total": total, "name": name }));
                }
            })?
        };

        if summary.cancelled {
            return Ok(json!({ "status": "cancelled" }));
        }
        if summary.exported == 0 && summary.failed.is_empty() {
            let _ = fs::remove_file(&out_path);
            return Ok(json!({ "status": "empty", "failed": summary.failed, "skipped": summary.skipped }));
        }
        Ok(json!({
            "status": "done",
            "zipPath": out_path.to_string_lossy(),
            "exported": summary.exported,
            "failed": summary.failed,
            "skipped": summary.skipped,
            "warnings": summary.warnings,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}
