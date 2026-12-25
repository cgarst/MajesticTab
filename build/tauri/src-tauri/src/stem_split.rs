//! Splits a recording into stems on the device, with the `separator` crate (htdemucs_6s on ONNX Runtime). The webview
//! decodes the audio, so the stems are on the same timeline the player uses, and sends it here as raw 44.1 kHz stereo
//! floats in chunks. The stems are read back the same way, a block at a time, and the webview writes them as AAC with the
//! system's encoder (src/audioSync/aacFile.js).
//! One split runs at a time. Windows x64, macOS on Apple silicon, iOS, and Android arm64 and x86_64 (`stem_split` in build.rs).
//!
//! The model runs in a process of its own: ONNX Runtime can be set up only once in a process, so a second split or the
//! fall back to the processor needs a new one. It also gives the gigabytes back when it ends, and running out of memory
//! there does not take the app with it. On a computer that process is the app started again with
//! `--split-stems-worker`, which answers on its standard output. On Android it is a service of the app in its own
//! process (android-StemService.kt), which calls back into this library and answers in a file. iOS allows no second
//! process, so there the model runs in the app, with a background task that lets it go on when the app is left
//! (stem_split_ios.rs).

use std::borrow::Cow;
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use base64::Engine as _;
use separator::engine::{self, Device, Ort};
use separator::{chunks, model, Error, NAMES};
use tauri::{AppHandle, Emitter, Manager};

#[cfg(test)]
const RATE: u64 = 44_100;
/// Bytes of one stereo sample frame of raw floats.
const FRAME: u64 = 8;
/// The most one read of a stem gives.
const MOST_FRAMES: u64 = 1 << 18;
const PROGRESS: &str = "stem-split-progress";
/// What a cancelled split fails with.
const CANCELLED: &str = "cancelled";
/// Free memory below which an Android device is warned that a split may fail. The model peaked at 2.3 GB on a processor
/// (measured on iOS); the split has a process of its own, so running out ends that and not the app.
#[cfg(target_os = "android")]
const LOW_MEMORY: u64 = 3_000_000_000;

/// The model is in the Android package (the F-Droid channel): StemService copies it out, and nothing is downloaded.
const BUNDLED: bool = cfg!(all(feature = "bundled-model", target_os = "android"));

static RUNNING: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    model_installed: bool,
    model_bytes: u64,
    /// The name of a model file the person supplied, used in place of the app's own.
    custom_model: Option<String>,
    /// The model came with the app, so there is nothing to download or remove.
    bundled: bool,
    running: bool,
    /// Little memory is free just now, so a split may fail. It is still offered.
    low_memory: bool,
    /// The device's memory in bytes as the system counts it (a little under what it was sold with), where it says.
    total_memory: Option<u64>,
    /// What can run the model beside the processor: "card" (a graphics card, which can be kept off), "apple" (the Mac's
    /// own chip, through Core ML), "phone" (the same on an iPhone or iPad) or "none".
    graphics: &'static str,
    /// The split goes on when the app is left (iOS 26 and newer; Android has its own service for that).
    background: bool,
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
    let custom_model = model::custom(&models(&app)?).map(|(_, name)| name);
    Ok(Status {
        model_installed: custom_model.is_some() || BUNDLED || installed(&models(&app)?),
        custom_model,
        bundled: BUNDLED,
        model_bytes: model::MODEL.size,
        running: RUNNING.load(Ordering::SeqCst),
        low_memory: low_memory(),
        total_memory: total_memory(),
        graphics: match Device::gpu() {
            Some(Device::WebGpu) => "card",
            Some(Device::CoreMl) if cfg!(target_os = "ios") => "phone",
            Some(Device::CoreMl) => "apple",
            _ => "none",
        },
        #[cfg(target_os = "ios")]
        background: ios::can_go_on(),
        #[cfg(not(target_os = "ios"))]
        background: false,
    })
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

/// The bytes of a piece the page sent.
fn sent<'a>(request: &'a tauri::ipc::Request<'_>) -> Result<Cow<'a, [u8]>, String> {
    // Android's webview cannot send bytes as they are, so there they come as base64 text
    Ok(match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => Cow::Borrowed(bytes.as_slice()),
        tauri::ipc::InvokeBody::Json(body) => {
            let encoded = body.get("base64").and_then(|v| v.as_str()).ok_or("Expected bytes")?;
            Cow::Owned(base64::engine::general_purpose::STANDARD.decode(encoded).map_err(text)?)
        }
    })
}

#[tauri::command]
pub fn stem_split_append(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let bytes = sent(&request)?;
    if CANCEL.load(Ordering::SeqCst) {
        return Err(CANCELLED.into());
    }
    let mut file = OpenOptions::new().append(true).open(work(&app)?.join("mix.f32")).map_err(text)?;
    file.write_all(&bytes).map_err(self::text)
}

/// Splits what was sent. `cpu` keeps off the graphics card; without it the card is tried first and the processor takes
/// over if it cannot run the model. `name` is the recording's, for what iOS shows while the app is left.
#[tauri::command]
pub async fn stem_split_run(app: AppHandle, cpu: bool, name: Option<String>) -> Result<Outcome, String> {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Err("Another song is being split".into());
    }
    #[cfg(target_os = "ios")]
    let task = ios::BackgroundTask::start(&app, name.unwrap_or_default());
    #[cfg(not(target_os = "ios"))]
    let _ = name;
    let result = tauri::async_runtime::spawn_blocking(move || run(&app, cpu)).await;
    RUNNING.store(false, Ordering::SeqCst);
    #[cfg(target_os = "ios")]
    if task.end(matches!(result, Ok(Ok(_)))) {
        return Err("iOS stopped the split".into());
    }
    result.map_err(text)?.map_err(|error| match error {
        Error::Cancelled => CANCELLED.into(),
        other => other.to_string(),
    })
}

fn run(app: &AppHandle, cpu: bool) -> Result<Outcome, Error> {
    let dir = work(app).map_err(Error::Other)?;
    let models = models(app).map_err(Error::Other)?;
    let say = |phase: &'static str, percent: usize| {
        #[cfg(target_os = "ios")]
        ios::progress(phase, percent);
        #[cfg(target_os = "ios")]
        if percent % 5 == 0 {
            ios::log(&format!("{phase} {percent}%"));
        }
        let _ = app.emit(PROGRESS, Progress { phase, percent });
    };
    // Kept per model, so a new model does not meet what was compiled for the old one
    let (file, key) = match model::custom(&models) {
        Some((file, _)) => {
            let key = model::digest(&file)?;
            (file, key)
        }
        None if BUNDLED => (models.join(model::MODEL.file), model::MODEL.sha256.into()),
        None => (model::ensure(&model::MODEL, &models, &CANCEL, &mut |p| say("model", p))?, model::MODEL.sha256.into()),
    };
    let mix = dir.join("mix.f32");

    let first = if cpu { Device::Cpu } else { Device::available()[0] };
    let separate = |device: Device| {
        let cache = models.join(format!("{}-cache", device.name())).join(&key[..16]);
        host::separate(app, device, &file, &dir, &cache, &say)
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

/// What the process that runs the model has said so far.
#[derive(Default)]
struct Heard {
    files: Vec<PathBuf>,
    ended: Option<Result<f32, Error>>,
}

impl Heard {
    fn line(&mut self, line: &str, say: &dyn Fn(&'static str, usize)) {
        let (word, rest) = line.split_once(' ').unwrap_or((line, ""));
        match word {
            "split" => say("split", rest.parse().unwrap_or(0)),
            "file" => self.files.push(PathBuf::from(rest)),
            "done" => self.ended = Some(rest.parse().map_err(|_| Error::Other("The splitter's answer could not be read".into()))),
            "engine" => self.ended = Some(Err(Error::Engine(rest.into()))),
            "error" => self.ended = Some(Err(Error::Other(rest.into()))),
            _ => {}
        }
    }

    /// The outcome, once the process is done with. One that ended without a word counts as the device failing.
    fn outcome(self) -> Result<chunks::Separated, Error> {
        if CANCEL.load(Ordering::SeqCst) {
            return Err(Error::Cancelled);
        }
        match self.ended {
            Some(Ok(peak)) if self.files.len() == NAMES.len() => Ok(chunks::Separated { files: self.files, peak }),
            Some(Err(error)) => Err(error),
            _ => Err(Error::Engine("The splitter stopped before it was done; the device may have run out of memory".into())),
        }
    }
}

/// The work of the process that runs the model: splits `dir`/mix.f32 on one device and tells how it goes, a line at a time.
fn work_here(device: &str, model: &Path, dir: &Path, cache: &Path, cancel: &AtomicBool, say: &dyn Fn(&str)) {
    let split = || -> Result<chunks::Separated, Error> {
        let device = Device::available()
            .into_iter()
            .find(|d| device == d.name())
            .ok_or_else(|| Error::Engine("This build cannot use that device".into()))?;
        let mut engine = Ort::new(model, device, 0, cache).map_err(Error::Engine)?;
        say("split 0");
        let mut shown = 0;
        chunks::separate(&mut engine, &dir.join("mix.f32"), dir, cancel, &mut |percent| {
            if percent != shown {
                shown = percent;
                say(&format!("split {percent}"));
            }
        })
    };
    match split() {
        Ok(separated) => {
            for file in &separated.files {
                say(&format!("file {}", file.display()));
            }
            say(&format!("done {}", separated.peak));
        }
        Err(Error::Engine(why)) => say(&format!("engine {why}")),
        Err(other) => say(&format!("error {other}")),
    }
}

fn one_line(line: &str) -> String {
    line.replace(['\r', '\n'], " ")
}

/// The process that runs the model on a computer: this app, started again.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod host {
    use std::io::{BufRead, BufReader, Write};
    use std::path::Path;
    use std::process::{Child, Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    use separator::engine::Device;
    use separator::{chunks, Error};

    use super::{one_line, work_here, Heard, CANCEL};

    /// The argument that makes the app the helper process.
    const WORKER: &str = "--split-stems-worker";

    static HELPER: Mutex<Option<Child>> = Mutex::new(None);

    pub fn separate(
        _app: &tauri::AppHandle,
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
            stop();
        }
        let mut heard = Heard::default();
        for line in BufReader::new(output).lines() {
            let Ok(line) = line else { break };
            heard.line(&line, say);
        }
        if let Some(mut child) = HELPER.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = child.wait();
        }
        heard.outcome()
    }

    pub fn stop() {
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
        let say = |line: &str| {
            let mut out = std::io::stdout();
            if writeln!(out, "{}", one_line(line)).and_then(|()| out.flush()).is_err() {
                std::process::exit(1);
            }
        };
        // The app cancels by ending this process
        work_here(&device.to_string_lossy(), Path::new(model), Path::new(dir), Path::new(cache), &AtomicBool::new(false), &say);
        std::process::exit(0);
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub use host::run_helper_if_asked;

#[cfg(target_os = "ios")]
#[path = "stem_split_ios.rs"]
mod ios;

/// A line in the iOS log file (see stem_split_ios.rs).
#[cfg(target_os = "ios")]
pub fn ios_log(line: &str) {
    ios::log(line);
}

/// iOS runs the model in the app itself.
#[cfg(target_os = "ios")]
mod host {
    use std::cell::RefCell;
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use std::path::Path;

    use separator::engine::Device;
    use separator::{chunks, Error};

    use super::{ios, work_here, Heard, CANCEL};

    pub fn separate(
        _app: &tauri::AppHandle,
        device: Device,
        model: &Path,
        dir: &Path,
        cache: &Path,
        say: &dyn Fn(&'static str, usize),
    ) -> Result<chunks::Separated, Error> {
        say("prepare", 0);
        let heard = RefCell::new(Heard::default());
        let hear = |line: &str| heard.borrow_mut().line(line, say);
        catch_unwind(AssertUnwindSafe(|| work_here(device.name(), model, dir, cache, &CANCEL, &hear)))
            .map_err(|_| Error::Other("The splitter crashed".into()))?;
        heard.into_inner().outcome()
    }

    /// The model looks at the cancel flag between segments.
    pub fn stop() {}
}

/// The process that runs the model on Android: StemService, bound by the activity while a split runs. It writes what it
/// has to say into a file, its process id first, and is ended by being let go.
#[cfg(target_os = "android")]
mod host {
    use std::fs::{self, File, OpenOptions};
    use std::io::{Read, Write};
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::thread::sleep;
    use std::time::{Duration, Instant};

    use jni::objects::{JObject, JString, JValue};
    use jni::JNIEnv;
    use separator::engine::Device;
    use separator::{chunks, Error};
    use tauri::{AppHandle, Manager};

    use super::{one_line, work_here, Heard, CANCEL};

    const POLL: Duration = Duration::from_millis(250);
    /// How long the service gets to say that it is there.
    const START: Duration = Duration::from_secs(60);

    pub fn separate(
        app: &AppHandle,
        device: Device,
        model: &Path,
        dir: &Path,
        cache: &Path,
        say: &dyn Fn(&'static str, usize),
    ) -> Result<chunks::Separated, Error> {
        say("prepare", 0);
        let file = dir.join("heard.txt");
        File::create(&file)?;
        let args = [device.name().into(), path(model), path(dir), path(cache), path(&file)];
        call(app, "startSplit", args.to_vec())?;
        let result = listen(&file, say);
        let ended = call(app, "stopSplit", Vec::new());
        let heard = result?;
        ended?;
        heard.outcome()
    }

    /// The loop that waits for the service sees a cancel by itself.
    pub fn stop() {}

    fn path(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    fn listen(file: &Path, say: &dyn Fn(&'static str, usize)) -> Result<Heard, Error> {
        let mut input = File::open(file)?;
        let mut pending = Vec::new();
        let mut heard = Heard::default();
        let mut pid: Option<u32> = None;
        let mut gone = false;
        let started = Instant::now();
        loop {
            // The activity appends "died" when the system tells it the service's process is gone, so it is read after
            // everything the process wrote before it ended
            input.read_to_end(&mut pending)?;
            while let Some(end) = pending.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = pending.drain(..=end).collect();
                let line = String::from_utf8_lossy(&line[..end]).into_owned();
                if line == "died" {
                    gone = true;
                    continue;
                }
                match line.strip_prefix("pid ") {
                    Some(number) => pid = number.parse().ok(),
                    None => heard.line(&line, say),
                }
            }
            let silent = pid.is_none() && started.elapsed() > START;
            let cancelled = CANCEL.load(Ordering::SeqCst);
            if heard.ended.is_some() || gone || silent || cancelled {
                eprintln!("stem split: listening ends, ended {} gone {gone} silent {silent} cancelled {cancelled} pid {pid:?}", heard.ended.is_some());
                return Ok(heard);
            }
            sleep(POLL);
        }
    }

    /// Calls a method of the activity that takes strings, on the thread it wants.
    fn call(app: &AppHandle, method: &'static str, args: Vec<String>) -> Result<(), Error> {
        let failed = || Error::Other("The splitter could not be started".into());
        let window = app.get_webview_window("main").ok_or_else(failed)?;
        let (done, wait) = mpsc::channel();
        window
            .with_webview(move |webview| {
                webview.jni_handle().exec(move |env, activity, _| {
                    let result = invoke(env, activity, method, &args);
                    if result.is_err() {
                        let _ = env.exception_describe();
                        let _ = env.exception_clear();
                    }
                    let _ = done.send(result.is_ok());
                });
            })
            .map_err(|_| failed())?;
        match wait.recv_timeout(START) {
            Ok(true) => Ok(()),
            _ => Err(failed()),
        }
    }

    fn invoke(env: &mut JNIEnv, activity: &JObject, method: &str, args: &[String]) -> jni::errors::Result<()> {
        let strings = args.iter().map(|a| env.new_string(a)).collect::<jni::errors::Result<Vec<_>>>()?;
        let values: Vec<JValue> = strings.iter().map(|s| JValue::Object(s)).collect();
        let signature = format!("({})V", "Ljava/lang/String;".repeat(args.len()));
        env.call_method(activity, method, signature, &values)?;
        Ok(())
    }

    /// StemService's `split`: runs in the service's own process.
    #[unsafe(no_mangle)]
    pub extern "system" fn Java_net_zathu_majestictab_StemService_split(
        mut env: JNIEnv,
        _service: JObject,
        device: JString,
        model: JString,
        dir: JString,
        cache: JString,
        file: JString,
    ) {
        let mut text = |s: &JString| env.get_string(s).map(String::from).unwrap_or_default();
        let (device, model, dir, cache, file) = (text(&device), text(&model), text(&dir), text(&cache), text(&file));
        // A file with something in it belongs to a process that died at this split: Android starts a service that is
        // still wanted again, and that must not run the split a second time
        if fs::metadata(&file).map_or(true, |m| m.len() > 0) {
            return;
        }
        let Ok(out) = OpenOptions::new().append(true).open(&file) else { return };
        let say = |line: &str| {
            let _ = writeln!(&out, "{}", one_line(line));
        };
        say(&format!("pid {}", std::process::id()));
        let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // The app cancels by ending this process
            work_here(&device, Path::new(&model), Path::new(&dir), Path::new(&cache), &AtomicBool::new(false), &say);
        }));
        if ran.is_err() {
            say("error The splitter crashed");
        }
    }
}

/// Asked before a split, to warn and never to refuse.
fn low_memory() -> bool {
    #[cfg(target_os = "android")]
    return available_memory().is_some_and(|bytes| bytes < LOW_MEMORY);
    #[cfg(target_os = "ios")]
    return !ios::enough_memory(Device::CoreMl);
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    false
}

#[cfg(any(target_os = "android", target_os = "linux"))]
fn total_memory() -> Option<u64> {
    meminfo("MemTotal:")
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn total_memory() -> Option<u64> {
    extern "C" {
        fn sysctlbyname(name: *const u8, old: *mut u64, size: *mut usize, new: *const u8, new_size: usize) -> i32;
    }
    let (mut bytes, mut size) = (0u64, std::mem::size_of::<u64>());
    // SAFETY: a NUL-terminated name, and a buffer of the size given
    let done = unsafe { sysctlbyname(b"hw.memsize\0".as_ptr(), &mut bytes, &mut size, std::ptr::null(), 0) };
    (done == 0 && bytes > 0).then_some(bytes)
}

#[cfg(target_os = "windows")]
fn total_memory() -> Option<u64> {
    #[repr(C)]
    struct MemoryStatus {
        length: u32,
        load: u32,
        total_physical: u64,
        rest: [u64; 6],
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(status: *mut MemoryStatus) -> i32;
    }
    let mut status = MemoryStatus { length: std::mem::size_of::<MemoryStatus>() as u32, load: 0, total_physical: 0, rest: [0; 6] };
    // SAFETY: the structure the call fills, with its own size set
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0).then_some(status.total_physical)
}

/// What the system could give a new process now, counting what it can take back from caches.
#[cfg(target_os = "android")]
fn available_memory() -> Option<u64> {
    meminfo("MemAvailable:")
}

/// One line of /proc/meminfo, in bytes.
#[cfg(any(target_os = "android", target_os = "linux"))]
fn meminfo(name: &str) -> Option<u64> {
    let info = fs::read_to_string("/proc/meminfo").ok()?;
    let line = info.lines().find_map(|l| l.strip_prefix(name))?;
    line.split_whitespace().next()?.parse::<u64>().ok().map(|kib| kib * 1024)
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
    host::stop();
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

/// A note from the page about how a split is going, for the log file on iOS (stem_split_ios.rs); nothing elsewhere.
#[tauri::command]
pub fn stem_split_note(note: String) {
    #[cfg(target_os = "ios")]
    ios::log(&format!("page: {note} (free {} MB)", ios::free_megabytes()));
    #[cfg(not(target_os = "ios"))]
    let _ = note;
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

/// The most a supplied model may be: several times the size of the app's own.
const MOST_MODEL: u64 = 512 << 20;
const IMPORT: &str = "import.part";

/// Starts taking a model file the person chose, sent in pieces.
#[tauri::command]
pub fn stem_split_model_begin(app: AppHandle) -> Result<(), String> {
    if RUNNING.load(Ordering::SeqCst) {
        return Err("A song is being split".into());
    }
    let dir = models(&app)?;
    fs::create_dir_all(&dir).map_err(text)?;
    File::create(dir.join(IMPORT)).map(drop).map_err(text)
}

#[tauri::command]
pub fn stem_split_model_append(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let bytes = sent(&request)?;
    let mut file = OpenOptions::new().append(true).open(models(&app)?.join(IMPORT)).map_err(text)?;
    if file.metadata().map_err(text)?.len() + bytes.len() as u64 > MOST_MODEL {
        return Err("The file is too large".into());
    }
    file.write_all(&bytes).map_err(text)
}

/// Checks what was sent and uses it from now on. `name` is the file's.
#[tauri::command]
pub async fn stem_split_model_finish(app: AppHandle, name: String) -> Result<(), String> {
    let dir = models(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let part = dir.join(IMPORT);
        let kept = engine::check(&part)
            .map_err(|why| {
                eprintln!("stem split: the model file {name} was refused: {why}");
                "This isn't a compatible htdemucs_6s file.".into()
            })
            .and_then(|()| model::keep(&model::MODEL, &part, &dir, &name).map_err(text));
        let _ = fs::remove_file(&part);
        kept
    })
    .await
    .map_err(text)?
}

/// Goes back to the app's own model.
#[tauri::command]
pub fn stem_split_default_model(app: AppHandle) -> Result<(), String> {
    if RUNNING.load(Ordering::SeqCst) {
        return Err("A song is being split".into());
    }
    model::forget_custom(&models(&app)?).map_err(text)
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
