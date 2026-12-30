//! The guitar rig (rig/): live guitar through amp captures and pedals, on Linux only so far. The page holds the
//! settings (src/rig/rig.js) and sends them whole; captures are copied into the app's data folder and named by file.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rig::calibration::{Measured, measure};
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
}

struct Running {
    live: live::Live,
    device: Device,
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
            *running = Some(Running { live, device: config.device });
        }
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

/// Listens to the input for ten seconds with the output off.
#[tauri::command]
pub async fn rig_measure(state: State<'_, Rig>) -> Result<Level, String> {
    let c = control(&state).ok_or("Start the rig first")?;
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
