//! Cast to a TV: the page renders a video of the score (cursor, countdown and the mixed audio in one MP4) and this
//! module hands it to a Google Cast receiver. The device is only a controller afterwards.
//!
//! No Google Cast SDK (proprietary, needs Play Services): `rust_cast` speaks CASTV2 to the stock Default Media
//! Receiver. Receivers are found with the same mDNS layer Jam mode uses (`jam::discovery`).
//!
//! - `cast_file_*` stage the finished MP4 in the cache folder, in chunks like the stem split does.
//! - `cast_start` serves that file on the LAN (random path, Range support), connects, launches the receiver and LOADs it.
//! - One worker thread owns the (blocking) connection: it polls the status once a second, sends the keep-alive, and
//!   runs `cast_control` requests. A page that waits longer than `REPLY_WAIT` gets an error; the worker is dropped when
//!   its socket fails.

use crate::jam::{discovery, DiscoveredHost};
use base64::Engine as _;
use rust_cast::channels::media::{Media, PlayerState, StreamType};
use rust_cast::channels::receiver::CastDeviceApp;
use rust_cast::CastDevice;
use serde::Serialize;
use std::borrow::Cow;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::UdpSocket;
use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

const SERVICE_TYPE: &str = "_googlecast._tcp.local.";
const REPLY_WAIT: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_secs(1);
const PING: Duration = Duration::from_secs(5);

#[derive(Default)]
pub struct CastState {
    session: Mutex<Option<Session>>,
}

struct Session {
    commands: Sender<Command>,
    server: Arc<tiny_http::Server>,
}

enum Command {
    Pause(Sender<Result<(), String>>),
    Play(Sender<Result<(), String>>),
    Seek(f32, Sender<Result<(), String>>),
    Stop,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Receiver {
    id: String,
    name: String,
    model: String,
    addr: String,
    port: u16,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Status {
    /// `loading`, `playing`, `paused`, `buffering`, `idle` or `ended`; `lost` when the receiver cannot be reached.
    state: &'static str,
    time: f32,
}

fn text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_cache_dir().map_err(text)?.join("cast"))
}

fn file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(dir(app)?.join("video.mp4"))
}

/// Receivers on the network, found by browsing for a few seconds. Blocking, so off the async runtime.
#[tauri::command]
pub async fn cast_discover(timeout_ms: Option<u64>) -> Result<Vec<Receiver>, String> {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(3000).clamp(500, 10000));
    let hosts = tauri::async_runtime::spawn_blocking(move || discovery::discover(SERVICE_TYPE, timeout))
        .await
        .map_err(text)??;
    Ok(receivers(hosts))
}

fn receivers(hosts: Vec<DiscoveredHost>) -> Vec<Receiver> {
    let mut out: Vec<Receiver> = hosts
        .into_iter()
        // `ca` is a capability mask; bit 0 is video out, so a speaker (audio out only) cannot show the video
        .filter(|h| h.txt.get("ca").and_then(|v| v.parse::<u32>().ok()).map_or(true, |ca| ca & 1 != 0))
        .map(|h| Receiver {
            id: h.txt.get("id").cloned().unwrap_or_else(|| h.name.clone()),
            name: h.txt.get("fn").cloned().filter(|n| !n.is_empty()).unwrap_or_else(|| h.name.clone()),
            model: h.txt.get("md").cloned().unwrap_or_default(),
            addr: h.addr,
            port: h.port,
        })
        .collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.id.cmp(&b.id)));
    out.dedup_by(|a, b| a.id == b.id);
    out
}

/// Starts an empty video file; `cast_file_append` adds to it.
#[tauri::command]
pub fn cast_file_begin(app: AppHandle) -> Result<(), String> {
    let dir = dir(&app)?;
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).map_err(text)?;
    File::create(file(&app)?).map_err(text)?;
    Ok(())
}

#[tauri::command]
pub fn cast_file_append(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    // Android's webview cannot send bytes as they are, so there they come as base64 text
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => Cow::Borrowed(bytes.as_slice()),
        tauri::ipc::InvokeBody::Json(body) => {
            let encoded = body.get("base64").and_then(|v| v.as_str()).ok_or("Expected video")?;
            Cow::Owned(base64::engine::general_purpose::STANDARD.decode(encoded).map_err(text)?)
        }
    };
    let mut out = OpenOptions::new().append(true).open(file(&app)?).map_err(text)?;
    out.write_all(&bytes).map_err(text)
}

/// The address of this device that `host` can reach, found by asking the routing table (nothing is sent).
fn address_towards(host: &str) -> Result<String, String> {
    let socket = UdpSocket::bind("0.0.0.0:0").map_err(text)?;
    socket.connect((host, 9)).map_err(text)?;
    Ok(socket.local_addr().map_err(text)?.ip().to_string())
}

fn random_token() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut out = String::new();
    for _ in 0..2 {
        out.push_str(&format!("{:016x}", std::collections::hash_map::RandomState::new().build_hasher().finish()));
    }
    out
}

/// Serves `path` at `/<token>.mp4` with Range support (the receiver seeks with ranges), until the server is unblocked. Each
/// request has its own thread: the receiver keeps one stream open while it asks for the place a seek goes to.
fn serve(server: Arc<tiny_http::Server>, path: PathBuf, token: String) {
    let url = format!("/{token}.mp4");
    for request in server.incoming_requests() {
        if request.url() != url {
            let _ = request.respond(tiny_http::Response::empty(404));
            continue;
        }
        let path = path.clone();
        std::thread::spawn(move || answer(request, &path));
    }
}

fn answer(request: tiny_http::Request, path: &std::path::Path) {
    let range = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Range"))
        .map(|h| h.value.to_string());
    let Ok(mut f) = File::open(path) else {
        let _ = request.respond(tiny_http::Response::empty(404));
        return;
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if len == 0 {
        let _ = request.respond(tiny_http::Response::empty(404));
        return;
    }
    let (start, end, partial) = match range.as_deref().and_then(|r| r.strip_prefix("bytes=")) {
        Some(r) => {
            let (a, b) = r.split_once('-').unwrap_or((r, ""));
            let s: u64 = a.parse().unwrap_or(0);
            let e: u64 = b.parse().unwrap_or(len - 1).min(len - 1);
            (s, e, true)
        }
        None => (0, len - 1, false),
    };
    if start > end || f.seek(SeekFrom::Start(start)).is_err() {
        let mut r = tiny_http::Response::empty(416);
        r.add_header(tiny_http::Header::from_bytes("Content-Range", format!("bytes */{len}")).unwrap());
        let _ = request.respond(r);
        return;
    }
    let size = end - start + 1;
    let mut headers = vec![
        tiny_http::Header::from_bytes("Content-Type", "video/mp4").unwrap(),
        tiny_http::Header::from_bytes("Accept-Ranges", "bytes").unwrap(),
        tiny_http::Header::from_bytes("Access-Control-Allow-Origin", "*").unwrap(),
    ];
    if partial {
        headers.push(tiny_http::Header::from_bytes("Content-Range", format!("bytes {start}-{end}/{len}")).unwrap());
    }
    let status = if partial { 206 } else { 200 };
    let response = tiny_http::Response::new(tiny_http::StatusCode(status), headers, f.take(size), Some(size as usize), None);
    // The receiver closes a connection when it seeks; that is not an error
    let _ = request.respond(response);
}

fn state_name(state: &PlayerState) -> &'static str {
    match state {
        PlayerState::Idle => "idle",
        PlayerState::Playing => "playing",
        PlayerState::Buffering => "buffering",
        PlayerState::Paused => "paused",
    }
}

struct Link<'a> {
    device: CastDevice<'a>,
    transport: String,
    session: String,
    media_session: i32,
}

/// Connects, launches the Default Media Receiver and loads `url`.
fn open(addr: &str, port: u16, url: String, duration: Option<f32>) -> Result<Link<'static>, String> {
    // More than one TLS provider is built in, so rustls cannot choose; an earlier install is not an error
    let _ = rustls::crypto::ring::default_provider().install_default();
    // A receiver's certificate is self-signed by the device, so it is not verified
    let device = CastDevice::connect_without_host_verification(addr.to_string(), port).map_err(text)?;
    device.connection.connect("receiver-0").map_err(text)?;
    device.heartbeat.ping().map_err(text)?;
    let app = device
        .receiver
        .launch_app(&CastDeviceApp::DefaultMediaReceiver)
        .map_err(text)?;
    device.connection.connect(app.transport_id.as_str()).map_err(text)?;
    let media = Media {
        content_id: url,
        stream_type: StreamType::Buffered,
        content_type: "video/mp4".into(),
        metadata: None,
        // With the length known the receiver can show and seek the bar without reading the whole file
        duration,
    };
    let status = device
        .media
        .load(app.transport_id.as_str(), app.session_id.as_str(), &media)
        .map_err(text)?;
    let media_session = status.entries.first().map(|e| e.media_session_id).unwrap_or(1);
    Ok(Link { device, transport: app.transport_id, session: app.session_id, media_session })
}

fn work(app: AppHandle, link: Link<'static>, commands: mpsc::Receiver<Command>) {
    let mut last_poll = Instant::now() - POLL;
    let mut last_ping = Instant::now();
    let mut started = false;
    // The receiver may hand out a new media session after a seek, so this follows what it reports
    let mut media_session = link.media_session;
    let say = |state: &'static str, time: f32| {
        let _ = app.emit("cast-status", Status { state, time });
    };
    let reply = |to: Sender<Result<(), String>>, result: Result<(), String>| {
        let _ = to.send(result);
    };
    loop {
        match commands.recv_timeout(Duration::from_millis(200)) {
            Ok(Command::Pause(to)) => reply(to, link.device.media.pause(link.transport.as_str(), media_session).map(|_| ()).map_err(text)),
            Ok(Command::Play(to)) => reply(to, link.device.media.play(link.transport.as_str(), media_session).map(|_| ()).map_err(text)),
            Ok(Command::Seek(time, to)) => {
                let result = link.device.media.seek(link.transport.as_str(), media_session, Some(time), None);
                if let Ok(entry) = &result {
                    media_session = entry.media_session_id;
                }
                reply(to, result.map(|_| ()).map_err(text));
                last_poll = Instant::now() - POLL;
            }
            Ok(Command::Stop) | Err(RecvTimeoutError::Disconnected) => {
                // Leave the TV on its home screen, not on a finished video
                let _ = link.device.receiver.stop_app(link.session.as_str());
                return;
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
        if last_ping.elapsed() >= PING {
            last_ping = Instant::now();
            if link.device.heartbeat.ping().is_err() {
                say("lost", 0.0);
                return;
            }
        }
        if last_poll.elapsed() >= POLL {
            last_poll = Instant::now();
            match link.device.media.get_status(link.transport.as_str(), Some(media_session)) {
                Ok(status) => {
                    if let Some(entry) = status.entries.first() {
                        media_session = entry.media_session_id;
                        let time = entry.current_time.unwrap_or(0.0);
                        // Idle with a reason after it had played is the end of the video (or the TV's own stop)
                        let idle = matches!(entry.player_state, PlayerState::Idle);
                        let state = if idle && started {
                            "ended"
                        } else if idle {
                            "loading"
                        } else {
                            started = true;
                            state_name(&entry.player_state)
                        };
                        say(state, time);
                        if state == "ended" {
                            let _ = link.device.receiver.stop_app(link.session.as_str());
                            return;
                        }
                    }
                }
                Err(_) => {
                    say("lost", 0.0);
                    return;
                }
            }
        }
    }
}

/// Serves the staged video, connects to the receiver and starts it. Returns when the receiver accepted the file.
#[tauri::command]
pub async fn cast_start(
    app: AppHandle,
    state: State<'_, CastState>,
    addr: String,
    port: u16,
    duration: Option<f32>,
) -> Result<(), String> {
    cast_end(&state);
    let path = file(&app)?;
    if fs::metadata(&path).map(|m| m.len()).unwrap_or(0) == 0 {
        return Err("There is no video to cast".into());
    }
    let mine = address_towards(&addr)?;
    let server = Arc::new(tiny_http::Server::http(("0.0.0.0", 0)).map_err(|e| e.to_string())?);
    let http_port = server.server_addr().to_ip().ok_or("No address")?.port();
    let token = random_token();
    let url = format!("http://{mine}:{http_port}/{token}.mp4");
    {
        let (server, path) = (server.clone(), path);
        std::thread::spawn(move || serve(server, path, token));
    }
    let (opened, ready) = mpsc::channel();
    let (commands, inbox) = mpsc::channel();
    let handle = app.clone();
    std::thread::spawn(move || match open(&addr, port, url, duration) {
        Ok(link) => {
            let _ = opened.send(Ok(()));
            work(handle, link, inbox);
        }
        Err(error) => {
            let _ = opened.send(Err(error));
        }
    });
    let started = tauri::async_runtime::spawn_blocking(move || ready.recv_timeout(Duration::from_secs(30)))
        .await
        .map_err(text)?;
    match started {
        Ok(Ok(())) => {
            *state.session.lock().map_err(text)? = Some(Session { commands, server });
            Ok(())
        }
        Ok(Err(error)) => {
            server.unblock();
            Err(error)
        }
        Err(_) => {
            server.unblock();
            Err("The TV did not answer".into())
        }
    }
}

fn cast_end(state: &State<'_, CastState>) {
    if let Some(session) = state.session.lock().ok().and_then(|mut s| s.take()) {
        let _ = session.commands.send(Command::Stop);
        session.server.unblock();
    }
}

#[tauri::command]
pub async fn cast_control(state: State<'_, CastState>, action: String, time: Option<f32>) -> Result<(), String> {
    let commands = state
        .session
        .lock()
        .map_err(text)?
        .as_ref()
        .map(|s| s.commands.clone())
        .ok_or("Not casting")?;
    let (to, from) = mpsc::channel();
    let command = match action.as_str() {
        "pause" => Command::Pause(to),
        "play" => Command::Play(to),
        "seek" => Command::Seek(time.unwrap_or(0.0).max(0.0), to),
        _ => return Err("Unknown action".into()),
    };
    commands.send(command).map_err(|_| "The TV was lost")?;
    tauri::async_runtime::spawn_blocking(move || from.recv_timeout(REPLY_WAIT))
        .await
        .map_err(text)?
        .map_err(|_| "The TV did not answer".to_string())?
}

/// Stops the receiver app, so the TV goes back to its home screen, and removes the staged video.
#[tauri::command]
pub fn cast_stop(app: AppHandle, state: State<'_, CastState>) -> Result<(), String> {
    cast_end(&state);
    if let Ok(dir) = dir(&app) {
        let _ = fs::remove_dir_all(dir);
    }
    Ok(())
}
