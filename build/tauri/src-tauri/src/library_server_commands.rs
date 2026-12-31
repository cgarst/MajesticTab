//! The page's side of the library server client (the library-server crate), on every system: the store in
//! src/storage/httpLibraryStore.js calls these. Phones download a song's files with server_fetch_commands.rs as well.

use std::sync::{LazyLock, OnceLock};

use library_server::api::Library;
use library_server::{Env, Error};
use serde_json::Value;
use tauri::ipc::{Channel, InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter};

static APP: OnceLock<AppHandle> = OnceLock::new();

/// One client per server for the whole app.
pub static LIBRARY: LazyLock<Library> = LazyLock::new(|| {
    Library::new(Env {
        // the page keeps the app's log (src/utils/appLog.js), so a failed request is said there
        warn: Box::new(|line| {
            eprintln!("{line}");
            if let Some(app) = APP.get() {
                let _ = app.emit("library-server-log", line);
            }
        }),
        ..Env::default()
    })
});

/// The key is only ever sent over https.
pub fn check_url(url: &str) -> Result<(), Error> {
    url.starts_with("https:").then_some(()).ok_or_else(|| Error::new("The server address must start with https"))
}

#[tauri::command]
pub async fn library_server_call(app: AppHandle, url: String, key: String, op: String, args: Value) -> Result<Value, Error> {
    let _ = APP.set(app);
    check_url(&url)?;
    LIBRARY.call(&url, &key, &op, args).await
}

#[tauri::command]
pub async fn library_server_read(url: String, key: String, path: String, start: u64, end: Option<u64>, on_bytes: Channel<u64>) -> Result<Response, Error> {
    check_url(&url)?;
    let got = move |n| {
        let _ = on_bytes.send(n);
    };
    LIBRARY.read(&url, &key, &path, start, end, &got).await.map(Response::new)
}

#[tauri::command]
pub async fn library_server_read_many(url: String, key: String, paths: Vec<String>) -> Result<Response, Error> {
    check_url(&url)?;
    LIBRARY.read_many(&url, &key, paths).await.map(Response::new)
}

/// The body is the file's bytes; the rest comes in the `mt-write` header, percent-encoded JSON `{ url, key, path, ifVersion? }`.
#[tauri::command]
pub async fn library_server_write(request: Request<'_>) -> Result<Value, Error> {
    let bad = || Error::new("The file to write did not arrive");
    let header = request.headers().get("mt-write").and_then(|v| v.to_str().ok()).ok_or_else(bad)?;
    let args: Value = serde_json::from_str(&percent_encoding::percent_decode_str(header).decode_utf8().map_err(|_| bad())?).map_err(|_| bad())?;
    let data = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        // Android's webview cannot send raw bytes over Tauri's IPC: they arrive as a list of numbers
        InvokeBody::Json(value) => serde_json::from_value(value.clone()).map_err(|_| bad())?,
    };
    let text = |name: &str| args[name].as_str().unwrap_or_default();
    check_url(text("url"))?;
    LIBRARY.write(text("url"), text("key"), text("path"), data, &args).await
}

/// Told as the app is left and brought back: what fails while it is away is asked again.
#[tauri::command]
pub fn library_server_presence(hidden: bool) {
    LIBRARY.set_hidden(hidden);
}
