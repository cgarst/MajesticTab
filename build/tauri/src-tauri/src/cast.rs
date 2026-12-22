//! Cast to a TV: the page draws the score as video (cursor, countdown, the mixed audio) one segment at a time, and it is
//! served to a Google Cast receiver as an HLS stream. The device is only a controller afterwards.
//!
//! The stream and the link to the TV are in web-core/src/cast.rs, which the server container uses too. Here are the commands
//! the page calls and the events it hears (`cast-segment`, `cast-status`). Receivers are found with the same mDNS layer Jam
//! mode uses (`jam::discovery`).

use crate::jam::discovery;
use base64::Engine as _;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use web_core::cast::{receivers, Caster, Event, Events, Found, Receiver, SERVICE_TYPE};

#[derive(Default)]
pub struct CastState(Arc<Caster>);

fn text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

fn events(app: AppHandle) -> Events {
    Arc::new(move |event| {
        let _ = match event {
            Event::Segment(key) => app.emit("cast-segment", key),
            Event::Status(status) => app.emit("cast-status", status),
        };
    })
}

/// A call that waits for the TV, off the async runtime.
async fn waiting<T: Send + 'static>(state: &State<'_, CastState>, call: impl FnOnce(&Caster) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let caster = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || call(&caster)).await.map_err(text)?
}

/// Receivers on the network, found by browsing for a few seconds. Blocking, so off the async runtime.
#[tauri::command]
pub async fn cast_discover(timeout_ms: Option<u64>) -> Result<Vec<Receiver>, String> {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(3000).clamp(500, 10000));
    let hosts = tauri::async_runtime::spawn_blocking(move || discovery::discover(SERVICE_TYPE, timeout))
        .await
        .map_err(text)??;
    Ok(receivers(hosts.into_iter().map(|h| Found { name: h.name, addr: h.addr, port: h.port, txt: h.txt }).collect()))
}

/// Hands the page's drawn segment (`init`, `seg0`, `seg1`, ...) to the server. The request body is one length byte, the name and
/// then the bytes; on Android, whose webview cannot send bytes as they are, they come as base64 text with the name beside it.
#[tauri::command]
pub fn cast_segment_put(state: State<'_, CastState>, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let (key, bytes) = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => {
            let length = *bytes.first().ok_or("Expected a name")? as usize;
            let name = bytes.get(1..1 + length).ok_or("Expected a name")?;
            (String::from_utf8_lossy(name).into_owned(), bytes[1 + length..].to_vec())
        }
        tauri::ipc::InvokeBody::Json(body) => {
            let key = body.get("key").and_then(|v| v.as_str()).ok_or("Expected a name")?.to_string();
            let encoded = body.get("base64").and_then(|v| v.as_str()).ok_or("Expected video")?;
            (key, base64::engine::general_purpose::STANDARD.decode(encoded).map_err(text)?)
        }
    };
    state.0.put(key, bytes)
}

/// Serves the stream, connects to the receiver and starts it. Returns when the receiver accepted it.
#[tauri::command]
pub async fn cast_start(
    app: AppHandle,
    state: State<'_, CastState>,
    addr: String,
    port: u16,
    duration: f32,
    segment: f32,
    title: String,
    artist: String,
) -> Result<(), String> {
    let events = events(app);
    waiting(&state, move |caster| caster.start(addr, port, duration, segment, title, artist, 0, None, events)).await
}

#[tauri::command]
pub async fn cast_control(state: State<'_, CastState>, action: String, time: Option<f32>) -> Result<(), String> {
    waiting(&state, move |caster| caster.control(&action, time)).await
}

/// The sound changed: the receiver loads the stream again and goes to `resume` seconds.
#[tauri::command]
pub async fn cast_reload(
    state: State<'_, CastState>,
    duration: f32,
    segment: f32,
    resume: f32,
    title: String,
    artist: String,
) -> Result<(), String> {
    waiting(&state, move |caster| caster.reload(duration, segment, resume, title, artist)).await
}

/// Stops the receiver app, so the TV goes back to its home screen, and drops the drawn segments.
#[tauri::command]
pub fn cast_stop(state: State<'_, CastState>) -> Result<(), String> {
    state.0.stop();
    Ok(())
}

/// AirPlay (Apple builds): the system's own player in the webview takes the stream to the receiver the person picked in Apple's
/// picker, so there is no connection of ours to a TV. This serves the same pieces as `cast_start` and returns the master playlist's
/// address, which the page gives to a `<video>`; the receiver then fetches it from this device.
#[tauri::command]
pub async fn airplay_serve(
    app: AppHandle,
    state: State<'_, CastState>,
    duration: f32,
    segment: f32,
    bandwidth: u32,
    codecs: String,
    width: u32,
    height: u32,
) -> Result<String, String> {
    let events = events(app);
    waiting(&state, move |caster| caster.serve_airplay(duration, segment, bandwidth, codecs, width, height, events)).await
}

/// The sound or picture changed: the stream has a new length and new pieces. Returns the master playlist's new address.
#[tauri::command]
pub fn airplay_reload(state: State<'_, CastState>, duration: f32, segment: f32) -> Result<String, String> {
    state.0.reload_airplay(duration, segment)
}
