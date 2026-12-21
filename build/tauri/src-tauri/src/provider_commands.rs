//! The page's way to a provider's API: one step of provider_api.rs for one search or download.

use crate::provider_api::{self, Provider, Step};
use serde_json::{json, Value};
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

/// A finished file is staged in the app's cache, where the page reads it (as bulk search does) and removes it.
#[tauri::command]
pub async fn provider_step(app: AppHandle, provider: Provider, input: String, audio: bool) -> Result<Value, Value> {
    let failed = |message: &str, fatal: bool| json!({ "message": message, "fatal": fatal });
    let client = provider_api::client().map_err(|e| failed(&e, false))?;
    let step = provider_api::step(&client, &provider, &input, audio)
        .await
        .map_err(|e| failed(e.message(), matches!(e, provider_api::ApiError::Fatal(_))))?;
    let mut said = provider_api::describe(&step);
    if let Step::File { bytes, .. } = &step {
        let dir = staging(&app).map_err(|e| failed(&e, false))?;
        fs::create_dir_all(&dir).map_err(|e| failed(&e.to_string(), false))?;
        let path = dir.join(SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0).to_string());
        fs::write(&path, bytes).map_err(|e| failed(&e.to_string(), false))?;
        said["path"] = json!(path.to_string_lossy());
    }
    Ok(said)
}

/// Checks an address before it is saved as a provider.
#[tauri::command]
pub async fn provider_probe(provider: Provider) -> Result<provider_api::Probe, String> {
    Ok(provider_api::probe(&provider_api::client()?, &provider).await)
}

fn staging(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_cache_dir().map(|d| d.join("provider-staging")).map_err(|e| e.to_string())
}

/// Removes a staged file once the page has read it. Nothing outside the staging folder.
#[tauri::command]
pub fn provider_discard(app: AppHandle, path: String) {
    let path = std::path::PathBuf::from(path);
    if staging(&app).is_ok_and(|dir| path.parent() == Some(dir.as_path())) {
        let _ = fs::remove_file(path);
    }
}
