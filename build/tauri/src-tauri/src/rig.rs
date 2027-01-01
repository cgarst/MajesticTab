//! The guitar rig (rig/): live guitar through amp captures and pedals, on Linux, Windows, macOS, iOS and Android. The page
//! holds the settings (src/rig/rig.js) and sends them whole; captures are copied into the app's data folder and named by file.
//!
//! On Windows the rig has its output to itself (exclusive mode, rig/src/live/wasapi.rs). When that is the output the app
//! plays on, the page sends its sound here to be mixed in (src/rig/audioBridge.js, rig_bridge.rs). With the `asio`
//! feature ASIO drivers are offered too, and the app's sound is mixed into those the same way.
//!
//! macOS shares the output, and nothing there can move the webview's sound to another one, so the page only turns it
//! down when it plays where the guitar does (audioBridge.js). iOS is the same, and the system chooses the input and the
//! output there: the app sets up the audio session (rig_ios.rs) and stops the rig when the input moves.
//! Android is like iOS there, but the input and output can be chosen: the activity lists them
//! (android-MainActivity.kt, `AndroidRig`), asks for the
//! microphone and says the rig is not for TVs; rig/src/live/aaudio.rs opens them.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Mutex, TryLockError};
use std::time::Duration;

use rig::calibration::{Measured, measure};
#[cfg(target_os = "linux")]
use rig::route::Route;
use rig::{Calibration, Engine, Preset, latency, live};
use serde::{Deserialize, Serialize};

#[cfg(windows)]
use crate::rig_bridge::Bridge;
#[cfg(target_os = "ios")]
use crate::rig_ios;
use tauri::{AppHandle, Manager, State};
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use tauri_plugin_dialog::DialogExt;

#[derive(Clone, PartialEq, Deserialize)]
pub struct Device {
    input: String,
    #[serde(default)]
    output: String,
    #[serde(default)]
    channel: usize,
    buffer: u32,
}

#[derive(Deserialize)]
pub struct Config {
    presets: Vec<Preset>,
    active: usize,
    device: Device,
    calibration: Calibration,
    transpose: i32,
    /// Where the rest of the app's sound goes while the rig runs: empty with the rig, "default", or an output's id.
    #[serde(default)]
    background: String,
    /// How loud the app's other sound plays while the rig is on, in decibels (0 or less).
    #[serde(default)]
    backing_db: f32,
}

struct Running {
    live: live::Live,
    /// After `live`, so that the streams close before the session does.
    #[cfg(target_os = "ios")]
    session: rig_ios::Session,
    device: Device,
    /// What holds the app's other sound, and the sink it was started with.
    #[cfg(target_os = "linux")]
    route: Option<(Option<String>, Route)>,
    /// Whether that sound shares the rig's output, and its gain.
    together: bool,
    level: f32,
}

/// The name the webview's sound streams carry.
#[cfg(target_os = "linux")]
const APP: &str = "MajesticTab";

/// The sink for the app's other sound, or None to leave it on the system default.
#[cfg(target_os = "linux")]
fn sink(background: &str, rig_output: &str) -> Option<String> {
    let chosen = if background.is_empty() { rig_output } else { background };
    chosen.strip_prefix("pipewire:").map(str::to_owned)
}

fn gain(db: f32) -> f32 {
    10f32.powf(db.clamp(-60.0, 0.0) / 20.0)
}

impl Running {
    /// A device went away, or on iOS the input moved.
    fn lost(&self) -> bool {
        #[cfg(target_os = "ios")]
        if !self.session.current() {
            return true;
        }
        self.live.control.lost.load(Relaxed)
    }

    /// Whether the app plays where the guitar does. On Windows the rig has that output alone, so the app's sound comes
    /// through it; on macOS, iOS and Android the two share it.
    #[cfg(not(target_os = "linux"))]
    fn route(&mut self, _background: &str, backing_db: f32) {
        let output = &self.device.output;
        // An ASIO driver is not one of Windows' outputs, and may not leave Windows any sound on its interface.
        // macOS and iOS have no such ids, and Android's one output is the system's
        self.together = cfg!(target_os = "android")
            || output.is_empty() || output.starts_with(live::ASIO_PREFIX) || *output == live::default_output();
        self.level = gain(backing_db);
        self.live.control.set_backing_gain(self.level);
    }

    /// The app's other sound is only turned down when it shares an output with the guitar.
    #[cfg(target_os = "linux")]
    fn route(&mut self, background: &str, backing_db: f32) {
        let sink = sink(background, &self.device.output);
        self.together = background.is_empty() || sink.as_deref() == self.device.output.strip_prefix("pipewire:");
        let level = if self.together { gain(backing_db) } else { 1.0 };
        match &self.route {
            Some((s, route)) if *s == sink => {
                if level != self.level {
                    route.set_level(level);
                }
            }
            _ => {
                // Released first, so the old route cannot undo the new one
                self.route = None;
                let route = Route::start(sink.as_deref(), APP, level);
                self.route = Some((sink, route));
            }
        }
        self.level = level;
    }
}

/// The running rig, and a lock that lets one start or stop go at a time. The first is never held while audio is
/// opened or closed, which can hang: the status and the knobs wait on it, on the main thread.
#[derive(Default)]
pub struct Rig(Mutex<Option<Running>>, Mutex<()>, #[cfg(windows)] Bridge);

/// A step of opening or closing the audio, in the log of the iOS app, so that a hang shows where it is.
fn step(_line: &str) {
    #[cfg(target_os = "ios")]
    rig_ios::log(_line);
}

/// Closes the streams, and then on iOS the session.
fn close(running: Option<Running>) {
    let Some(running) = running else { return };
    step("closing the streams");
    #[cfg(target_os = "ios")]
    {
        let Running { live, session, .. } = running;
        drop(live);
        drop(session);
    }
    #[cfg(not(target_os = "ios"))]
    drop(running);
    step("closed");
}

#[derive(Serialize)]
pub struct Devices {
    inputs: Vec<live::Device>,
    outputs: Vec<live::Device>,
    buffers: &'static [u32],
    asio_buffers: &'static [u32],
    /// This build has ASIO.
    asio: bool,
    /// The rig has its output to itself.
    exclusive: bool,
    /// The app's other sound can be moved to an output of its own.
    moves: bool,
    default_output: String,
    /// The system chooses the input and output (iOS).
    fixed: bool,
}

#[derive(Default, Serialize)]
pub struct Status {
    running: bool,
    /// The audio is being opened or closed, so there is nothing to report yet.
    busy: bool,
    active: usize,
    errors: usize,
    lost: bool,
    /// Samples captured and played since the start; the page restarts a rig whose counts stop rising.
    captured: u64,
    played: u64,
    /// For the app's log: samples that came too late, the loudest input since the last status, what the streams
    /// reported, and on iOS the audio session as it is now.
    missing: usize,
    peak: f32,
    events: Vec<String>,
    session: String,
}

#[derive(Serialize)]
pub struct Level {
    peak: f32,
    /// The gain to set, when something was heard and it did not clip.
    gain_db: Option<f32>,
    clipped: bool,
}

fn captures(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("rig"))
}

#[tauri::command]
pub async fn rig_devices() -> Result<Devices, String> {
    // cpal's one iOS device only has an input once the session is set up
    let (inputs, outputs) = if cfg!(target_os = "ios") { Default::default() } else { live::devices()? };
    Ok(Devices {
        inputs,
        outputs,
        buffers: live::BUFFERS,
        asio_buffers: live::ASIO_BUFFERS,
        asio: live::ASIO,
        exclusive: live::EXCLUSIVE,
        moves: cfg!(target_os = "linux"),
        default_output: live::default_output(),
        fixed: cfg!(target_os = "ios"),
    })
}

/// What the page is to do with the app's other sound, where the rig cannot do it from here.
#[derive(Default, Serialize)]
pub struct Backing {
    /// Where to send it, when the rig has taken the output it plays on (Windows).
    bridge: Option<String>,
    /// The page turns it down itself (macOS, iOS and Android).
    turn_down: bool,
}

/// Starts the rig, or gives the running one these presets.
#[tauri::command]
pub async fn rig_apply(app: AppHandle, state: State<'_, Rig>, config: Config) -> Result<Backing, String> {
    // The system's default input is often a microphone, which would howl through the speakers
    if config.device.input.is_empty() && !cfg!(target_os = "ios") {
        return Err("Choose the input your guitar is on".into());
    }
    #[cfg(target_os = "ios")]
    tauri::async_runtime::spawn_blocking(rig_ios::permission).await.map_err(|e| e.to_string())??;
    let dir = captures(&app)?;
    let mut presets = config.presets;
    for p in &mut presets {
        for file in [&mut p.nam, &mut p.cab] {
            if !file.as_os_str().is_empty() {
                let name = file.file_name().ok_or("bad capture name")?;
                *file = dir.join(name);
            }
        }
    }
    let mut engine = Engine::new(&presets)?;
    engine.start_at(config.active);
    let _turn = state.1.lock().unwrap_or_else(|e| e.into_inner());
    let mut running = state.0.lock().map_err(|e| e.to_string())?;
    match running.as_ref() {
        Some(r) if r.device == config.device && !r.lost() => {
            r.live.control.set_calibration(config.calibration);
            r.live.control.wanted.store(config.active, Relaxed);
            r.live.control.transpose.store(config.transpose, Relaxed);
            r.live.control.replace(engine);
        }
        _ => {
            // Closed first, so the same device can be opened again
            let old = running.take();
            drop(running);
            close(old);
            let d = config.device.clone();
            let options = live::Options {
                calibration: config.calibration,
                input: d.input,
                output: d.output,
                channel: d.channel,
                buffer: d.buffer.clamp(32, 2048),
            };
            #[cfg(target_os = "ios")]
            let session = rig_ios::Session::open(options.buffer)?;
            step("opening the streams");
            let live = live::start(engine, &options)?;
            step("streams open");
            live.control.transpose.store(config.transpose, Relaxed);
            running = state.0.lock().map_err(|e| e.to_string())?;
            *running = Some(Running {
                live,
                #[cfg(target_os = "ios")]
                session,
                device: config.device,
                #[cfg(target_os = "linux")]
                route: None,
                together: false,
                level: 1.0,
            });
        }
    }
    let Some(r) = running.as_mut() else { return Ok(Backing::default()) };
    r.route(&config.background, config.backing_db);
    #[cfg(windows)]
    {
        state.2.feed(Some(r.live.backing.clone()));
        if r.together {
            return Ok(Backing { bridge: Some(state.2.address()?), turn_down: false });
        }
    }
    Ok(Backing { bridge: None, turn_down: cfg!(any(target_os = "macos", target_os = "ios", target_os = "android")) && r.together })
}

fn control(state: &State<'_, Rig>) -> Option<Arc<live::Control>> {
    state.0.lock().ok()?.as_ref().map(|r| r.live.control.clone())
}

#[tauri::command]
pub fn rig_select(state: State<'_, Rig>, preset: usize) {
    if let Some(c) = control(&state) {
        c.wanted.store(preset, Relaxed);
    }
}

#[tauri::command]
pub fn rig_transpose(state: State<'_, Rig>, semitones: i32) {
    if let Some(c) = control(&state) {
        c.transpose.store(semitones, Relaxed);
    }
}

#[tauri::command]
pub fn rig_backing(state: State<'_, Rig>, db: f32) {
    let Ok(mut running) = state.0.lock() else { return };
    let Some(r) = running.as_mut().filter(|r| r.together) else { return };
    r.level = gain(db);
    #[cfg(windows)]
    r.live.control.set_backing_gain(r.level);
    #[cfg(target_os = "linux")]
    if let Some((_, route)) = &r.route {
        route.set_level(r.level);
    }
}

#[tauri::command]
pub fn rig_status(state: State<'_, Rig>) -> Status {
    let running = state.0.lock().ok();
    match running.as_ref().and_then(|r| r.as_ref()) {
        Some(r) => {
            let c = &r.live.control;
            let (captured, played) = c.frames();
            Status {
                running: true,
                busy: false,
                active: c.wanted.load(Relaxed),
                errors: c.errors.load(Relaxed),
                lost: r.lost(),
                captured,
                played,
                missing: c.missing.load(Relaxed),
                peak: c.take_peak(),
                events: c.take_events(),
                #[cfg(target_os = "ios")]
                session: rig_ios::describe(),
                #[cfg(not(target_os = "ios"))]
                session: String::new(),
            }
        }
        None => Status { busy: matches!(state.1.try_lock(), Err(TryLockError::WouldBlock)), ..Status::default() },
    }
}

/// What the guitar's input has just been hearing, for the tuner: 32-bit little-endian samples at 48 kHz, none when
/// the rig is off.
#[tauri::command]
pub fn rig_listen(state: State<'_, Rig>) -> tauri::ipc::Response {
    let heard = control(&state).map(|c| c.heard(4096)).unwrap_or_default();
    tauri::ipc::Response::new(heard.iter().flat_map(|s| s.to_le_bytes()).collect::<Vec<u8>>())
}

#[tauri::command]
pub async fn rig_stop(state: State<'_, Rig>) -> Result<(), String> {
    step("stop asked for");
    let _turn = state.1.lock().unwrap_or_else(|e| e.into_inner());
    let old = state.0.lock().map_err(|e| e.to_string())?.take();
    close(old);
    #[cfg(windows)]
    state.2.feed(None);
    Ok(())
}

/// Stops the rig as the app quits.
pub fn release(app: &AppHandle) {
    let old = app.state::<Rig>().0.lock().ok().and_then(|mut running| running.take());
    close(old);
}

/// Listens to the input for ten seconds with the output off.
#[tauri::command]
pub async fn rig_measure(state: State<'_, Rig>) -> Result<Level, String> {
    let c = control(&state).ok_or("Turn NAM Rig on first")?;
    c.muted.store(true, Relaxed);
    c.reset_input_peak();
    let _ = tauri::async_runtime::spawn_blocking(|| std::thread::sleep(Duration::from_secs(10))).await;
    let peak = c.input_peak();
    c.muted.store(false, Relaxed);
    let (gain_db, clipped) = match measure(peak) {
        Measured::Gain(db) => (Some(db), false),
        Measured::Clipped => (None, true),
        Measured::Silent => (None, false),
    };
    Ok(Level { peak, gain_db, clipped })
}

/// Whether this build has ASIO, and so is distributed under the GPL (LICENSING-WINDOWS.md).
#[tauri::command]
pub fn rig_asio() -> bool {
    live::ASIO
}

/// Silences the rig while a cable runs from its output to its input, for the latency check, or lets it play again.
#[tauri::command]
pub fn rig_hold(state: State<'_, Rig>, on: bool) {
    if let Some(c) = control(&state) {
        latency::hold(&c, on);
    }
}

/// Times clicks sent round the cable. The rig stays silent until `rig_hold(false)`.
#[tauri::command]
pub async fn rig_latency(state: State<'_, Rig>) -> Result<latency::Report, String> {
    let c = control(&state).ok_or("Turn NAM Rig on first")?;
    tauri::async_runtime::spawn_blocking(move || latency::check(&c)).await.map_err(|e| e.to_string())?
}

/// A free name in `dir` for this capture: its own, or numbered when another file has it.
/// A kept capture's bytes, for a rig file, a pack or a song's folder.
#[tauri::command]
pub async fn rig_capture_read(app: AppHandle, name: String) -> Result<tauri::ipc::Response, String> {
    let file = Path::new(&name).file_name().ok_or("bad capture name")?;
    let data = std::fs::read(captures(&app)?.join(file)).map_err(|_| format!("The capture {name} is missing"))?;
    Ok(tauri::ipc::Response::new(data))
}

/// Keeps a capture or a cabinet response that came in a rig file or a song, or with the app. Returns the name it has here.
#[tauri::command]
pub async fn rig_capture_write(app: AppHandle, name: String, data: Vec<u8>) -> Result<String, String> {
    let file = Path::new(&name).file_name().and_then(|n| n.to_str()).filter(|n| kind_of(n).is_some()).ok_or("bad capture name")?;
    let dir = captures(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = place(&dir, file, &data);
    std::fs::write(dir.join(&name), data).map_err(|e| e.to_string())?;
    Ok(name)
}

/// The extension of a file the rig takes: an amp capture or a cabinet response.
fn kind_of(name: &str) -> Option<&'static str> {
    let lower = name.to_ascii_lowercase();
    ["nam", "wav"].into_iter().find(|kind| lower.ends_with(&format!(".{kind}")))
}

fn place(dir: &Path, name: &str, data: &[u8]) -> String {
    let kind = kind_of(name).unwrap_or("nam");
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    let mut candidate = format!("{stem}.{kind}");
    for i in 2.. {
        match std::fs::read(dir.join(&candidate)) {
            Ok(there) if there != data => candidate = format!("{stem} ({i}).{kind}"),
            _ => break,
        }
    }
    candidate
}

/// Asks for a `.nam` file, or with `cab` a `.wav` one, and keeps a copy of it. None when the person cancels. On iOS and Android the page picks it.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub async fn rig_pick_capture(app: AppHandle, cab: Option<bool>) -> Result<Option<String>, String> {
    let (title, kind) = if cab == Some(true) { ("Cabinet", "wav") } else { ("Amp capture", "nam") };
    let Some(picked) = app.dialog().file().add_filter(title, &[kind]).blocking_pick_file() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    let data = std::fs::read(&path).map_err(|e| e.to_string())?;
    let name = path.file_name().and_then(|n| n.to_str()).ok_or("bad file name")?;
    let dir = captures(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = place(&dir, name, &data);
    std::fs::write(dir.join(&name), data).map_err(|e| e.to_string())?;
    Ok(Some(name))
}
