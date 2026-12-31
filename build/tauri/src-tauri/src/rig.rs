//! The guitar rig (rig/): live guitar through amp captures and pedals, on Linux only so far. The page holds the
//! settings (src/rig/rig.js) and sends them whole; captures are copied into the app's data folder and named by file.
//!
//! The other platforms. Each also needs this module and its commands compiled in (the `target_os = "linux"` gates in
//! lib.rs and Cargo.toml), its own way to do what rig/src/route.rs does with the app's other sound (move it to the
//! chosen output, turn it down), or those two settings hidden, and a test by ear on real hardware.
//!
//! TODO(rig, Windows): cpal only opens WASAPI in shared mode, too slow to play through. Add ASIO (cpal's `asio`
//! feature: the ASIO SDK and clang at build time; check the SDK's licence against ours and the Store's first), or our
//! own low-latency WASAPI path for interfaces without an ASIO driver.
//!
//! TODO(rig, macOS): CoreAudio through cpal should need little. Reword the microphone usage string, which names only
//! the tuner, and check the sandboxed App Store build can open an interface.
//!
//! TODO(rig, iOS): set the audio session natively before starting (`playAndRecord`, measurement mode, buffer
//! duration), since cpal never sets the category, and keep the webview's playback working in it. Handle interruptions
//! and route changes, and reword the microphone usage string.
//!
//! TODO(rig, Android): cpal's AAudio needs API 26 (we default to 24), and exposes neither sharing mode nor input
//! preset, so it may need a patch or Oboe. Ask for the microphone permission at power on. Latency varies widely by device.
//! Keep the rig off TV.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rig::calibration::{Measured, measure};
use rig::route::Route;
use rig::{Calibration, Engine, Preset, live};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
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
    /// The master volume, in decibels.
    #[serde(default)]
    volume_db: f32,
    /// How loud the app's other sound plays while the rig is on, in decibels (0 or less).
    #[serde(default)]
    backing_db: f32,
}

struct Running {
    live: live::Live,
    device: Device,
    /// What holds the app's other sound, and the sink it was started with.
    route: Option<(Option<String>, Route)>,
    /// Whether that sound shares the rig's output, and its gain.
    together: bool,
    level: f32,
}

/// The name the webview's sound streams carry.
const APP: &str = "MajesticTab";

/// The sink for the app's other sound, or None to leave it on the system default.
fn sink(background: &str, rig_output: &str) -> Option<String> {
    let chosen = if background.is_empty() { rig_output } else { background };
    chosen.strip_prefix("pipewire:").map(str::to_owned)
}

fn gain(db: f32) -> f32 {
    10f32.powf(db.clamp(-60.0, 0.0) / 20.0)
}

impl Running {
    /// The app's other sound is only turned down when it shares an output with the guitar.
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

#[derive(Default)]
pub struct Rig(Mutex<Option<Running>>);

#[derive(Serialize)]
pub struct Devices {
    inputs: Vec<live::Device>,
    outputs: Vec<live::Device>,
}

#[derive(Serialize)]
pub struct Status {
    running: bool,
    active: usize,
    errors: usize,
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
    let (inputs, outputs) = live::devices()?;
    Ok(Devices { inputs, outputs })
}

/// Starts the rig, or gives the running one these presets.
#[tauri::command]
pub async fn rig_apply(app: AppHandle, state: State<'_, Rig>, config: Config) -> Result<(), String> {
    // The system's default input is often a microphone, which would howl through the speakers
    if config.device.input.is_empty() {
        return Err("Choose the input your guitar is on".into());
    }
    let dir = captures(&app)?;
    let mut presets = config.presets;
    for p in &mut presets {
        if !p.nam.as_os_str().is_empty() {
            let name = p.nam.file_name().ok_or("bad capture name")?;
            p.nam = dir.join(name);
        }
    }
    let mut engine = Engine::new(&presets)?;
    engine.start_at(config.active);
    let mut running = state.0.lock().map_err(|e| e.to_string())?;
    match running.as_ref() {
        Some(r) if r.device == config.device => {
            r.live.control.set_calibration(config.calibration);
            r.live.control.wanted.store(config.active, Relaxed);
            r.live.control.transpose.store(config.transpose, Relaxed);
            r.live.control.set_volume(config.volume_db);
            r.live.control.replace(engine);
        }
        _ => {
            // Closed first, so the same device can be opened again
            *running = None;
            let d = config.device.clone();
            let options = live::Options {
                calibration: config.calibration,
                input: d.input,
                output: d.output,
                channel: d.channel,
                buffer: d.buffer.clamp(32, 2048),
            };
            let live = live::start(engine, &options)?;
            live.control.transpose.store(config.transpose, Relaxed);
            live.control.set_volume(config.volume_db);
            *running = Some(Running { live, device: config.device, route: None, together: false, level: 1.0 });
        }
    }
    if let Some(r) = running.as_mut() {
        r.route(&config.background, config.backing_db);
    }
    Ok(())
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
pub fn rig_volume(state: State<'_, Rig>, db: f32) {
    if let Some(c) = control(&state) {
        c.set_volume(db);
    }
}

#[tauri::command]
pub fn rig_backing(state: State<'_, Rig>, db: f32) {
    let Ok(mut running) = state.0.lock() else { return };
    let Some(r) = running.as_mut().filter(|r| r.together) else { return };
    r.level = gain(db);
    if let Some((_, route)) = &r.route {
        route.set_level(r.level);
    }
}

#[tauri::command]
pub fn rig_status(state: State<'_, Rig>) -> Status {
    match control(&state) {
        Some(c) => Status { running: true, active: c.wanted.load(Relaxed), errors: c.errors.load(Relaxed) },
        None => Status { running: false, active: 0, errors: 0 },
    }
}

#[tauri::command]
pub async fn rig_stop(state: State<'_, Rig>) -> Result<(), String> {
    *state.0.lock().map_err(|e| e.to_string())? = None;
    Ok(())
}

/// Stops the rig as the app quits.
pub fn release(app: &AppHandle) {
    if let Ok(mut running) = app.state::<Rig>().0.lock() {
        *running = None;
    }
}

/// Listens to the input for ten seconds with the output off.
#[tauri::command]
pub async fn rig_measure(state: State<'_, Rig>) -> Result<Level, String> {
    let c = control(&state).ok_or("Turn the rig on first")?;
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

#[derive(Serialize)]
pub struct Fit {
    semitones: i32,
    retune: Vec<(usize, i32)>,
}

#[tauri::command]
pub fn rig_fit(guitar: Vec<u8>, tab: Vec<u8>) -> Fit {
    let fit = rig::tuning::fit(&guitar, &tab);
    Fit { semitones: fit.semitones, retune: fit.retune }
}

/// A free name in `dir` for this capture: its own, or numbered when another file has it.
/// A kept capture's bytes, for a rig file, a pack or a song's folder.
#[tauri::command]
pub async fn rig_capture_read(app: AppHandle, name: String) -> Result<tauri::ipc::Response, String> {
    let file = Path::new(&name).file_name().ok_or("bad capture name")?;
    let data = std::fs::read(captures(&app)?.join(file)).map_err(|_| format!("The capture {name} is missing"))?;
    Ok(tauri::ipc::Response::new(data))
}

/// Keeps a capture that came in a rig file or a song. Returns the name it has here.
#[tauri::command]
pub async fn rig_capture_write(app: AppHandle, name: String, data: Vec<u8>) -> Result<String, String> {
    let file = Path::new(&name).file_name().and_then(|n| n.to_str()).filter(|n| n.ends_with(".nam")).ok_or("bad capture name")?;
    let dir = captures(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = place(&dir, file, &data);
    std::fs::write(dir.join(&name), data).map_err(|e| e.to_string())?;
    Ok(name)
}

fn place(dir: &Path, name: &str, data: &[u8]) -> String {
    let stem = name.strip_suffix(".nam").unwrap_or(name);
    let mut candidate = format!("{stem}.nam");
    for i in 2.. {
        match std::fs::read(dir.join(&candidate)) {
            Ok(there) if there != data => candidate = format!("{stem} ({i}).nam"),
            _ => break,
        }
    }
    candidate
}

/// Asks for a `.nam` file and keeps a copy of it. None when the person cancels.
#[tauri::command]
pub async fn rig_pick_capture(app: AppHandle) -> Result<Option<String>, String> {
    let Some(picked) = app.dialog().file().add_filter("Amp capture", &["nam"]).blocking_pick_file() else {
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
