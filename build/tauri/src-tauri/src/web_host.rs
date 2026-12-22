//! Web access (desktop only, off until switched on in Settings): the app serves its own frontend and the library folder to
//! browsers on the local network. The server, its sign-in and what a browser may reach are the `web-core` crate
//! (web-core/src/host.rs), shared with the server container; here is what the app answers for itself.
//!
//!   - A browser can ask the app to split songs and to cast, and read how that goes. The app does both (the audio is here).
//!   - `seed` hands a paired browser what the app keeps outside the folder (webSeed.js): settings, recents, the library index.
//!   - No Tauri command is forwarded.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_fs::FsExt;
use web_core::host::{self, Allow, Asset, DeviceInfo, Endpoint, Host, Options, Reply, Running, DEFAULT_PORT};

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);

/// What the app last said about splitting (bulkStems/bulkStemsTool.js), for browsers to show.
static SPLIT_STATE: Mutex<Value> = Mutex::new(Value::Null);

/// What the app last said about casting (cast/castHost.js), for browsers to show.
static CAST_STATE: Mutex<Value> = Mutex::new(Value::Null);

/// Browsers waiting for the app's answer, by request number.
static SEEDS: Mutex<BTreeMap<u64, mpsc::Sender<String>>> = Mutex::new(BTreeMap::new());
static SEED_NEXT: AtomicU64 = AtomicU64::new(1);
/// How long a browser waits for the app, which may be busy reading a library.
const SEED_WAIT: Duration = Duration::from_secs(10);

/// The app as web-core's host: `assets` are its frontend, `tell` sends the page an event.
struct App {
    assets: Box<dyn Fn(&str) -> Option<Asset> + Send + Sync>,
    tell: Box<dyn Fn(&str, Value) + Send + Sync>,
}

impl Host for App {
    fn asset(&self, path: &str) -> Option<Asset> {
        (self.assets)(path)
    }

    fn changed(&self) {
        (self.tell)("web-host-changed", Value::Null);
    }

    fn can(&self) -> Value {
        json!({ "split": "app", "cast": "app" })
    }

    fn seed(&self, part: &str) -> Result<String, String> {
        let id = SEED_NEXT.fetch_add(1, Ordering::SeqCst);
        let (send, receive) = mpsc::channel();
        SEEDS.lock().map_err(|e| e.to_string())?.insert(id, send);
        (self.tell)("web-host-seed", json!({ "id": id, "part": part }));
        let answer = receive.recv_timeout(SEED_WAIT).map_err(|_| "The app did not answer".to_string());
        if let Ok(mut waiting) = SEEDS.lock() {
            waiting.remove(&id);
        }
        answer
    }

    fn changes_off(&self) -> &'static str {
        "Changes are off. Turn on Allow changes on the computer."
    }

    fn endpoint(&self, name: &str) -> Option<Endpoint> {
        let (post, writes) = match name {
            "split" | "cast" => (false, false),
            "split_run" => (true, true),
            // Casting writes nothing to the library, so it needs no Allow changes
            "cast_run" => (true, false),
            _ => return None,
        };
        Some(Endpoint { post, writes })
    }

    fn call(&self, name: &str, _: &HashMap<String, String>, body: Vec<u8>) -> Reply {
        let said = |state: &Mutex<Value>| Reply::Json(state.lock().map(|s| s.clone()).unwrap_or(Value::Null));
        match name {
            "split" => said(&SPLIT_STATE),
            "cast" => said(&CAST_STATE),
            _ => match serde_json::from_slice(&body) {
                Ok(ask) => {
                    (self.tell)(if name == "split_run" { "web-host-split" } else { "web-host-cast" }, ask);
                    Reply::Json(Value::Null)
                }
                Err(e) => Reply::Error(400, e.to_string()),
            },
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebHostInfo {
    port: u16,
    addresses: Vec<String>,
    other_addresses: Vec<String>,
    code: String,
    allow_changes: bool,
    allow_http: bool,
    require_code: bool,
    devices: Vec<DeviceInfo>,
}

fn info(running: &Running) -> WebHostInfo {
    let (addresses, other_addresses) = web_core::shown_addresses();   // the QR code takes the first
    let allows = running.allows();
    WebHostInfo { port: running.port(), addresses, other_addresses, code: running.code(), allow_changes: allows.changes, allow_http: allows.http, require_code: allows.code, devices: running.devices() }
}

fn start(root: PathBuf, config: PathBuf, port: u16, allow: Allow, app: App) -> Result<Running, String> {
    let options = Options {
        root,
        devices_file: config.join("web-access.json"),
        certificate_file: Some(config.join("web-cert.json")),
        port,
        allow,
        password: None,
        hostnames: Vec::new(),
        behind_proxy: false,
    };
    host::start(options, Arc::new(app))
}

fn config_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path().app_config_dir().map_err(|e| e.to_string())
}

/// Starts serving `root` (the library folder the page opened; it must be one the app may already read). Already running: its details.
#[tauri::command]
pub async fn web_host_start(app: AppHandle, root: String, allow_changes: bool, allow_http: bool, require_code: bool) -> Result<WebHostInfo, String> {
    let mut slot = RUNNING.lock().map_err(|e| e.to_string())?;
    if let Some(running) = slot.as_ref() {
        return Ok(info(running));
    }
    let root = PathBuf::from(root);
    if !app.fs_scope().is_allowed(&root) {
        return Err("That folder is outside the app's file access".into());
    }
    let assets = {
        let app = app.clone();
        move |path: &str| app.asset_resolver().get(path.to_string()).map(|a| (a.bytes, a.mime_type))
    };
    let tell = {
        let app = app.clone();
        move |event: &str, payload: Value| {
            let _ = app.emit(event, payload);
        }
    };
    let allow = Allow { changes: allow_changes, http: allow_http, code: require_code };
    let running = start(root, config_dir(&app)?, DEFAULT_PORT, allow, App { assets: Box::new(assets), tell: Box::new(tell) })?;
    let out = info(&running);
    *slot = Some(running);
    Ok(out)
}

#[tauri::command]
pub fn web_host_status() -> Option<WebHostInfo> {
    RUNNING.lock().ok()?.as_ref().map(info)
}

#[tauri::command]
pub fn web_host_split_state(state: Value) {
    if let Ok(mut slot) = SPLIT_STATE.lock() {
        *slot = state;
    }
}

#[tauri::command]
pub fn web_host_cast_state(state: Value) {
    if let Ok(mut slot) = CAST_STATE.lock() {
        *slot = state;
    }
}

/// The app's answer to a browser's `seed` request: JSON.
#[tauri::command]
pub fn web_host_seed_put(id: u64, body: String) {
    if let Some(waiting) = SEEDS.lock().ok().and_then(|mut all| all.remove(&id)) {
        let _ = waiting.send(body);
    }
}

#[tauri::command]
pub fn web_host_stop() {
    if let Ok(mut slot) = RUNNING.lock() {
        slot.take();
    }
}

fn running(apply: impl FnOnce(&Running)) {
    if let Ok(slot) = RUNNING.lock() {
        if let Some(running) = slot.as_ref() {
            apply(running);
        }
    }
}

#[tauri::command]
pub fn web_host_allow_changes(allow: bool) {
    running(|r| r.allow_changes(allow));
}

#[tauri::command]
pub fn web_host_allow_http(allow: bool) {
    running(|r| r.allow_http(allow));
}

#[tauri::command]
pub fn web_host_require_code(require: bool) {
    running(|r| r.require_code(require));
}

/// Unpairs one browser.
#[tauri::command]
pub fn web_host_remove(app: AppHandle, id: String) -> Result<(), String> {
    let slot = RUNNING.lock().map_err(|e| e.to_string())?;
    match slot.as_ref() {
        Some(running) => running.remove(&id),
        None => host::remove_device(&config_dir(&app)?.join("web-access.json"), &id).map(|_| ()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// Serves a folder until killed, for driving the real page in a browser:
    /// MAJESTICTAB_WEB_ROOT=<folder> MAJESTICTAB_WEB_ASSETS=<frontend-dist> cargo test --lib web_host::tests::serve -- --ignored --nocapture
    #[test]
    #[ignore]
    fn serve() {
        let root = PathBuf::from(std::env::var("MAJESTICTAB_WEB_ROOT").expect("MAJESTICTAB_WEB_ROOT"));
        let assets = PathBuf::from(std::env::var("MAJESTICTAB_WEB_ASSETS").expect("MAJESTICTAB_WEB_ASSETS"));
        let load = move |path: &str| {
            let mime = match path.rsplit('.').next().unwrap_or("") {
                "html" => "text/html; charset=utf-8",
                "js" | "mjs" => "text/javascript",
                "css" => "text/css",
                "svg" => "image/svg+xml",
                "wasm" => "application/wasm",
                _ => "application/octet-stream",
            };
            fs::read(assets.join(path.trim_start_matches('/'))).ok().map(|b| (b, mime.to_string()))
        };
        // What the app would hand a browser: <MAJESTICTAB_WEB_SEED>/<part>.json
        let seeds = PathBuf::from(std::env::var("MAJESTICTAB_WEB_SEED").unwrap_or_default());
        let answer = move |event: &str, payload: Value| {
            if event == "web-host-seed" {
                let part = payload["part"].as_str().unwrap_or("");
                web_host_seed_put(payload["id"].as_u64().unwrap_or(0), fs::read_to_string(seeds.join(format!("{part}.json"))).unwrap_or_else(|_| "{}".into()));
            }
        };
        let state = std::env::temp_dir().join(format!("mt-web-devices-{}", web_core::host::new_token()));
        let allow = Allow { changes: std::env::var_os("MAJESTICTAB_WEB_READ_ONLY").is_none(), http: std::env::var_os("MAJESTICTAB_WEB_NO_HTTP").is_none(), code: std::env::var_os("MAJESTICTAB_WEB_NO_CODE").is_none() };
        let running = start(root, state, DEFAULT_PORT, allow, App { assets: Box::new(load), tell: Box::new(answer) }).unwrap();
        loop {
            println!("port {} code {}", running.port(), running.code());
            std::thread::sleep(Duration::from_secs(5));
        }
    }
}
