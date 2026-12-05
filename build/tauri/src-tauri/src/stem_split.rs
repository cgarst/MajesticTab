//! Splits a recording into stems on the device, with the `separator` crate (htdemucs_6s on ONNX Runtime). The webview
//! decodes the audio, so the stems are on the same timeline the player uses, and sends it here as raw 44.1 kHz stereo
//! floats in chunks. The stems are read back the same way, a block at a time, and the webview writes them as AAC with the
//! system's encoder (src/audioSync/aacFile.js).
//! One split runs at a time. Windows x64 only for now (src/audioSync/stemSplit.js).
//!
//! The model runs in a helper process, the app started again with `--split-stems-worker`: ONNX Runtime can be set up only
//! once in a process, so a second split or the fall back to the processor needs a new one. It also gives the gigabytes
//! back when it ends, and running out of memory there does not take the app with it.

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use separator::engine::{Device, Ort};
use separator::{chunks, model, Error, NAMES};
use tauri::{AppHandle, Emitter, Manager};

const RATE: u64 = 44_100;
/// Bytes of one stereo sample frame of raw floats.
const FRAME: u64 = 8;
/// The most one read of a stem gives.
const MOST_FRAMES: u64 = 1 << 18;
const PROGRESS: &str = "stem-split-progress";
/// What a cancelled split fails with.
const CANCELLED: &str = "cancelled";
/// The argument that makes the app the helper process.
const WORKER: &str = "--split-stems-worker";

static RUNNING: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);
static HELPER: Mutex<Option<Child>> = Mutex::new(None);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    model_installed: bool,
    model_bytes: u64,
    running: bool,
}

#[derive(Clone, serde::Serialize)]
struct Progress {
    phase: &'static str,
    percent: usize,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stem {
    name: &'static str,
    /// The stem's loudness in dBFS (RMS), so a part the song does not have can be left out.
    level_db: f64,
}

#[derive(serde::Serialize)]
pub struct Outcome {
    device: &'static str,
    /// Sample frames in each stem.
    frames: u64,
    /// What every stem is multiplied by, the same for all, so that none of them clips and they still add up to the mix.
    gain: f32,
    stems: Vec<Stem>,
}

fn text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

fn work(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_cache_dir().map_err(text)?.join("stem-split"))
}

fn models(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_local_data_dir().map_err(text)?.join("stem-models"))
}

fn installed(dir: &Path) -> bool {
    fs::metadata(dir.join(model::MODEL.file)).is_ok_and(|m| m.len() == model::MODEL.size)
}

#[tauri::command]
pub fn stem_split_status(app: AppHandle) -> Result<Status, String> {
    Ok(Status { model_installed: installed(&models(&app)?), model_bytes: model::MODEL.size, running: RUNNING.load(Ordering::SeqCst) })
}

/// Makes room for a recording of `frames` sample frames.
#[tauri::command]
pub fn stem_split_begin(app: AppHandle, frames: u64) -> Result<(), String> {
    if RUNNING.load(Ordering::SeqCst) {
        return Err("Another song is being split".into());
    }
    CANCEL.store(false, Ordering::SeqCst);
    let dir = work(&app)?;
    let _ = fs::remove_dir_all(&dir); // what an earlier split left
    fs::create_dir_all(&dir).map_err(text)?;
    // The decoded song and six stems as raw floats
    let needed = frames * FRAME * 7;
    if let Ok(free) = fs4::available_space(&dir) {
        if free < needed {
            return Err(format!(
                "Not enough free disk space: splitting this song needs {:.1} GB and {:.1} GB is free",
                needed as f64 / 1e9,
                free as f64 / 1e9
            ));
        }
    }
    File::create(dir.join("mix.f32")).map_err(text)?;
    Ok(())
}

#[tauri::command]
pub fn stem_split_append(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("Expected raw audio".into()) };
    if CANCEL.load(Ordering::SeqCst) {
        return Err(CANCELLED.into());
    }
    let mut file = OpenOptions::new().append(true).open(work(&app)?.join("mix.f32")).map_err(text)?;
    file.write_all(bytes).map_err(text)
}

/// Splits what was sent. `cpu` keeps off the graphics card; without it the card is tried first and the processor takes
/// over if it cannot run the model.
#[tauri::command]
pub async fn stem_split_run(app: AppHandle, cpu: bool) -> Result<Outcome, String> {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Err("Another song is being split".into());
    }
    let result = tauri::async_runtime::spawn_blocking(move || run(&app, cpu)).await;
    RUNNING.store(false, Ordering::SeqCst);
    result.map_err(text)?.map_err(|error| match error {
        Error::Cancelled => CANCELLED.into(),
        other => other.to_string(),
    })
}

fn run(app: &AppHandle, cpu: bool) -> Result<Outcome, Error> {
    let dir = work(app).map_err(Error::Other)?;
    let models = models(app).map_err(Error::Other)?;
    let say = |phase: &'static str, percent: usize| {
        let _ = app.emit(PROGRESS, Progress { phase, percent });
    };
    let file = model::ensure(&model::MODEL, &models, &CANCEL, &mut |p| say("model", p))?;
    let mix = dir.join("mix.f32");

    let first = if cpu { Device::Cpu } else { Device::available()[0] };
    let separate = |device: Device| {
        let cache = models.join(format!("{}-cache", device.name()));
        separate_in_helper(device, &file, &dir, &cache, &say)
    };
    let (device, separated) = match separate(first) {
        Err(Error::Engine(why)) if first != Device::Cpu => {
            eprintln!("stem split: {} could not run ({why}), using the processor", first.name());
            (Device::Cpu, separate(Device::Cpu)?)
        }
        other => (first, other?),
    };
    let frames = fs::metadata(&mix)?.len() / FRAME;
    fs::remove_file(&mix)?;

    let gain = chunks::shared_gain(separated.peak);
    let stems = NAMES
        .iter()
        .zip(&separated.files)
        .map(|(name, raw)| {
            let level_db = level(raw, gain)?;
            fs::rename(raw, stem_file(&dir, name))?;
            Ok(Stem { name, level_db })
        })
        .collect::<Result<Vec<_>, Error>>()?;
    if CANCEL.load(Ordering::SeqCst) {
        return Err(Error::Cancelled);
    }
    Ok(Outcome { device: device.name(), frames, gain, stems })
}

fn stem_file(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}.stem"))
}

/// The loudness of a file of raw floats, in dBFS (RMS).
fn level(raw: &Path, gain: f32) -> Result<f64, Error> {
    let mut input = BufReader::new(File::open(raw)?);
    let mut bytes = vec![0u8; (FRAME as usize) << 14];
    let (mut energy, mut count) = (0.0f64, 0u64);
    loop {
        if CANCEL.load(Ordering::SeqCst) {
            return Err(Error::Cancelled);
        }
        let mut filled = 0;
        while filled < bytes.len() {
            match input.read(&mut bytes[filled..])? {
                0 => break,
                n => filled += n,
            }
        }
        if filled == 0 {
            break;
        }
        for b in bytes[..filled].chunks_exact(4) {
            let value = f64::from(f32::from_le_bytes([b[0], b[1], b[2], b[3]]) * gain);
            energy += value * value;
            count += 1;
        }
    }
    Ok(10.0 * (energy / count.max(1) as f64).max(1e-12).log10())
}

/// Up to `count` sample frames of a file of raw floats, from frame `from`.
fn block(raw: &Path, from: u64, count: u64) -> std::io::Result<Vec<u8>> {
    let mut file = File::open(raw)?;
    file.seek(SeekFrom::Start(from.saturating_mul(FRAME)))?;
    let mut bytes = Vec::new();
    file.take(count.min(MOST_FRAMES) * FRAME).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Runs the model in a helper process on one device, and passes on what it says. A helper that dies without a word
/// counts as the device failing.
fn separate_in_helper(
    device: Device,
    model: &Path,
    dir: &Path,
    cache: &Path,
    say: &dyn Fn(&'static str, usize),
) -> Result<chunks::Separated, Error> {
    say("prepare", 0);
    let mut child = Command::new(std::env::current_exe()?)
        .arg(WORKER)
        .arg(device.name())
        .args([model, dir, cache])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()?;
    let Some(output) = child.stdout.take() else { return Err(Error::Other("The splitter could not be heard".into())) };
    *HELPER.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
    // A cancel that came before the helper was there to be stopped
    if CANCEL.load(Ordering::SeqCst) {
        stop_helper();
    }
    let mut files = Vec::new();
    let mut ended = None;
    for line in BufReader::new(output).lines() {
        let Ok(line) = line else { break };
        let (word, rest) = line.split_once(' ').unwrap_or((&line, ""));
        match word {
            "split" => say("split", rest.parse().unwrap_or(0)),
            "file" => files.push(PathBuf::from(rest)),
            "done" => ended = Some(rest.parse().map_err(|_| Error::Other("The splitter's answer could not be read".into()))),
            "engine" => ended = Some(Err(Error::Engine(rest.into()))),
            "error" => ended = Some(Err(Error::Other(rest.into()))),
            _ => {}
        }
    }
    if let Some(mut child) = HELPER.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = child.wait();
    }
    if CANCEL.load(Ordering::SeqCst) {
        return Err(Error::Cancelled);
    }
    match ended {
        Some(Ok(peak)) if files.len() == NAMES.len() => Ok(chunks::Separated { files, peak }),
        Some(Err(error)) => Err(error),
        _ => Err(Error::Engine("The splitter stopped before it was done; the computer may have run out of memory".into())),
    }
}

fn stop_helper() {
    if let Some(child) = HELPER.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        let _ = child.kill();
    }
}

/// Call first thing in the app: when it was started as the helper, it does that work and exits.
pub fn run_helper_if_asked() {
    let mut args = std::env::args_os().skip(1);
    if args.next().is_none_or(|first| first != WORKER) {
        return;
    }
    let rest: Vec<_> = args.collect();
    let [device, model, dir, cache] = rest.as_slice() else { std::process::exit(2) };
    // Nothing left to tell means the app is gone, and so is the reason to go on
    let say = |line: String| {
        let mut out = std::io::stdout();
        if writeln!(out, "{}", line.replace(['\r', '\n'], " ")).and_then(|()| out.flush()).is_err() {
            std::process::exit(1);
        }
    };
    let split = || -> Result<chunks::Separated, Error> {
        let device = Device::available()
            .into_iter()
            .find(|d| device == d.name())
            .ok_or_else(|| Error::Engine("This build cannot use that device".into()))?;
        let mut engine = Ort::new(Path::new(model), device, 0, Path::new(cache)).map_err(Error::Engine)?;
        say("split 0".into());
        let mut shown = 0;
        let dir = Path::new(dir);
        // The app cancels by ending this process
        chunks::separate(&mut engine, &dir.join("mix.f32"), dir, &AtomicBool::new(false), &mut |percent| {
            if percent != shown {
                shown = percent;
                say(format!("split {percent}"));
            }
        })
    };
    match split() {
        Ok(separated) => {
            for file in &separated.files {
                say(format!("file {}", file.display()));
            }
            say(format!("done {}", separated.peak));
        }
        Err(Error::Engine(why)) => say(format!("engine {why}")),
        Err(other) => say(format!("error {other}")),
    }
    std::process::exit(0);
}

/// A block of one finished stem, as raw interleaved stereo floats, before the gain.
#[tauri::command]
pub fn stem_split_read(app: AppHandle, name: String, from: u64, count: u64) -> Result<tauri::ipc::Response, String> {
    if !NAMES.contains(&name.as_str()) {
        return Err("There is no such stem".into());
    }
    block(&stem_file(&work(&app)?, &name), from, count).map(tauri::ipc::Response::new).map_err(text)
}

#[tauri::command]
pub fn stem_split_cancel() {
    CANCEL.store(true, Ordering::SeqCst);
    stop_helper();
}

/// Removes the temporary files of a split that is over.
#[tauri::command]
pub fn stem_split_end(app: AppHandle) -> Result<(), String> {
    if RUNNING.load(Ordering::SeqCst) {
        return Ok(());
    }
    let _ = fs::remove_dir_all(work(&app)?);
    Ok(())
}

#[tauri::command]
pub fn stem_split_remove_model(app: AppHandle) -> Result<(), String> {
    if RUNNING.load(Ordering::SeqCst) {
        return Err("A song is being split".into());
    }
    match fs::remove_dir_all(models(&app)?) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(text(error)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measures_a_stem_and_reads_it_in_blocks() {
        let raw = std::env::temp_dir().join(format!("majestictab-stem-{}", std::process::id()));
        let bytes: Vec<u8> = (0..RATE * 2).flat_map(|i| (0.5 * (i as f32 * 0.03).sin()).to_le_bytes()).collect();
        fs::write(&raw, &bytes).unwrap();
        let loud = level(&raw, 1.0).unwrap();
        let halved = level(&raw, 0.5).unwrap();
        let middle = block(&raw, 10, 4).unwrap();
        let end = block(&raw, RATE - 3, 100).unwrap();
        let past = block(&raw, RATE * 2, 100).unwrap();
        let _ = fs::remove_file(&raw);
        assert!((loud + 9.0).abs() < 0.2, "{loud}");
        assert!((loud - halved - 6.02).abs() < 0.01, "{halved}");
        assert_eq!(middle, bytes[80..112]);
        assert_eq!(end.len(), 3 * 8);
        assert!(past.is_empty());
    }
}
