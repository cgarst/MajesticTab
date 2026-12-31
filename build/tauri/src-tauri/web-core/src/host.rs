//! Serves the app to browsers on the local network and gives them a library folder: Remote access in the desktop app and the
//! server container. HTTPS is always served (tls.rs, with our own certificate); plain HTTP too unless it is switched off. The
//! page is the same frontend; `src/webRemote.js`, injected into index.html, sends its file calls here. What differs between
//! the two hosts is behind the `Host` trait.
//!
//!   - A browser signs in once, with the pairing code or with the password when one is set, and gets a random token in an
//!     HttpOnly cookie. Without it only the sign-in page is served. With "Require a pairing code" off (and no password),
//!     every browser is let in and none is recorded.
//!   - A changed password ends every session. Wrong passwords are not slowed down (wrong pairing codes are).
//!   - The server container believes the forwarded scheme of a reverse proxy that ends HTTPS.
//!   - Every path a browser names is under "/library", which maps to the library folder. Nothing outside it can be named or reached
//!     (`resolve`).
//!   - The ways out to the network are a search provider's API (provider_api.rs), only for providers saved in the library, and,
//!     with changes allowed, the Classical tab archive from its one fixed address.
//!   - Browsers can only read unless changes are allowed; `call` refuses every write itself, a host's own writes included.
//!   - Each signed-in browser is listed and can be removed on its own. Its token never reaches a page.
//!   - `Host` must be an IP address, localhost, a .local name or a configured name (DNS rebinding), an `Origin` must match it,
//!     and API calls carry a header a plain cross-site form cannot set.
//!   - A browser signed in over HTTPS gets a `Secure` cookie under another name that only HTTPS accepts, so its token never
//!     crosses the network readably. Plain HTTP can be read, and copied from, by anyone who sees the traffic.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use base64::Engine;
use library_read::export::{bar_time_scores, export_song};
use library_read::path_source::PathSource;
use library_read::song_data::PlayedBars;
use library_read::source::{Entry, Source};
use library_read::reconcile::State;
use library_read::run::{run, song_message, Event, Finish};
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde::Deserialize;
use serde_json::{json, Value};
use tiny_http::{Header, Method, Request, Response, Server};

use crate::provider_api::{self, ApiError, Provider, Step};
use crate::tls::{self, Front};

pub const DEFAULT_PORT: u16 = 47814;
const WORKERS: usize = 8;
/// The most one request reads or writes; the page moves larger files in pieces.
pub const MAX_PIECE: u64 = 16 * 1024 * 1024;
const VIRTUAL_ROOT: &str = "/library";
const COOKIE: &str = "mt_web";
const SECURE_COOKIE: &str = "mt_web_s";
const MAX_DEVICES: usize = 32;
/// Wrong codes before the code is replaced and pairing pauses.
const MAX_TRIES: u32 = 5;
const PAUSE: Duration = Duration::from_secs(60);
/// How stale a browser's last use may be on disk; newer uses are kept in memory.
const SEEN_SAVE_EVERY: u64 = 10 * 60 * 1000;

/// The one address the archive is fetched from for a browser (src/classtab/download.js names the same).
const CLASSTAB_ZIP_URL: &str = "https://www.classtab.org/zip/classtab.zip";
const CLASSTAB_MAX: usize = 200 * 1024 * 1024;

/// A file of the frontend and its type.
pub type Asset = (Vec<u8>, String);

/// What a browser needs for a home screen icon. It asks without the sign-in cookie, so these are served to anyone; they are the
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

/// What a host does that the other does not.
pub trait Host: Send + Sync + 'static {
    /// A file of the frontend, by its path ("/index.html").
    fn asset(&self, path: &str) -> Option<Asset>;
    /// A browser wrote to the library, or signed in.
    fn changed(&self) {}
    /// There is a new pairing code (never called with a password set).
    fn code_changed(&self, _code: &str) {}
    /// What this host can do, for the page to show controls from: `split` and `cast`.
    fn can(&self) -> Value;
    /// What a browser starts from (src/webSeed.js): `settings`, `library` or `recents`, as JSON.
    fn seed(&self, part: &str) -> Result<String, String>;
    /// What to say when a browser tries to write and changes are not allowed.
    fn changes_off(&self) -> &'static str;
    /// What a request under a name that is not the server's is told.
    fn unknown_name(&self, _host: &str) -> String {
        "Not allowed".into()
    }
    /// An endpoint of this host's own, if it has one of that name.
    fn endpoint(&self, _name: &str) -> Option<Endpoint> {
        None
    }
    /// Answers such an endpoint. The browser is signed in, the method is right and, for one that writes, changes are allowed.
    fn call(&self, _name: &str, _params: &HashMap<String, String>, _body: Vec<u8>) -> Reply {
        Reply::Error(404, "Unknown call".into())
    }
}

#[derive(Clone, Copy)]
pub struct Endpoint {
    /// Asked with POST; otherwise GET.
    pub post: bool,
    /// Refused unless changes are allowed.
    pub writes: bool,
}

pub enum Reply {
    Json(Value),
    Bytes(Vec<u8>),
    Error(u16, String),
}

/// What a browser may do; all can change while serving.
pub struct Allow {
    pub changes: bool,
    pub http: bool,
    pub code: bool,
}

pub struct Options {
    /// The library folder.
    pub root: PathBuf,
    /// The signed-in browsers.
    pub devices_file: PathBuf,
    /// The certificate of the HTTPS side; None: there is none, and no certificate is made.
    pub certificate_file: Option<PathBuf>,
    /// Taken when free; otherwise any free port.
    pub port: u16,
    pub allow: Allow,
    /// Asked for instead of the pairing code. A salted hash of it is kept beside `devices_file`.
    pub password: Option<String>,
    /// Names the server answers to beside addresses, localhost and .local names; also put in the certificate.
    pub hostnames: Vec<String>,
    /// For a server that is put behind whatever proxy its owner has: a plain connection may carry a proxy's HTTPS, from any
    /// address. X-Forwarded-Proto is believed, and an https Origin of the same host is taken. Neither lets a visitor in: it
    /// only says which way their own request came.
    pub behind_proxy: bool,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    token: String,
    name: String,
    #[serde(default)]
    paired_at: u64,
    last_seen: u64,
    /// Signed in over HTTPS: its token is accepted there only.
    #[serde(default)]
    secure: bool,
}

/// A signed-in browser as it is listed.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub paired_at: u64,
    pub last_seen: u64,
    pub secure: bool,
}

struct Pairing {
    code: String,
    tries: u32,
    paused_until: Option<Instant>,
    devices: Vec<Device>,
    /// When the file was last read or written here: another process (the server's `devices remove`) may change it.
    saved: Option<SystemTime>,
}

struct Context {
    root: PathBuf,
    devices_file: PathBuf,
    allow_changes: AtomicBool,
    allow_http: AtomicBool,
    require_code: AtomicBool,
    /// The password's hash, when one is set.
    password: Option<String>,
    hostnames: Vec<String>,
    behind_proxy: bool,
    pairing: Mutex<Pairing>,
    host: Arc<dyn Host>,
}

/// A server that is serving; dropping it stops it.
pub struct Running {
    front: Front,
    /// The loopback listeners behind it: plain, then encrypted.
    servers: [Arc<Server>; 2],
    context: Arc<Context>,
    stop: Arc<AtomicBool>,
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    getrandom::fill(&mut out).expect("the system has no random source");
    out
}

fn new_code() -> String {
    format!("{:06}", u32::from_le_bytes(random_bytes::<4>()) % 1_000_000)
}

pub fn new_token() -> String {
    random_bytes::<32>().iter().map(|b| format!("{b:02x}")).collect()
}

fn now_ms() -> u64 {
    millis(Ok(SystemTime::now()))
}

fn load_devices(file: &Path) -> Vec<Device> {
    fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Writes a file only this user can read, whole or not at all.
fn write_private(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let part = file.with_extension(format!("{}.part", &new_token()[..8]));
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(&part)?.write_all(bytes)?;
    fs::rename(&part, file).inspect_err(|_| {
        let _ = fs::remove_file(&part);
    })
}

fn save_devices(file: &Path, devices: &[Device]) -> std::io::Result<()> {
    write_private(file, &serde_json::to_vec(devices)?)
}

fn modified(file: &Path) -> Option<SystemTime> {
    fs::metadata(file).ok()?.modified().ok()
}

impl Pairing {
    fn save(&mut self, file: &Path) -> std::io::Result<()> {
        save_devices(file, &self.devices)?;
        self.saved = modified(file);
        Ok(())
    }

    fn reload(&mut self, file: &Path) {
        let now = modified(file);
        if now != self.saved {
            self.devices = load_devices(file);
            self.saved = now;
        }
    }
}

fn listed(devices: &[Device]) -> Vec<DeviceInfo> {
    let mut out: Vec<DeviceInfo> = devices.iter().map(|d| DeviceInfo { id: d.id.clone(), name: d.name.clone(), paired_at: d.paired_at, last_seen: d.last_seen, secure: d.secure }).collect();
    out.sort_by_key(|d| std::cmp::Reverse(d.last_seen));
    out
}

/// The signed-in browsers in `file`, newest use first.
pub fn devices(file: &Path) -> Vec<DeviceInfo> {
    listed(&load_devices(file))
}

/// Signs one browser out, in the file; a running server notices. False when there is none with that id.
pub fn remove_device(file: &Path, id: &str) -> Result<bool, String> {
    let mut devices = load_devices(file);
    let before = devices.len();
    devices.retain(|d| d.id != id);
    save_devices(file, &devices).map_err(|e| e.to_string())?;
    Ok(devices.len() < before)
}

/// Keeps a salted hash of the password beside the sessions, and ends every session when it no longer matches: the password
/// was changed, set or removed. Returns the hash.
fn keep_password(devices_file: &Path, password: Option<&str>) -> Result<Option<String>, String> {
    let file = devices_file.with_file_name("web-password.json");
    let kept: Option<String> = fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok());
    let forget = || save_devices(devices_file, &[]).map_err(|e| format!("Could not end the sessions: {e}"));
    let Some(password) = password else {
        if kept.is_some() {
            forget()?;
            fs::remove_file(&file).map_err(|e| e.to_string())?;
        }
        return Ok(None);
    };
    if let Some(kept) = kept.filter(|hash| password_matches(hash, password)) {
        return Ok(Some(kept));
    }
    forget()?;
    let salt = SaltString::encode_b64(&random_bytes::<16>()).map_err(|e| e.to_string())?;
    let hash = Argon2::default().hash_password(password.as_bytes(), &salt).map_err(|e| e.to_string())?.to_string();
    let bytes = serde_json::to_vec(&hash).map_err(|e| e.to_string())?;
    write_private(&file, &bytes).map_err(|e| format!("Could not save the password's hash: {e}"))?;
    Ok(Some(hash))
}

/// argon2 compares in constant time.
fn password_matches(hash: &str, password: &str) -> bool {
    PasswordHash::new(hash).is_ok_and(|hash| Argon2::default().verify_password(password.as_bytes(), &hash).is_ok())
}

/// For the calls that wait on the network.
static RUNTIME: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().expect("a runtime")
});

pub fn start(options: Options, host: Arc<dyn Host>) -> Result<Running, String> {
    let Options { root, devices_file, certificate_file, port, allow, password, hostnames, behind_proxy } = options;
    let root = root.canonicalize().map_err(|e| format!("The library folder is not available: {e}"))?;
    let loopback = || -> Result<(Arc<Server>, std::net::SocketAddr), String> {
        let server = Server::http(("127.0.0.1", 0)).map_err(|e| format!("Could not open a port: {e}"))?;
        let address = server.server_addr().to_ip().ok_or("no port")?;
        Ok((Arc::new(server), address))
    };
    let ((plain, plain_at), (secure, secure_at)) = (loopback()?, loopback()?);
    let mut names = vec!["localhost".to_string(), "127.0.0.1".to_string()];
    names.extend(hostnames.iter().cloned());
    // A new certificate is made only for one of these; it then lists every address
    let mut required = names.clone();
    required.extend(crate::gateway_addresses());
    names.extend(crate::local_addresses());
    let password = keep_password(&devices_file, password.as_deref())?;
    let front = tls::open(port, certificate_file.as_deref(), &names, &required, plain_at, secure_at)?;
    let devices = load_devices(&devices_file);
    let saved = modified(&devices_file);
    let context = Arc::new(Context {
        root,
        devices_file,
        allow_changes: AtomicBool::new(allow.changes),
        allow_http: AtomicBool::new(allow.http),
        require_code: AtomicBool::new(allow.code || password.is_some()),
        password,
        hostnames,
        behind_proxy,
        pairing: Mutex::new(Pairing { code: new_code(), tries: 0, paused_until: None, devices, saved }),
        host,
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
    let running = Running { front, servers: [plain, secure], context, stop };
    if running.context.password.is_none() && running.context.require_code.load(Ordering::SeqCst) {
        running.context.host.code_changed(&running.code());
    }
    Ok(running)
}

impl Drop for Running {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // One wake-up per worker blocked in recv()
        for server in &self.servers {
            for _ in 0..WORKERS {
                server.unblock();
            }
        }
    }
}

impl Running {
    pub fn port(&self) -> u16 {
        self.front.port
    }

    fn pairing(&self) -> std::sync::MutexGuard<'_, Pairing> {
        self.context.pairing.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn code(&self) -> String {
        self.pairing().code.clone()
    }

    pub fn devices(&self) -> Vec<DeviceInfo> {
        listed(&self.pairing().devices)
    }

    pub fn allows(&self) -> Allow {
        let c = &self.context;
        Allow { changes: c.allow_changes.load(Ordering::SeqCst), http: c.allow_http.load(Ordering::SeqCst), code: c.require_code.load(Ordering::SeqCst) }
    }

    pub fn allow_changes(&self, allow: bool) {
        self.context.allow_changes.store(allow, Ordering::SeqCst);
    }

    pub fn allow_http(&self, allow: bool) {
        self.context.allow_http.store(allow, Ordering::SeqCst);
    }

    pub fn require_code(&self, require: bool) {
        self.context.require_code.store(require || self.context.password.is_some(), Ordering::SeqCst);
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let mut pairing = self.pairing();
        pairing.devices.retain(|d| d.id != id);
        pairing.save(&self.context.devices_file).map_err(|e| e.to_string())
    }
}

// --- requests ---

fn header<'a>(request: &'a Request, name: &'static str) -> Option<&'a str> {
    request.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str())
}

fn host_allowed(host: &str, names: &[String]) -> bool {
    let name = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host.rsplit_once(':').map_or(host, |(n, _)| n)
    };
    name.parse::<IpAddr>().is_ok()
        || name.eq_ignore_ascii_case("localhost")
        || name.to_ascii_lowercase().ends_with(".local")
        || names.iter().any(|n| name.eq_ignore_ascii_case(n))
}

fn paired(context: &Context, request: &Request, secure: bool) -> bool {
    let cookie = if secure { SECURE_COOKIE } else { COOKIE };
    let Some(cookies) = header(request, "Cookie") else { return false };
    let Some(token) = cookies.split(';').filter_map(|c| c.trim().split_once('=')).find(|(k, _)| *k == cookie).map(|(_, v)| v) else {
        return false;
    };
    let Ok(mut pairing) = context.pairing.lock() else { return false };
    pairing.reload(&context.devices_file);
    let Some(index) = pairing.devices.iter().position(|d| d.secure == secure && d.token == token) else { return false };
    let now = now_ms();
    if now.saturating_sub(pairing.devices[index].last_seen) > SEEN_SAVE_EVERY {
        pairing.devices[index].last_seen = now;
        let _ = pairing.save(&context.devices_file);
    }
    true
}

/// The name typed on the sign-in page, on one line and short; empty: what the browser says of itself. It is a stranger's
/// text: it is shown as text, never as markup.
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

const SIGN_IN_PAGE: &str = r##"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>MajesticTab</title>
<meta name="theme-color" content="#06050a"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">
<link rel="manifest" href="/site.webmanifest"><link rel="icon" href="/icons/favicon.ico"><link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center}form{width:min(20rem,calc(100vw - 3rem))}h1{font-size:1.25rem}input,button{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;margin-top:.75rem}#c[inputmode=numeric]{font-size:1.5rem;letter-spacing:.3em;text-align:center}label{display:block;margin-top:.75rem}label+input{margin-top:.25rem}</style></head>
<body><form><h1>{title}</h1><label for="c">{ask}</label>
<input id="c" {field} required><label for="n">Name this browser</label><input id="n" maxlength="40" value="{name}"><button>{button}</button><p id="m" role="alert"></p></form>
<script>const c = document.getElementById('c'); c.value = new URLSearchParams(location.hash.slice(1)).get('code') || '';
history.replaceState(null, '', location.pathname);
document.querySelector('form').addEventListener('submit', async (e) => { e.preventDefault(); const m = document.getElementById('m'); m.textContent = '';
try { const r = await fetch('/__web/pair', { method: 'POST', headers: { 'x-mt': '1' }, body: JSON.stringify({ {key}: c.value{trim}, name: document.getElementById('n').value }) });
if (r.ok) location.replace('/'); else m.textContent = (await r.json()).error; } catch { m.textContent = 'The server did not answer.'; } });</script></body></html>"##;

fn sign_in_page(password: bool, name: &str) -> String {
    let [title, ask, field, button, key, trim] = if password {
        ["Sign in", "Password", r#"type="password" autocomplete="current-password" maxlength="200""#, "Sign in", "password", ""]
    } else {
        ["Pair this browser", "Enter the code shown in MajesticTab under Settings on your computer, or in the server's log.", r#"inputmode="numeric" autocomplete="one-time-code" maxlength="6""#, "Pair", "code", ".trim()"]
    };
    // The name is what the browser says of itself, as one of a few fixed words; it goes in last
    SIGN_IN_PAGE.replace("{title}", title).replace("{ask}", ask).replace("{field}", field).replace("{button}", button).replace("{key}", key).replace("{trim}", trim).replace("{name}", name)
}

fn add_device(context: &Context, pairing: &mut Pairing, name: String, secure: bool) -> Result<String, (u16, &'static str)> {
    let token = new_token();
    pairing.reload(&context.devices_file);
    pairing.devices.push(Device { id: new_token()[..16].to_string(), token: token.clone(), name, paired_at: now_ms(), last_seen: now_ms(), secure });
    let extra = pairing.devices.len().saturating_sub(MAX_DEVICES);
    pairing.devices.drain(..extra);
    pairing.save(&context.devices_file).map(|()| token).map_err(|_| (500, "The sign-in could not be saved."))
}

fn pair(context: &Context, mut request: Request, secure: bool) {
    #[derive(serde::Deserialize)]
    struct PairRequest {
        #[serde(default)]
        code: String,
        #[serde(default)]
        password: String,
        #[serde(default)]
        name: String,
    }
    let body = match read_body(&mut request).and_then(|b| serde_json::from_slice::<PairRequest>(&b).map_err(|e| e.to_string())) {
        Ok(b) => b,
        Err(e) => return send_json(request, 400, json!({ "error": e })),
    };
    let name = chosen_name(&body.name, header(&request, "User-Agent").unwrap_or(""));
    let mut new_shown = None;
    let outcome = if let Some(hash) = &context.password {
        if !password_matches(hash, &body.password) {
            Err((403, "That password is not right."))
        } else {
            let mut pairing = context.pairing.lock().unwrap_or_else(|e| e.into_inner());
            add_device(context, &mut pairing, name, secure)
        }
    } else {
        let mut pairing = context.pairing.lock().unwrap_or_else(|e| e.into_inner());
        if pairing.paused_until.is_some_and(|t| Instant::now() < t) {
            Err((429, "Too many wrong codes. Wait a minute, then use the new code."))
        } else if body.code != pairing.code {
            pairing.tries += 1;
            if pairing.tries >= MAX_TRIES {
                pairing.tries = 0;
                pairing.code = new_code();
                new_shown = Some(pairing.code.clone());
                pairing.paused_until = Some(Instant::now() + PAUSE);
            }
            Err((403, "That code is not right."))
        } else {
            pairing.code = new_code();
            new_shown = Some(pairing.code.clone());
            pairing.tries = 0;
            pairing.paused_until = None;
            add_device(context, &mut pairing, name, secure)
        }
    };
    if let Some(code) = new_shown {
        context.host.code_changed(&code);
    }
    match outcome {
        Ok(token) => {
            context.host.changed();   // Settings shows the new code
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
    let Some((png, _)) = context.host.asset(TOUCH_ICON) else { return page };
    let data = format!("href=\"data:image/png;base64,{}\"", base64::engine::general_purpose::STANDARD.encode(png));
    page.replace("href=\"icons/apple-touch-icon.png\"", &data).replace(&format!("href=\"{TOUCH_ICON}\""), &data)
}

fn asset(context: &Context, request: Request, path: &str) {
    let path = if path == "/" { "/index.html" } else { path };
    if path.split('/').any(|p| p == "..") || path.contains('\\') {
        return send(request, 404, "text/plain", b"Not found".to_vec(), Vec::new());
    }
    let Some((mut bytes, mime)) = context.host.asset(path) else {
        return send(request, 404, "text/plain", b"Not found".to_vec(), Vec::new());
    };
    if path == "/index.html" {
        // A classic script at the top of <head>: it is in place before any module runs
        let page = String::from_utf8_lossy(&bytes).replacen("<head>", "<head><script src=\"webRemote.js\"></script>", 1);
        bytes = with_touch_icon(context, page).into_bytes();
    }
    send(request, 200, &mime, bytes, Vec::new());
}

/// Whether the visitor is on HTTPS: what the connection says, or the proxy in front.
fn on_https(context: &Context, request: &Request, encrypted: bool) -> bool {
    header(request, "X-Forwarded-Proto")
        .filter(|_| context.behind_proxy && !encrypted)
        // Through several proxies, the first is the visitor's own connection
        .map_or(encrypted, |p| p.split(',').next().unwrap_or("").trim().eq_ignore_ascii_case("https"))
}

fn handle(context: &Context, request: Request, encrypted: bool) {
    let host = header(&request, "Host").unwrap_or("").to_string();
    let secure = on_https(context, &request, encrypted);
    let scheme = if secure { "https" } else { "http" };
    if !host_allowed(&host, &context.hostnames) {
        return send_json(request, 403, json!({ "error": context.host.unknown_name(&host) }));
    }
    // A proxy that ends HTTPS and does not say so leaves the browser's https origin on a plain request
    let proxied = |o: &str| context.behind_proxy && !encrypted && o == format!("https://{host}");
    if header(&request, "Origin").is_some_and(|o| o != format!("{scheme}://{host}") && !proxied(o)) {
        return send_json(request, 403, json!({ "error": "Not allowed" }));
    }
    let (path, params) = query(request.url());
    // Says only that the server is up
    if path == "/__web/health" {
        return send_json(request, 200, json!({ "ok": true }));
    }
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
            let page = sign_in_page(context.password.is_some(), &device_name(header(&request, "User-Agent").unwrap_or("")));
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
/// folder leads out of it. `root` is canonical.
pub fn resolve(root: &Path, virtual_path: &str) -> Result<PathBuf, String> {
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

fn millis(t: std::io::Result<SystemTime>) -> u64 {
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
            Event::Song { path, song } => events.push(song_message(path, song)),
            _ => {}
        },
        &mut || false,
    )?;
    let finish = match finish {
        Finish::Done { hashes } => json!({ "status": "done", "hashes": hashes }),
        Finish::Cancelled => json!({ "status": "cancelled" }),
    };
    Ok(json!({ "events": events, "finish": finish }))
}

#[derive(serde::Deserialize)]
struct RuleRequest {
    op: String,
    #[serde(default)]
    args: Value,
}

fn library_rules(body: &[u8]) -> Result<Value, String> {
    let request: RuleRequest = serde_json::from_slice(body).map_err(|e| e.to_string())?;
    library_read::rules::run(&request.op, &request.args)
}

/// The library as a browser's export reads it: what it sends names files, so each is held to the library folder like any other path.
struct Contained(PathSource);

impl Contained {
    fn real(&self, path: &str) -> Result<PathBuf, String> {
        resolve(&self.0.root, &format!("{VIRTUAL_ROOT}/{path}"))
    }
}

impl Source for Contained {
    fn list(&self) -> Result<Vec<Entry>, String> {
        self.0.list()
    }
    fn list_under(&self, dirs: &[String]) -> Result<Vec<Entry>, String> {
        for dir in dirs {
            self.real(dir)?;
        }
        self.0.list_under(dirs)
    }
    fn open(&self, path: &str) -> std::io::Result<fs::File> {
        fs::File::open(self.real(path).map_err(std::io::Error::other)?)
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportRequest {
    view: Value,
    #[serde(default)]
    played_bars: PlayedBars,
    rig: bool,
    now_ms: Option<u64>,
}

/// A song's pack (library-read's export.rs) for a browser: the bytes, and `{ filename, warnings }`.
fn export_pack(root: &Path, body: &[u8]) -> Result<(Vec<u8>, Value), String> {
    let ask: ExportRequest = serde_json::from_slice(body).map_err(|e| e.to_string())?;
    let dir = std::env::temp_dir().join(format!("mt-export-{}", new_token()));
    fs::create_dir_all(&dir).map_err(io)?;
    let made = export_song(&Contained(PathSource::new(root, false)), &ask.view, &ask.played_bars, &dir, ask.now_ms, ask.rig)
        .and_then(|pack| Ok((fs::read(&pack.path).map_err(io)?, json!({ "filename": pack.filename, "warnings": pack.warnings }))));
    let _ = fs::remove_dir_all(&dir);
    made
}

/// The scores whose played bars the browser has to read before it asks for the pack.
fn bar_scores(root: &Path, body: &[u8]) -> Result<Value, String> {
    let views: Vec<Value> = serde_json::from_slice(body).map_err(|e| e.to_string())?;
    let scores = bar_time_scores(&Contained(PathSource::new(root, false)), &views)?;
    Ok(scores.into_iter().map(|s| json!({ "sha256": s.sha256, "data": base64::engine::general_purpose::STANDARD.encode(s.data) })).collect())
}

fn classtab_zip() -> Result<Vec<u8>, String> {
    let client = provider_api::client()?;
    RUNTIME.block_on(async {
        let unreachable = |_| "classtab.org could not be reached".to_string();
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

fn call(context: &Context, mut request: Request, name: &str, params: &HashMap<String, String>) {
    let at = |key: &str| resolve(&context.root, params.get(key).map(String::as_str).unwrap_or(""));
    let number = |key: &str| params.get(key).and_then(|v| v.parse::<u64>().ok());
    let own = context.host.endpoint(name);
    let writing = matches!(name, "write" | "mkdir" | "rename" | "remove" | "copy" | "classtab_zip") || own.is_some_and(|e| e.writes);
    let post = own.map_or(writing || matches!(name, "library_read" | "rules" | "provider" | "export" | "bar_scores"), |e| e.post);
    if (*request.method() == Method::Post) != post {
        return send_json(request, 405, json!({ "error": "Method not allowed" }));
    }
    let allowed = context.allow_changes.load(Ordering::SeqCst);

    if own.is_some() {
        if writing && !allowed {
            return send_json(request, 403, json!({ "error": context.host.changes_off() }));
        }
        let body = match if post { read_body(&mut request) } else { Ok(Vec::new()) } {
            Ok(body) => body,
            Err(e) => return send_json(request, 400, json!({ "error": e })),
        };
        return match context.host.call(name, params, body) {
            Reply::Json(value) => send_json(request, 200, value),
            Reply::Bytes(bytes) => send(request, 200, "application/octet-stream", bytes, Vec::new()),
            Reply::Error(status, error) => send_json(request, status, json!({ "error": error })),
        };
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
        return send_json(request, 200, json!({ "changes": allowed }));
    }

    if name == "can" {
        return send_json(request, 200, context.host.can());
    }

    if name == "seed" {
        let part = params.get("part").map(String::as_str).unwrap_or("");
        if !matches!(part, "settings" | "library" | "recents") {
            return send_json(request, 400, json!({ "error": "Unknown part" }));
        }
        return match context.host.seed(part) {
            Ok(answer) => send(request, 200, "application/json", answer.into_bytes(), Vec::new()),
            Err(e) => send_json(request, 503, json!({ "error": e })),
        };
    }

    // The export of a song, which writes nothing to the library
    if name == "export" {
        return match read_body(&mut request).and_then(|body| export_pack(&context.root, &body)) {
            // The pack is the body; its name and what could not go in it go in a header, as for a provider's file
            Ok((bytes, about)) => {
                let about = utf8_percent_encode(&about.to_string(), NON_ALPHANUMERIC).to_string();
                send(request, 200, "application/octet-stream", bytes, vec![head("x-mt-step", &about)])
            }
            Err(e) => send_json(request, 400, json!({ "error": e })),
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

    if writing && !allowed {
        // Opening a library makes sure its folder is there: that one is already true
        let there = name == "mkdir" && at("path").is_ok_and(|p| p.is_dir());
        return if there { send_json(request, 200, Value::Null) } else { send_json(request, 403, json!({ "error": context.host.changes_off() })) };
    }

    if name == "classtab_zip" {
        return match classtab_zip() {
            Ok(bytes) => send(request, 200, "application/octet-stream", bytes, Vec::new()),
            Err(e) => send_json(request, 502, json!({ "error": e })),
        };
    }

    let outcome = (|| -> Result<Value, String> {
        Ok(match name {
            "list" => {
                let prefix = params.get("prefix").map(|p| p.trim_end_matches('/')).unwrap_or("");
                let dir = if prefix.is_empty() { at("path")? } else { resolve(&context.root, &format!("{VIRTUAL_ROOT}/{prefix}"))? };
                serde_json::to_value(crate::files::list_files(&dir, prefix)?).map_err(|e| e.to_string())?
            }
            "library_read" => read_library(&context.root, &read_body(&mut request)?)?,
            // the library's file rules (library-read's rules.rs): nothing is read or written, so a browser that may not change the library asks too
            "rules" => library_rules(&read_body(&mut request)?)?,
            "bar_scores" => bar_scores(&context.root, &read_body(&mut request)?)?,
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
                context.host.changed();
            }
            send_json(request, 200, value)
        }
        Err(e) => send_json(request, 400, json!({ "error": e })),
    }
}

// --- search providers ---

/// One step of a provider's API for a browser. The browser names a provider by id: only the ones saved in this library
/// are ever contacted, so it cannot have the server fetch any address it likes.
fn ask_provider(root: &Path, body: &[u8]) -> Result<Step, ApiError> {
    let refused = |m: &str| ApiError::Other(m.to_string());
    let ask: Value = serde_json::from_slice(body).map_err(|_| refused("Not a request"))?;
    let path = resolve(root, &format!("{VIRTUAL_ROOT}/_library/settings/search-providers.json")).map_err(ApiError::Other)?;
    let saved: Value = fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).ok_or_else(|| refused("The library has no search providers"))?;
    let provider = saved["sources"]
        .as_array()
        .and_then(|all| all.iter().find(|s| s["id"] == ask["sourceId"]))
        .and_then(|s| Provider::deserialize(s).ok())
        .ok_or_else(|| refused("That search provider is not saved in the library"))?;
    let client = provider_api::client().map_err(ApiError::Other)?;
    let input = ask["input"].as_str().unwrap_or("");
    RUNTIME.block_on(provider_api::step(&client, &provider, input, ask["audio"].as_bool().unwrap_or(false)))
}

#[cfg(test)]
mod tests;
