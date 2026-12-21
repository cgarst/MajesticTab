//! Web access (desktop only, off until switched on in Settings): serves the app to browsers on the local network and gives them the
//! library folder. HTTPS is always served (web_tls.rs, with our own certificate); plain HTTP too unless it is switched off. The
//! page is the same frontend; `src/webRemote.js`, injected into index.html, sends its file calls here.
//!
//!   - A browser pairs once with the code Settings shows, and gets a random token in an HttpOnly cookie. Without it only the pairing
//!     page is served. With "Require a pairing code" off, every browser is let in and none is recorded.
//!   - Every path a browser names is under "/library", which maps to the library folder. Nothing outside it can be named or reached
//!     (`resolve`), and no Tauri command is forwarded.
//!   - A browser can ask the app to cast (src/cast/castHost.js) and read what the TV is doing. The app draws and casts.
//!   - The ways out to the network are a search provider's API (provider_api.rs), only for providers saved in the library, and,
//!     with "Allow changes" on, the Classical tab archive from its one fixed address.
//!   - `seed` hands a paired browser what the app keeps outside the folder (webSeed.js): settings, recents, the library index.
//!   - Browsers can only read unless "Allow changes" is on; `call` refuses every write itself.
//!   - Each paired browser is listed in Settings and can be removed on its own. Its token never reaches a page.
//!   - `Host` must be an IP address, localhost or a .local name (DNS rebinding), an `Origin` must match it, and API calls carry a
//!     header a plain cross-site form cannot set.
//!   - A browser paired over HTTPS gets a `Secure` cookie under another name that only HTTPS accepts, so its token never crosses
//!     the network readably. Plain HTTP can be read, and copied from, by anyone who sees the traffic.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use library_read::path_source::PathSource;
use library_read::reconcile::State;
use library_read::run::{run, Event, Finish};
use base64::Engine;
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_fs::FsExt;
use tiny_http::{Header, Method, Request, Response, Server};

use crate::provider_api::{self, ApiError, Provider, Step};
use crate::web_tls::{self, Front};

const DEFAULT_PORT: u16 = 47814;
const WORKERS: usize = 8;
/// The most one request reads or writes; the page moves larger files in pieces.
const MAX_PIECE: u64 = 16 * 1024 * 1024;
const VIRTUAL_ROOT: &str = "/library";
const COOKIE: &str = "mt_web";
const SECURE_COOKIE: &str = "mt_web_s";
const MAX_DEVICES: usize = 32;
/// Wrong codes before the code is replaced and pairing pauses.
const MAX_TRIES: u32 = 5;
const PAUSE: Duration = Duration::from_secs(60);

type Asset = (Vec<u8>, String);

/// What a browser needs for a home screen icon. It asks without the pairing cookie, so these are served to anyone; they are the
/// app's own public files.
const INSTALL_FILES: [&str; 8] = [
    "/site.webmanifest",
    "/icons/android-chrome-192x192.png",
    "/icons/android-chrome-512x512.png",
    "/icons/android-chrome-maskable-512x512.png",
    "/icons/apple-touch-icon.png",
    "/icons/favicon-16x16.png",
    "/icons/favicon-32x32.png",
    "/icons/favicon.ico",
];

const CHANGES_OFF: &str = "Changes are off. Turn on Allow changes on the computer.";
/// How stale a browser's last use may be on disk; newer uses are kept in memory.
const SEEN_SAVE_EVERY: u64 = 10 * 60 * 1000;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    token: String,
    name: String,
    #[serde(default)]
    paired_at: u64,
    last_seen: u64,
    /// Paired over HTTPS: its token is accepted there only.
    #[serde(default)]
    secure: bool,
}

/// A paired browser as Settings lists it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    id: String,
    name: String,
    paired_at: u64,
    last_seen: u64,
    secure: bool,
}

struct Pairing {
    code: String,
    tries: u32,
    paused_until: Option<Instant>,
    devices: Vec<Device>,
}

struct Context {
    root: PathBuf,
    devices_file: PathBuf,
    allow_changes: AtomicBool,
    allow_http: AtomicBool,
    require_code: AtomicBool,
    pairing: Mutex<Pairing>,
    assets: Box<dyn Fn(&str) -> Option<Asset> + Send + Sync>,
    changed: Box<dyn Fn() + Send + Sync>,
    /// A browser asked to split songs, or to stop: the app does it, the audio being here already.
    split: Box<dyn Fn(Value) + Send + Sync>,
    /// A browser asked something of casting: the app does it.
    cast: Box<dyn Fn(Value) + Send + Sync>,
    /// A browser asked for what the app keeps itself (webSeed.js): the app answers with `web_host_seed_put`.
    seed: Box<dyn Fn(u64, String) + Send + Sync>,
}

struct Running {
    front: Front,
    /// The loopback listeners behind it: plain, then encrypted.
    servers: [Arc<Server>; 2],
    context: Arc<Context>,
    stop: Arc<AtomicBool>,
}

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

/// The one address the archive is fetched from for a browser (src/classtab/download.js names the same).
const CLASSTAB_ZIP_URL: &str = "https://www.classtab.org/zip/classtab.zip";
const CLASSTAB_MAX: usize = 200 * 1024 * 1024;

fn ask_app(context: &Context, part: &str) -> Result<String, String> {
    let id = SEED_NEXT.fetch_add(1, Ordering::SeqCst);
    let (send, receive) = mpsc::channel();
    SEEDS.lock().map_err(|e| e.to_string())?.insert(id, send);
    (context.seed)(id, part.to_string());
    let answer = receive.recv_timeout(SEED_WAIT).map_err(|_| "The app did not answer".to_string());
    if let Ok(mut waiting) = SEEDS.lock() {
        waiting.remove(&id);
    }
    answer
}

fn classtab_zip() -> Result<Vec<u8>, String> {
    let client = provider_api::client()?;
    tauri::async_runtime::block_on(async {
        let unreachable = |_| "The computer could not reach classtab.org".to_string();
        let mut response = client.get(CLASSTAB_ZIP_URL).send().await.and_then(|r| r.error_for_status()).map_err(unreachable)?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(unreachable)? {
            if bytes.len() + chunk.len() > CLASSTAB_MAX {
                return Err("The download is too large".to_string());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebHostInfo {
    port: u16,
    addresses: Vec<String>,
    code: String,
    allow_changes: bool,
    allow_http: bool,
    require_code: bool,
    devices: Vec<DeviceInfo>,
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    getrandom::fill(&mut out).expect("the system has no random source");
    out
}

fn new_code() -> String {
    format!("{:06}", u32::from_le_bytes(random_bytes::<4>()) % 1_000_000)
}

fn new_token() -> String {
    random_bytes::<32>().iter().map(|b| format!("{b:02x}")).collect()
}

fn now_ms() -> u64 {
    millis(Ok(SystemTime::now()))
}

fn load_devices(file: &Path) -> Vec<Device> {
    fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save_devices(file: &Path, devices: &[Device]) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(file)?.write_all(&serde_json::to_vec(devices)?)
}

/// The name typed on the pairing page, on one line and short; empty: what the browser says of itself. It is a stranger's
/// text: Settings shows it as text, never as markup.
fn chosen_name(typed: &str, agent: &str) -> String {
    let name: String = typed.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(40).collect();
    if name.is_empty() { device_name(agent) } else { name }
}

/// "Safari on iPhone", from what the browser says of itself.
fn device_name(agent: &str) -> String {
    let find = |names: &[(&str, &'static str)]| names.iter().find(|(mark, _)| agent.contains(mark)).map(|(_, name)| *name);
    let browser = find(&[("Edg", "Edge"), ("Firefox", "Firefox"), ("FxiOS", "Firefox"), ("CriOS", "Chrome"), ("Chrome", "Chrome"), ("Safari", "Safari")]);
    let system = find(&[("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"), ("Macintosh", "Mac"), ("Windows", "Windows"), ("Linux", "Linux")]);
    match (browser, system) {
        (Some(b), Some(s)) => format!("{b} on {s}"),
        (b, s) => b.or(s).unwrap_or("Browser").to_string(),
    }
}

/// What a browser may do; both can change while serving.
struct Allow {
    changes: bool,
    http: bool,
    code: bool,
}

fn start(root: PathBuf, devices_file: PathBuf, port: u16, allow: Allow, assets: Box<dyn Fn(&str) -> Option<Asset> + Send + Sync>, changed: Box<dyn Fn() + Send + Sync>, split: Box<dyn Fn(Value) + Send + Sync>, cast: Box<dyn Fn(Value) + Send + Sync>, seed: Box<dyn Fn(u64, String) + Send + Sync>) -> Result<Running, String> {
    let root = root.canonicalize().map_err(|e| format!("The library folder is not available: {e}"))?;
    let loopback = || -> Result<(Arc<Server>, std::net::SocketAddr), String> {
        let server = Server::http(("127.0.0.1", 0)).map_err(|e| format!("Could not open a port: {e}"))?;
        let address = server.server_addr().to_ip().ok_or("no port")?;
        Ok((Arc::new(server), address))
    };
    let ((plain, plain_at), (secure, secure_at)) = (loopback()?, loopback()?);
    let mut names = vec!["localhost".to_string(), "127.0.0.1".to_string()];
    names.extend(crate::jam::local_addresses());
    let front = web_tls::open(port, &devices_file.with_file_name("web-cert.json"), &names, plain_at, secure_at)?;
    let devices = load_devices(&devices_file);
    let context = Arc::new(Context {
        root,
        devices_file,
        allow_changes: AtomicBool::new(allow.changes),
        allow_http: AtomicBool::new(allow.http),
        require_code: AtomicBool::new(allow.code),
        pairing: Mutex::new(Pairing { code: new_code(), tries: 0, paused_until: None, devices }),
        assets,
        changed,
        split,
        cast,
        seed,
    });
    let stop = Arc::new(AtomicBool::new(false));
    for (server, encrypted) in [(&plain, false), (&secure, true)] {
        for _ in 0..WORKERS {
            let (server, context, stop) = (server.clone(), context.clone(), stop.clone());
            std::thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    match server.recv() {
                        Ok(request) if !stop.load(Ordering::SeqCst) => handle(&context, request, encrypted),
                        Ok(_) => break,
                        Err(_) => continue,
                    }
                }
            });
        }
    }
    Ok(Running { front, servers: [plain, secure], context, stop })
}

fn shut_down(running: Running) {
    running.stop.store(true, Ordering::SeqCst);
    drop(running.front);
    // One wake-up per worker blocked in recv()
    for server in &running.servers {
        for _ in 0..WORKERS {
            server.unblock();
        }
    }
}

fn info(running: &Running) -> WebHostInfo {
    let context = &running.context;
    let pairing = context.pairing.lock().unwrap_or_else(|e| e.into_inner());
    let mut addresses = crate::jam::local_addresses();
    addresses.sort_by_key(|a| !a.starts_with("192.168."));   // the QR code takes the first
    let mut devices: Vec<DeviceInfo> = pairing.devices.iter().map(|d| DeviceInfo { id: d.id.clone(), name: d.name.clone(), paired_at: d.paired_at, last_seen: d.last_seen, secure: d.secure }).collect();
    devices.sort_by_key(|d| std::cmp::Reverse(d.last_seen));
    WebHostInfo { port: running.front.port, addresses, code: pairing.code.clone(), allow_changes: context.allow_changes.load(Ordering::SeqCst), allow_http: context.allow_http.load(Ordering::SeqCst), require_code: context.require_code.load(Ordering::SeqCst), devices }
}

// --- requests ---

fn header<'a>(request: &'a Request, name: &'static str) -> Option<&'a str> {
    request.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str())
}

fn host_allowed(host: &str) -> bool {
    let name = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host.rsplit_once(':').map_or(host, |(n, _)| n)
    };
    name.parse::<std::net::IpAddr>().is_ok() || name.eq_ignore_ascii_case("localhost") || name.to_ascii_lowercase().ends_with(".local")
}

fn paired(context: &Context, request: &Request, secure: bool) -> bool {
    let cookie = if secure { SECURE_COOKIE } else { COOKIE };
    let Some(cookies) = header(request, "Cookie") else { return false };
    let Some(token) = cookies.split(';').filter_map(|c| c.trim().split_once('=')).find(|(k, _)| *k == cookie).map(|(_, v)| v) else {
        return false;
    };
    let Ok(mut pairing) = context.pairing.lock() else { return false };
    let Some(index) = pairing.devices.iter().position(|d| d.secure == secure && d.token == token) else { return false };
    let now = now_ms();
    if now.saturating_sub(pairing.devices[index].last_seen) > SEEN_SAVE_EVERY {
        pairing.devices[index].last_seen = now;
        let _ = save_devices(&context.devices_file, &pairing.devices);
    }
    true
}

fn head(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("a valid header")
}

fn send(request: Request, status: u16, mime: &str, body: Vec<u8>, extra: Vec<Header>) {
    let mut response = Response::from_data(body)
        .with_status_code(status)
        .with_header(head("Content-Type", mime))
        .with_header(head("Cache-Control", "no-store"))
        .with_header(head("X-Content-Type-Options", "nosniff"))
        .with_header(head("X-Frame-Options", "DENY"));
    for h in extra {
        response.add_header(h);
    }
    let _ = request.respond(response);
}

fn send_json(request: Request, status: u16, value: Value) {
    send(request, status, "application/json", value.to_string().into_bytes(), Vec::new());
}

fn query(url: &str) -> (String, HashMap<String, String>) {
    let decode = |s: &str| percent_decode_str(s).decode_utf8_lossy().into_owned();
    let (path, rest) = url.split_once('?').unwrap_or((url, ""));
    let params = rest.split('&').filter_map(|p| p.split_once('=')).map(|(k, v)| (decode(k), decode(v))).collect();
    (decode(path), params)
}

fn read_body(request: &mut Request) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    request.as_reader().take(MAX_PIECE + 1).read_to_end(&mut body).map_err(|e| e.to_string())?;
    if body.len() as u64 > MAX_PIECE {
        return Err("The request is too large".into());
    }
    Ok(body)
}

const PAIR_PAGE: &str = r##"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>MajesticTab</title>
<meta name="theme-color" content="#06050a"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">
<link rel="manifest" href="/site.webmanifest"><link rel="icon" href="/icons/favicon.ico"><link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center}form{width:min(20rem,calc(100vw - 3rem))}h1{font-size:1.25rem}input,button{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;margin-top:.75rem}#c{font-size:1.5rem;letter-spacing:.3em;text-align:center}label{display:block;margin-top:.75rem}label+input{margin-top:.25rem}</style></head>
<body><form><h1>Pair this browser</h1><label for="c">Enter the code shown in MajesticTab on your computer, under Settings.</label>
<input id="c" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required><label for="n">Name this browser</label><input id="n" maxlength="40" value="{name}"><button>Pair</button><p id="m" role="alert"></p></form>
<script>const c = document.getElementById('c'); c.value = new URLSearchParams(location.hash.slice(1)).get('code') || '';
history.replaceState(null, '', location.pathname);
document.querySelector('form').addEventListener('submit', async (e) => { e.preventDefault(); const m = document.getElementById('m'); m.textContent = '';
try { const r = await fetch('/__web/pair', { method: 'POST', headers: { 'x-mt': '1' }, body: JSON.stringify({ code: c.value.trim(), name: document.getElementById('n').value }) });
if (r.ok) location.replace('/'); else m.textContent = (await r.json()).error; } catch { m.textContent = 'The computer did not answer.'; } });</script></body></html>"##;

fn pair(context: &Context, mut request: Request, secure: bool) {
    #[derive(serde::Deserialize)]
    struct PairRequest {
        code: String,
        #[serde(default)]
        name: String,
    }
    let body = match read_body(&mut request).and_then(|b| serde_json::from_slice::<PairRequest>(&b).map_err(|e| e.to_string())) {
        Ok(b) => b,
        Err(e) => return send_json(request, 400, json!({ "error": e })),
    };
    let code = body.code;
    let name = chosen_name(&body.name, header(&request, "User-Agent").unwrap_or(""));
    let outcome = {
        let mut pairing = context.pairing.lock().unwrap_or_else(|e| e.into_inner());
        if pairing.paused_until.is_some_and(|t| Instant::now() < t) {
            Err((429, "Too many wrong codes. Wait a minute, then use the new code."))
        } else if code != pairing.code {
            pairing.tries += 1;
            if pairing.tries >= MAX_TRIES {
                pairing.tries = 0;
                pairing.code = new_code();
                pairing.paused_until = Some(Instant::now() + PAUSE);
            }
            Err((403, "That code is not right."))
        } else {
            let token = new_token();
            pairing.devices.push(Device { id: new_token()[..16].to_string(), token: token.clone(), name, paired_at: now_ms(), last_seen: now_ms(), secure });
            let extra = pairing.devices.len().saturating_sub(MAX_DEVICES);
            pairing.devices.drain(..extra);
            pairing.code = new_code();
            pairing.tries = 0;
            pairing.paused_until = None;
            match save_devices(&context.devices_file, &pairing.devices) {
                Ok(()) => Ok(token),
                Err(_) => Err((500, "The computer could not save the pairing.")),
            }
        }
    };
    match outcome {
        Ok(token) => {
            (context.changed)();   // Settings shows the new code
            let (name, only) = if secure { (SECURE_COOKIE, "; Secure") } else { (COOKIE, "") };
            let cookie = format!("{name}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000{only}");
            send(request, 200, "application/json", b"{}".to_vec(), vec![head("Set-Cookie", &cookie)]);
        }
        Err((status, error)) => send_json(request, status, json!({ "error": error })),
    }
}

const TOUCH_ICON: &str = "/icons/apple-touch-icon.png";

/// The page with its home screen icon written into it. iOS appears not to fetch that file from a site whose certificate is our
/// own, even once the person has accepted it.
fn with_touch_icon(context: &Context, page: String) -> String {
    let Some((png, _)) = (context.assets)(TOUCH_ICON) else { return page };
    let data = format!("href=\"data:image/png;base64,{}\"", base64::engine::general_purpose::STANDARD.encode(png));
    page.replace("href=\"icons/apple-touch-icon.png\"", &data).replace(&format!("href=\"{TOUCH_ICON}\""), &data)
}

fn asset(context: &Context, request: Request, path: &str) {
    let path = if path == "/" { "/index.html" } else { path };
    if path.split('/').any(|p| p == "..") || path.contains('\\') {
        return send(request, 404, "text/plain", b"Not found".to_vec(), Vec::new());
    }
    let Some((mut bytes, mime)) = (context.assets)(path) else {
        return send(request, 404, "text/plain", b"Not found".to_vec(), Vec::new());
    };
    if path == "/index.html" {
        // A classic script at the top of <head>: it is in place before any module runs
        let page = String::from_utf8_lossy(&bytes).replacen("<head>", "<head><script src=\"webRemote.js\"></script>", 1);
        bytes = with_touch_icon(context, page).into_bytes();
    }
    send(request, 200, &mime, bytes, Vec::new());
}

fn handle(context: &Context, request: Request, secure: bool) {
    let host = header(&request, "Host").unwrap_or("").to_string();
    let scheme = if secure { "https" } else { "http" };
    if !host_allowed(&host) || header(&request, "Origin").is_some_and(|o| o != format!("{scheme}://{host}")) {
        return send_json(request, 403, json!({ "error": "Not allowed" }));
    }
    let (path, params) = query(request.url());
    if !secure && !context.allow_http.load(Ordering::SeqCst) {
        // Nothing is served: a page goes to the same address over HTTPS
        return if *request.method() == Method::Get && !path.starts_with("/__web/") {
            let to = format!("https://{host}{}", request.url());
            send(request, 302, "text/plain", Vec::new(), vec![head("Location", &to)])
        } else {
            send_json(request, 403, json!({ "error": "Unencrypted connections are off. Use the https address." }))
        };
    }
    let api = path.strip_prefix("/__web/").map(str::to_string);
    if api.is_some() && header(&request, "x-mt").is_none() {
        return send_json(request, 403, json!({ "error": "Not allowed" }));
    }
    let method = request.method().clone();
    if api.as_deref() == Some("pair") && method == Method::Post {
        return pair(context, request, secure);
    }
    if method == Method::Get && INSTALL_FILES.contains(&path.as_str()) {
        return asset(context, request, &path);
    }
    if context.require_code.load(Ordering::SeqCst) && !paired(context, &request, secure) {
        return if api.is_none() && method == Method::Get && (path == "/" || path == "/index.html") {
            let page = PAIR_PAGE.replace("{name}", &device_name(header(&request, "User-Agent").unwrap_or("")));
            send(request, 200, "text/html; charset=utf-8", with_touch_icon(context, page).into_bytes(), Vec::new())
        } else {
            send_json(request, 401, json!({ "error": "This browser is not paired" }))
        };
    }
    match api {
        Some(name) => call(context, request, &name, &params),
        None if method == Method::Get => asset(context, request, &path),
        None => send_json(request, 405, json!({ "error": "Method not allowed" })),
    }
}

// --- the library folder ---

/// The real path of a "/library/..." path. Refused: anything else, "." and ".." segments, and a path that a link inside the
/// folder leads out of it.
fn resolve(root: &Path, virtual_path: &str) -> Result<PathBuf, String> {
    let refused = || "That path is outside the library".to_string();
    let rest = virtual_path.strip_prefix(VIRTUAL_ROOT).ok_or_else(refused)?;
    let mut out = root.to_path_buf();
    if !rest.is_empty() {
        for part in rest.strip_prefix('/').ok_or_else(refused)?.split('/') {
            if part.is_empty() || part == "." || part == ".." || part.contains(['\\', ':', '\0']) {
                return Err(refused());
            }
            out.push(part);
        }
    }
    let mut existing = out.as_path();
    while existing.symlink_metadata().is_err() {
        existing = existing.parent().ok_or_else(refused)?;
    }
    if !existing.canonicalize().map_err(|_| refused())?.starts_with(root) {
        return Err(refused());
    }
    Ok(out)
}

fn millis(t: std::io::Result<std::time::SystemTime>) -> u64 {
    t.ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64)
}

/// The fields of the fs plugin's `stat` that src/storage/folderStore.js reads.
fn stat_value(meta: &fs::Metadata) -> Value {
    #[cfg(unix)]
    let ino = {
        use std::os::unix::fs::MetadataExt;
        Some(meta.ino())
    };
    #[cfg(not(unix))]
    let ino: Option<u64> = None;
    json!({ "isFile": meta.is_file(), "isDirectory": meta.is_dir(), "size": meta.len(), "mtime": millis(meta.modified()), "ino": ino })
}

fn io(e: std::io::Error) -> String {
    e.to_string()
}

#[derive(serde::Deserialize)]
struct ReadRequest {
    state: Option<State>,
    #[serde(default)]
    known: BTreeMap<String, String>,
}

/// The library read the app runs natively (library_read.rs), for a browser: the same messages, all in one answer.
fn read_library(root: &Path, body: &[u8]) -> Result<Value, String> {
    let request: ReadRequest = serde_json::from_slice(body).map_err(|e| e.to_string())?;
    let mut events = Vec::new();
    let source = PathSource::new(root, false);
    let finish = run(
        &source,
        request.state,
        &request.known,
        &mut |event| match event {
            Event::Reconciled(result) => events.push(json!({ "type": "reconciled", "result": result })),
            Event::Song { path, inputs } => events.push(match inputs {
                Ok(inputs) => json!({ "type": "song", "path": path, "inputs": inputs }),
                Err(why) => json!({ "type": "song", "path": path, "needsJs": why }),
            }),
            _ => {}
        },
        &mut || false,
    )?;
    let finish = match finish {
        Finish::Done { hashes } => json!({ "status": "done", "hashes": hashes }),
        Finish::NeedsJs(why) => json!({ "status": "needsJs", "why": why }),
        Finish::Cancelled => json!({ "status": "cancelled" }),
    };
    Ok(json!({ "events": events, "finish": finish }))
}

fn call(context: &Context, mut request: Request, name: &str, params: &HashMap<String, String>) {
    let at = |key: &str| resolve(&context.root, params.get(key).map(String::as_str).unwrap_or(""));
    let number = |key: &str| params.get(key).and_then(|v| v.parse::<u64>().ok());
    let writing = matches!(name, "write" | "mkdir" | "rename" | "remove" | "copy" | "split_run" | "classtab_zip");
    if (*request.method() == Method::Post) != (writing || matches!(name, "library_read" | "provider" | "cast_run")) {
        return send_json(request, 405, json!({ "error": "Method not allowed" }));
    }

    if name == "read" {
        let read = || -> Result<Vec<u8>, String> {
            let mut file = fs::File::open(at("path")?).map_err(io)?;
            file.seek(SeekFrom::Start(number("start").unwrap_or(0))).map_err(io)?;
            let mut bytes = Vec::new();
            file.take(number("len").unwrap_or(MAX_PIECE).min(MAX_PIECE)).read_to_end(&mut bytes).map_err(io)?;
            Ok(bytes)
        };
        return match read() {
            Ok(bytes) => send(request, 200, "application/octet-stream", bytes, Vec::new()),
            Err(e) => send_json(request, 400, json!({ "error": e })),
        };
    }

    if name == "allows" {
        return send_json(request, 200, json!({ "changes": context.allow_changes.load(Ordering::SeqCst) }));
    }

    if name == "split" {
        return send_json(request, 200, SPLIT_STATE.lock().map(|s| s.clone()).unwrap_or(Value::Null));
    }

    if name == "cast" {
        return send_json(request, 200, CAST_STATE.lock().map(|s| s.clone()).unwrap_or(Value::Null));
    }

    // Casting writes nothing to the library, so it needs no Allow changes
    if name == "cast_run" {
        return match read_body(&mut request).and_then(|body| serde_json::from_slice(&body).map_err(|e| e.to_string())) {
            Ok(ask) => {
                (context.cast)(ask);
                send_json(request, 200, Value::Null)
            }
            Err(e) => send_json(request, 400, json!({ "error": e })),
        };
    }

    if name == "seed" {
        let part = params.get("part").map(String::as_str).unwrap_or("");
        if !matches!(part, "settings" | "library" | "recents") {
            return send_json(request, 400, json!({ "error": "Unknown part" }));
        }
        return match ask_app(context, part) {
            Ok(answer) => send(request, 200, "application/json", answer.into_bytes(), Vec::new()),
            Err(e) => send_json(request, 503, json!({ "error": e })),
        };
    }

    if name == "provider" {
        return match read_body(&mut request).map_err(ApiError::Other).and_then(|body| ask_provider(&context.root, &body)) {
            Ok(step) => match step {
                // A file is the body; what it is goes in a header (ASCII: percent-encoded JSON)
                Step::File { .. } => {
                    let about = utf8_percent_encode(&provider_api::describe(&step).to_string(), NON_ALPHANUMERIC).to_string();
                    let Step::File { bytes, .. } = step else { unreachable!() };
                    send(request, 200, "application/octet-stream", bytes, vec![head("x-mt-step", &about)])
                }
                other => send_json(request, 200, provider_api::describe(&other)),
            },
            Err(e) => send_json(request, 400, json!({ "error": e.message(), "fatal": matches!(e, ApiError::Fatal(_)) })),
        };
    }

    if writing && !context.allow_changes.load(Ordering::SeqCst) {
        // Opening a library makes sure its folder is there: that one is already true
        let there = name == "mkdir" && at("path").is_ok_and(|p| p.is_dir());
        return if there { send_json(request, 200, Value::Null) } else { send_json(request, 403, json!({ "error": CHANGES_OFF })) };
    }

    if name == "classtab_zip" {
        return match classtab_zip() {
            Ok(bytes) => send(request, 200, "application/octet-stream", bytes, Vec::new()),
            Err(e) => send_json(request, 502, json!({ "error": e })),
        };
    }

    if name == "split_run" {
        return match read_body(&mut request).and_then(|body| serde_json::from_slice(&body).map_err(|e| e.to_string())) {
            Ok(ask) => {
                (context.split)(ask);
                send_json(request, 200, Value::Null)
            }
            Err(e) => send_json(request, 400, json!({ "error": e })),
        };
    }

    let outcome = (|| -> Result<Value, String> {
        Ok(match name {
            "list" => {
                let prefix = params.get("prefix").map(|p| p.trim_end_matches('/')).unwrap_or("");
                let dir = if prefix.is_empty() { at("path")? } else { resolve(&context.root, &format!("{VIRTUAL_ROOT}/{prefix}"))? };
                serde_json::to_value(crate::library_folder::list_files(&dir, prefix)?).map_err(|e| e.to_string())?
            }
            "library_read" => read_library(&context.root, &read_body(&mut request)?)?,
            "stat" => stat_value(&fs::metadata(at("path")?).map_err(io)?),
            "exists" => json!(at("path")?.exists()),
            "readdir" => {
                let mut out = Vec::new();
                for entry in fs::read_dir(at("path")?).map_err(io)? {
                    let entry = entry.map_err(io)?;
                    let kind = entry.file_type().map_err(io)?;
                    out.push(json!({ "name": entry.file_name().to_string_lossy(), "isFile": kind.is_file(), "isDirectory": kind.is_dir() }));
                }
                Value::Array(out)
            }
            "mkdir" => {
                fs::create_dir_all(at("path")?).map_err(io)?;
                Value::Null
            }
            "write" => {
                // offset 0 starts the file over; later pieces must follow on from what is there
                let path = at("path")?;
                let offset = number("offset").unwrap_or(0);
                let body = read_body(&mut request)?;
                let mut file = fs::OpenOptions::new().write(true).create(true).truncate(offset == 0).open(path).map_err(io)?;
                if offset > file.metadata().map_err(io)?.len() {
                    return Err("A piece of the file is missing".into());
                }
                file.seek(SeekFrom::Start(offset)).map_err(io)?;
                file.write_all(&body).map_err(io)?;
                Value::Null
            }
            "rename" => {
                let (from, to) = (at("from")?, at("to")?);
                if from == context.root || to == context.root {
                    return Err("The library folder itself stays".into());
                }
                fs::rename(from, to).map_err(io)?;
                Value::Null
            }
            "copy" => {
                fs::copy(at("from")?, at("to")?).map_err(io)?;
                Value::Null
            }
            "remove" => {
                let path = at("path")?;
                if path == context.root {
                    return Err("The library folder itself stays".into());
                }
                // Like the fs plugin without `recursive`: a file, or an empty folder
                if fs::symlink_metadata(&path).map_err(io)?.is_dir() { fs::remove_dir(path).map_err(io)?; } else { fs::remove_file(path).map_err(io)?; }
                Value::Null
            }
            _ => return Err("Unknown call".into()),
        })
    })();
    match outcome {
        Ok(value) => {
            if writing {
                (context.changed)();
            }
            send_json(request, 200, value)
        }
        Err(e) => send_json(request, 400, json!({ "error": e })),
    }
}

// --- search providers ---

/// One step of a provider's API for a browser. The browser names a provider by id: only the ones saved in this library
/// are ever contacted, so it cannot have the computer fetch any address it likes.
fn ask_provider(root: &Path, body: &[u8]) -> Result<Step, ApiError> {
    let refused = |m: &str| ApiError::Other(m.to_string());
    let ask: Value = serde_json::from_slice(body).map_err(|_| refused("Not a request"))?;
    let path = resolve(root, &format!("{VIRTUAL_ROOT}/_library/settings/search-providers.json")).map_err(ApiError::Other)?;
    let saved: Value = fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).ok_or_else(|| refused("The library has no search providers"))?;
    let provider = saved["sources"]
        .as_array()
        .and_then(|all| all.iter().find(|s| s["id"] == ask["sourceId"]))
        .and_then(|s| Provider::deserialize(s).ok())
        .ok_or_else(|| refused("That search provider is not saved on the computer"))?;
    let client = provider_api::client().map_err(ApiError::Other)?;
    let input = ask["input"].as_str().unwrap_or("");
    tauri::async_runtime::block_on(provider_api::step(&client, &provider, input, ask["audio"].as_bool().unwrap_or(false)))
}

// --- commands ---

fn devices_file<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path().app_config_dir().map(|d| d.join("web-access.json")).map_err(|e| e.to_string())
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
    let changed = {
        let app = app.clone();
        move || {
            let _ = app.emit("web-host-changed", ());
        }
    };
    let split = {
        let app = app.clone();
        move |ask: Value| {
            let _ = app.emit("web-host-split", ask);
        }
    };
    let cast = {
        let app = app.clone();
        move |ask: Value| {
            let _ = app.emit("web-host-cast", ask);
        }
    };
    let seed = {
        let app = app.clone();
        move |id: u64, part: String| {
            let _ = app.emit("web-host-seed", json!({ "id": id, "part": part }));
        }
    };
    let running = start(root, devices_file(&app)?, DEFAULT_PORT, Allow { changes: allow_changes, http: allow_http, code: require_code }, Box::new(assets), Box::new(changed), Box::new(split), Box::new(cast), Box::new(seed))?;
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
        if let Some(running) = slot.take() {
            shut_down(running);
        }
    }
}

#[tauri::command]
pub fn web_host_allow_changes(allow: bool) {
    if let Ok(slot) = RUNNING.lock() {
        if let Some(running) = slot.as_ref() {
            running.context.allow_changes.store(allow, Ordering::SeqCst);
        }
    }
}

#[tauri::command]
pub fn web_host_allow_http(allow: bool) {
    if let Ok(slot) = RUNNING.lock() {
        if let Some(running) = slot.as_ref() {
            running.context.allow_http.store(allow, Ordering::SeqCst);
        }
    }
}

#[tauri::command]
pub fn web_host_require_code(require: bool) {
    if let Ok(slot) = RUNNING.lock() {
        if let Some(running) = slot.as_ref() {
            running.context.require_code.store(require, Ordering::SeqCst);
        }
    }
}

/// Unpairs one browser.
#[tauri::command]
pub fn web_host_remove(app: AppHandle, id: String) -> Result<(), String> {
    let slot = RUNNING.lock().map_err(|e| e.to_string())?;
    let file = devices_file(&app)?;
    match slot.as_ref() {
        Some(running) => {
            let mut pairing = running.context.pairing.lock().map_err(|e| e.to_string())?;
            pairing.devices.retain(|d| d.id != id);
            save_devices(&file, &pairing.devices)
        }
        None => {
            let mut devices = load_devices(&file);
            devices.retain(|d| d.id != id);
            save_devices(&file, &devices)
        }
    }
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mt-web-{name}-{}", new_token()));
        fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn paths_stay_inside_the_library() {
        let root = temp("root");
        let outside = temp("outside");
        assert_eq!(resolve(&root, "/library").unwrap(), root);
        assert_eq!(resolve(&root, "/library/A/b.gp").unwrap(), root.join("A").join("b.gp"));
        for bad in ["/etc/passwd", "/libraryx", "/library/..", "/library/a/../../x", "/library//etc", "/library/a\\..\\b", "/library/C:", ""] {
            assert!(resolve(&root, bad).is_err(), "{bad}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
            assert!(resolve(&root, "/library/link/x").is_err());
            std::os::unix::fs::symlink(outside.join("missing"), root.join("dangling")).unwrap();
            assert!(resolve(&root, "/library/dangling").is_err());
        }
    }

    #[test]
    fn only_addresses_and_local_names_are_hosts() {
        for ok in ["192.168.1.5:47814", "localhost:47814", "studio.local:47814", "[::1]:47814"] {
            assert!(host_allowed(ok), "{ok}");
        }
        for bad in ["evil.example:47814", "192.168.1.5.evil.example", ""] {
            assert!(!host_allowed(bad), "{bad}");
        }
    }

    #[test]
    fn browsers_are_named_for_the_list() {
        assert_eq!(device_name("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Version/26.0 Mobile Safari/604.1"), "Safari on iPhone");
        assert_eq!(device_name("Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0"), "Edge on Windows");
        assert_eq!(device_name(""), "Browser");
        assert_eq!(chosen_name("  Corey's\niPad ", ""), "Corey'siPad");
        assert_eq!(chosen_name("   ", ""), "Browser");
        assert_eq!(chosen_name(&"é".repeat(60), "").chars().count(), 40);
    }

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
        let answer = move |id: u64, part: String| web_host_seed_put(id, fs::read_to_string(seeds.join(format!("{part}.json"))).unwrap_or_else(|_| "{}".into()));
        let running = start(root, temp("devices").join("web-access.json"), DEFAULT_PORT, Allow { changes: std::env::var_os("MAJESTICTAB_WEB_READ_ONLY").is_none(), http: std::env::var_os("MAJESTICTAB_WEB_NO_HTTP").is_none(), code: std::env::var_os("MAJESTICTAB_WEB_NO_CODE").is_none() }, Box::new(load), Box::new(|| {}), Box::new(|_| {}), Box::new(|_| {}), Box::new(answer)).unwrap();
        loop {
            println!("port {} code {}", running.front.port, info(&running).code);
            std::thread::sleep(Duration::from_secs(5));
        }
    }
}
