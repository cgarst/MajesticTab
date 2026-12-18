//! Cast to a TV: the page draws the score as video (cursor, countdown, the mixed audio) one segment at a time, and this
//! module serves them to a Google Cast receiver as an HLS stream. The device is only a controller afterwards.
//!
//! No Google Cast SDK (proprietary, needs Play Services): `rust_cast` speaks CASTV2 to the stock Default Media
//! Receiver. Receivers are found with the same mDNS layer Jam mode uses (`jam::discovery`).
//!
//! - `cast_start` serves a playlist and the segments on the LAN (random path), connects, launches the receiver and LOADs it.
//! - A segment the receiver asks for and the page has not sent yet is requested with the `cast-segment` event; the request
//!   waits for `cast_segment_put`. A seek on the TV is therefore just a request for another segment.
//! - One worker thread owns the (blocking) connection: it polls the status once a second, sends the keep-alive, and
//!   runs `cast_control` requests. A page that waits longer than `REPLY_WAIT` gets an error; the worker is dropped when
//!   its socket fails.

use crate::jam::{discovery, DiscoveredHost};
use base64::Engine as _;
use rust_cast::channels::media::{GenericMediaMetadata, Media, Metadata, PlayerState, StreamType};
use rust_cast::channels::receiver::CastDeviceApp;
use rust_cast::CastDevice;
use serde::Serialize;
use std::collections::HashMap;
use std::net::{ToSocketAddrs, UdpSocket};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

const SERVICE_TYPE: &str = "_googlecast._tcp.local.";
const REPLY_WAIT: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_secs(1);
const PING: Duration = Duration::from_secs(5);
/// How long a request for a segment waits for the page to draw it.
const SEGMENT_WAIT: Duration = Duration::from_secs(120);
/// Segments kept for a rewind; the farthest from the newest is dropped first.
const KEEP_SEGMENTS: usize = 24;

#[derive(Default)]
pub struct CastState {
    session: Mutex<Option<Session>>,
    store: Arc<Store>,
}

/// The init segment (`init`) and the media segments (`seg<N>`) the page has drawn, by name.
#[derive(Default)]
struct Store {
    files: Mutex<HashMap<String, Arc<Vec<u8>>>>,
    arrived: Condvar,
    closed: AtomicBool,
}

impl Store {
    fn open(&self) {
        if let Ok(mut files) = self.files.lock() {
            files.clear();
        }
        self.closed.store(false, Ordering::SeqCst);
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Ok(mut files) = self.files.lock() {
            files.clear();
        }
        self.arrived.notify_all();
    }

    fn put(&self, key: String, bytes: Vec<u8>) {
        let Ok(mut files) = self.files.lock() else { return };
        let index = |k: &str| k.strip_prefix("seg").and_then(|n| n.parse::<i64>().ok());
        files.insert(key.clone(), Arc::new(bytes));
        if let Some(newest) = index(&key) {
            while files.keys().filter(|k| index(k).is_some()).count() > KEEP_SEGMENTS {
                let Some(far) = files.keys().filter_map(|k| index(k).map(|i| (k.clone(), (i - newest).abs()))).max_by_key(|(_, d)| *d) else { break };
                files.remove(&far.0);
            }
        }
        self.arrived.notify_all();
    }

    /// The named file, asking the page for it (through `ask`) when it is not there yet.
    fn wait_for(&self, key: &str, ask: impl Fn()) -> Option<Arc<Vec<u8>>> {
        let started = Instant::now();
        let mut files = self.files.lock().ok()?;
        loop {
            if let Some(found) = files.get(key) {
                return Some(found.clone());
            }
            if self.closed.load(Ordering::SeqCst) || started.elapsed() >= SEGMENT_WAIT {
                return None;
            }
            ask();
            files = self.arrived.wait_timeout(files, Duration::from_secs(5)).ok()?.0;
        }
    }
}

struct Session {
    commands: Sender<Command>,
    server: Arc<tiny_http::Server>,
    stream: Arc<Stream>,
    /// `http://<this device>:<port>/<token>`, to which `/index.m3u8` is added
    base: String,
}

/// The stream being served. It is replaced (a new length, new pieces) when the sound changes mid-cast; the version rides in each
/// address so the receiver does not reuse what it fetched before.
struct Stream {
    plan: Mutex<Plan>,
    version: std::sync::atomic::AtomicU32,
    /// What the master playlist (`master.m3u8`) tells an AirPlay receiver about the one picture; unset for a Chromecast, which reads the media playlist.
    variant: Mutex<Option<Variant>>,
}

/// The one rendition of the stream, as AVPlayer wants it in a master playlist.
#[derive(Clone)]
struct Variant {
    bandwidth: u32,
    codecs: String,
    width: u32,
    height: u32,
}

impl Variant {
    fn master(&self, version: u32) -> String {
        format!(
            "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH={},AVERAGE-BANDWIDTH={},CODECS=\"{}\",RESOLUTION={}x{},FRAME-RATE=30.000\nindex.m3u8?v={}\n",
            self.bandwidth, self.bandwidth, self.codecs, self.width, self.height, version
        )
    }
}

enum Command {
    Pause(Sender<Result<(), String>>),
    Play(Sender<Result<(), String>>),
    Seek(f32, Sender<Result<(), String>>),
    /// Loads the stream again and goes to `resume` seconds in it.
    Reload(Media, f32, Sender<Result<(), String>>),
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
    /// `loading`, `playing`, `paused`, `buffering`, `idle` or `ended`; `lost` when the receiver cannot be reached, `failed` when it dropped the video.
    state: &'static str,
    time: f32,
}

fn text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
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
    if key != "init" && !key.strip_prefix("seg").map_or(false, |n| n.parse::<u32>().is_ok()) {
        return Err("Unknown segment".into());
    }
    state.store.put(key, bytes);
    Ok(())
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

/// What the receiver is told about the stream: its length, and how long each segment lasts.
#[derive(Clone, Copy)]
struct Plan {
    duration: f32,
    segment: f32,
}

impl Plan {
    fn count(&self) -> usize {
        (self.duration / self.segment).ceil().max(1.0) as usize
    }

    fn playlist(&self, version: u32) -> String {
        let mut out = format!(
            "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:{}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-MAP:URI=\"init.mp4?v={}\"\n",
            self.segment.ceil() as u32,
            version
        );
        for n in 0..self.count() {
            let length = (self.duration - n as f32 * self.segment).min(self.segment);
            out.push_str(&format!("#EXTINF:{length:.6},\nseg{n}.m4s?v={version}\n"));
        }
        out.push_str("#EXT-X-ENDLIST\n");
        out
    }
}

/// Serves `/<token>/index.m3u8`, `init.mp4` and `seg<N>.m4s` until the server is unblocked. Each request has its own thread: the
/// receiver asks for several at once, and one may wait for the page to draw it.
fn serve(server: Arc<tiny_http::Server>, app: AppHandle, store: Arc<Store>, stream: Arc<Stream>, token: String) {
    let prefix = format!("/{token}/");
    for request in server.incoming_requests() {
        let Some(name) = request.url().strip_prefix(prefix.as_str()).map(|n| n.split('?').next().unwrap_or("").to_string()) else {
            let _ = request.respond(tiny_http::Response::empty(404));
            continue;
        };
        let (app, store, stream) = (app.clone(), store.clone(), stream.clone());
        std::thread::spawn(move || answer(request, &app, &store, &stream, &name));
    }
}

fn header(name: &str, value: &str) -> tiny_http::Header {
    tiny_http::Header::from_bytes(name, value).unwrap()
}

fn answer(request: tiny_http::Request, app: &AppHandle, store: &Store, stream: &Stream, name: &str) {
    let plan = stream.plan.lock().map(|p| *p).unwrap_or(Plan { duration: 1.0, segment: 1.0 });
    if name == "master.m3u8" {
        let variant = stream.variant.lock().ok().and_then(|v| v.clone());
        let Some(variant) = variant else {
            let _ = request.respond(tiny_http::Response::empty(404));
            return;
        };
        let mut response = tiny_http::Response::from_string(variant.master(stream.version.load(Ordering::SeqCst)));
        response.add_header(header("Content-Type", "application/x-mpegURL"));
        response.add_header(header("Access-Control-Allow-Origin", "*"));
        let _ = request.respond(response);
        return;
    }
    if name == "index.m3u8" {
        let mut response = tiny_http::Response::from_string(plan.playlist(stream.version.load(Ordering::SeqCst)));
        response.add_header(header("Content-Type", "application/x-mpegURL"));
        response.add_header(header("Access-Control-Allow-Origin", "*"));
        let _ = request.respond(response);
        return;
    }
    let key = if name == "init.mp4" {
        "init".to_string()
    } else if let Some(n) = name.strip_prefix("seg").and_then(|n| n.strip_suffix(".m4s")).filter(|n| n.parse::<usize>().map_or(false, |i| i < plan.count())) {
        format!("seg{n}")
    } else {
        let _ = request.respond(tiny_http::Response::empty(404));
        return;
    };
    let ask = || {
        let _ = app.emit("cast-segment", &key);
    };
    match store.wait_for(&key, ask) {
        Some(bytes) => {
            let mut response = tiny_http::Response::from_data(bytes.as_ref().clone());
            response.add_header(header("Content-Type", "video/mp4"));
            response.add_header(header("Access-Control-Allow-Origin", "*"));
            // The receiver closes a connection when it seeks; that is not an error
            let _ = request.respond(response);
        }
        None => {
            let _ = request.respond(tiny_http::Response::empty(404));
        }
    }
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

/// What the TV and the phone's cast notification name the video: the song, and the artist under it.
fn stream_media(url: String, duration: f32, title: String, artist: String) -> Media {
    Media {
        content_id: url,
        stream_type: StreamType::Buffered,
        content_type: "application/x-mpegURL".into(),
        metadata: Some(Metadata::Generic(GenericMediaMetadata {
            title: Some(title).filter(|t| !t.is_empty()),
            subtitle: Some(artist).filter(|a| !a.is_empty()),
            ..Default::default()
        })),
        // With the length known the receiver can show and seek the bar before it has fetched the segments
        duration: Some(duration),
    }
}

/// Connects, launches the Default Media Receiver and loads `media`. `step` says where it is, so that a TV that never answers
/// is reported with the step it stopped at.
fn open(addr: &str, port: u16, media: Media, step: &Mutex<&'static str>) -> Result<Link<'static>, String> {
    let at = |name: &'static str| {
        if let Ok(mut s) = step.lock() {
            *s = name;
        }
    };
    let named = |name: &'static str| move |e: String| format!("{name}: {e}");
    // More than one TLS provider is built in, so rustls cannot choose; an earlier install is not an error
    let _ = rustls::crypto::ring::default_provider().install_default();
    // rust_cast's connect has no timeout, so a TV that cannot be reached is tried first with one
    at("reaching the TV");
    let target = (addr, port).to_socket_addrs().map_err(text).map_err(named("Reaching the TV"))?.next().ok_or("The TV has no address")?;
    std::net::TcpStream::connect_timeout(&target, Duration::from_secs(6)).map_err(text).map_err(named("Reaching the TV"))?;
    // A receiver's certificate is self-signed by the device, so it is not verified
    at("connecting to the TV");
    let device = CastDevice::connect_without_host_verification(addr.to_string(), port).map_err(text).map_err(named("Connecting to the TV"))?;
    device.connection.connect("receiver-0").map_err(text).map_err(named("Connecting to the TV"))?;
    at("greeting the TV");
    device.heartbeat.ping().map_err(text).map_err(named("Greeting the TV"))?;
    at("starting the TV's player");
    let app = device
        .receiver
        .launch_app(&CastDeviceApp::DefaultMediaReceiver)
        .map_err(text)
        .map_err(named("Starting the TV's player"))?;
    device.connection.connect(app.transport_id.as_str()).map_err(text).map_err(named("Starting the TV's player"))?;
    at("loading the video on the TV");
    let status = device
        .media
        .load(app.transport_id.as_str(), app.session_id.as_str(), &media)
        .map_err(text)
        .map_err(named("Loading the video"))?;
    let media_session = status.entries.first().map(|e| e.media_session_id).unwrap_or(1);
    Ok(Link { device, transport: app.transport_id, session: app.session_id, media_session })
}

fn work(app: AppHandle, link: Link<'static>, commands: mpsc::Receiver<Command>) {
    let mut last_poll = Instant::now() - POLL;
    let mut last_ping = Instant::now();
    let mut started = false;
    // Polls in a row that found no video on the TV: it gave the video up (it could not play it, or another app took over)
    let mut missing = 0;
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
            Ok(Command::Reload(media, resume, to)) => {
                let result = link.device.media.load(link.transport.as_str(), link.session.as_str(), &media).map_err(text).and_then(|status| {
                    if let Some(entry) = status.entries.first() {
                        media_session = entry.media_session_id;
                    }
                    if resume > 0.5 {
                        let seeked = link.device.media.seek(link.transport.as_str(), media_session, Some(resume), None).map_err(text)?;
                        media_session = seeked.media_session_id;
                    }
                    Ok(())
                });
                // The old video is replaced, and the receiver says it is idle for a moment: that is not the end of the song
                started = false;
                reply(to, result);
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
                    missing = if status.entries.is_empty() { missing + 1 } else { 0 };
                    if missing >= 5 {
                        say("failed", 0.0);
                        return;
                    }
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

/// Serves the stream, connects to the receiver and starts it. Returns when the receiver accepted it. `duration` is the
/// song's length and `segment` the length of each piece, both in seconds; `title` and `artist` name the song on the TV.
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
    cast_end(&state);
    if !(duration > 0.0 && segment > 0.0) {
        return Err("There is no video to cast".into());
    }
    let stream = Arc::new(Stream { plan: Mutex::new(Plan { duration, segment }), version: std::sync::atomic::AtomicU32::new(1), variant: Mutex::new(None) });
    let mine = address_towards(&addr)?;
    let server = Arc::new(tiny_http::Server::http(("0.0.0.0", 0)).map_err(|e| e.to_string())?);
    let http_port = server.server_addr().to_ip().ok_or("No address")?.port();
    let token = random_token();
    let base = format!("http://{mine}:{http_port}/{token}");
    let url = format!("{base}/index.m3u8?v=1");
    state.store.open();
    {
        let (server, store, handle, stream) = (server.clone(), state.store.clone(), app.clone(), stream.clone());
        std::thread::spawn(move || serve(server, handle, store, stream, token));
    }
    let (opened, ready) = mpsc::channel();
    let (commands, inbox) = mpsc::channel();
    let media = stream_media(url, duration, title, artist);
    let handle = app.clone();
    let step: Arc<Mutex<&'static str>> = Arc::new(Mutex::new("starting"));
    let seen = step.clone();
    std::thread::spawn(move || match open(&addr, port, media, &step) {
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
            *state.session.lock().map_err(text)? = Some(Session { commands, server, stream, base });
            Ok(())
        }
        Ok(Err(error)) => {
            server.unblock();
            state.store.close();
            Err(error)
        }
        Err(_) => {
            server.unblock();
            state.store.close();
            Err(format!("The TV did not answer while {}", seen.lock().map(|s| *s).unwrap_or("starting")))
        }
    }
}

fn cast_end(state: &State<'_, CastState>) {
    state.store.close();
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

/// The sound changed: the stream has a new length and new pieces. The old pieces are dropped, the receiver loads the stream again
/// and goes to `resume` seconds (the same place in the song).
#[tauri::command]
pub async fn cast_reload(
    state: State<'_, CastState>,
    duration: f32,
    segment: f32,
    resume: f32,
    title: String,
    artist: String,
) -> Result<(), String> {
    if !(duration > 0.0 && segment > 0.0) {
        return Err("There is no video to cast".into());
    }
    let (commands, url) = {
        let session = state.session.lock().map_err(text)?;
        let session = session.as_ref().ok_or("Not casting")?;
        let version = session.stream.version.fetch_add(1, Ordering::SeqCst) + 1;
        *session.stream.plan.lock().map_err(text)? = Plan { duration, segment };
        (session.commands.clone(), format!("{}/index.m3u8?v={version}", session.base))
    };
    state.store.open();
    let (to, from) = mpsc::channel();
    commands.send(Command::Reload(stream_media(url, duration, title, artist), resume.max(0.0), to)).map_err(|_| "The TV was lost")?;
    tauri::async_runtime::spawn_blocking(move || from.recv_timeout(Duration::from_secs(30)))
        .await
        .map_err(text)?
        .map_err(|_| "The TV did not answer".to_string())?
}

/// Stops the receiver app, so the TV goes back to its home screen, and drops the drawn segments.
#[tauri::command]
pub fn cast_stop(state: State<'_, CastState>) -> Result<(), String> {
    cast_end(&state);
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
    cast_end(&state);
    if !(duration > 0.0 && segment > 0.0) {
        return Err("There is no video to cast".into());
    }
    let stream = Arc::new(Stream {
        plan: Mutex::new(Plan { duration, segment }),
        version: std::sync::atomic::AtomicU32::new(1),
        variant: Mutex::new(Some(Variant { bandwidth, codecs, width, height })),
    });
    // The receiver is not known (Apple's picker keeps it to itself): the address is the one on the way out to the network
    let mine = address_towards("8.8.8.8").map_err(|_| "This device has no network address to serve the video from".to_string())?;
    let server = Arc::new(tiny_http::Server::http(("0.0.0.0", 0)).map_err(|e| e.to_string())?);
    let http_port = server.server_addr().to_ip().ok_or("No address")?.port();
    let token = random_token();
    let base = format!("http://{mine}:{http_port}/{token}");
    let url = format!("{base}/master.m3u8?v=1");
    state.store.open();
    {
        let (server, store, handle, stream) = (server.clone(), state.store.clone(), app, stream.clone());
        std::thread::spawn(move || serve(server, handle, store, stream, token));
    }
    // Nothing reads these commands: the player in the page is the controller
    let (commands, _unused) = mpsc::channel();
    *state.session.lock().map_err(text)? = Some(Session { commands, server, stream, base });
    Ok(url)
}

/// The sound or picture changed: the stream has a new length and new pieces. Returns the master playlist's new address.
#[tauri::command]
pub fn airplay_reload(state: State<'_, CastState>, duration: f32, segment: f32) -> Result<String, String> {
    if !(duration > 0.0 && segment > 0.0) {
        return Err("There is no video to cast".into());
    }
    let url = {
        let session = state.session.lock().map_err(text)?;
        let session = session.as_ref().ok_or("Not casting")?;
        let version = session.stream.version.fetch_add(1, Ordering::SeqCst) + 1;
        *session.stream.plan.lock().map_err(text)? = Plan { duration, segment };
        format!("{}/master.m3u8?v={version}", session.base)
    };
    state.store.open();
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn master_playlist_names_the_one_picture_and_the_media_playlist_version() {
        let v = Variant { bandwidth: 4_160_000, codecs: "avc1.640028,mp4a.40.2".into(), width: 1920, height: 1080 };
        let m = v.master(3);
        assert!(m.starts_with("#EXTM3U\n"));
        assert!(m.contains("BANDWIDTH=4160000,"));
        assert!(m.contains("CODECS=\"avc1.640028,mp4a.40.2\""));
        assert!(m.contains("RESOLUTION=1920x1080"));
        assert!(m.trim_end().ends_with("index.m3u8?v=3"));
    }

    #[test]
    fn media_playlist_counts_segments() {
        let p = Plan { duration: 20.0, segment: 6.4 };
        assert_eq!(p.count(), 4);
        assert!(p.playlist(2).contains("seg3.m4s?v=2"));
    }
}
