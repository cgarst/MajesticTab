//! Splitting recordings into stems, for browsers.
//!
//! A browser asks (`split_run`); the server queues it, one song at a time, decodes the recording with FFmpeg, splits it with
//! the `separator` crate and writes the stems as AAC, again with FFmpeg, into a holding folder under /config. It writes
//! nothing into the library: the next browser claims the result, adds it with the app's own writer and says it is done
//! (src/bulkStems/serverSplit.js), so only one thing writes stems.json.
//!
//!   - A job leaves a complete set in the holding folder or nothing: it is made in a work folder and renamed.
//!   - The queue is kept in /config and goes on after a restart.
//!   - The model runs in a process of its own (`--split-worker`), so its memory comes back and running out of it does not
//!     take the server down.
//!   - A graphics card that was passed into the container runs the model; the processor takes over if it cannot.
//!   - Results nobody claimed are removed after KEEP, and results whose recording is gone.
//!   - A result is claimed by one browser at a time, for CLAIM.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use separator::engine::{Device, Ort};
use separator::{chunks, model, Error, NAMES};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use web_core::host::{new_token, resolve, Endpoint, Reply, MAX_PIECE};

/// The argument that makes the server the model's process.
pub const WORKER: &str = "--split-worker";
const RATE: u64 = 44_100;
/// Bytes of one stereo sample frame of raw floats.
const FRAME: u64 = 8;
/// What the model has been measured to need, with room to spare (2.2 GB for a four minute song on the processor).
const LEAST_MEMORY: u64 = 3_000_000_000;
/// The longest recording taken: an hour.
const MOST_SECONDS: u64 = 3600;
const KEEP: Duration = Duration::from_secs(14 * 24 * 3600);
const CLAIM: Duration = Duration::from_secs(600);
const MOST_QUEUED: usize = 5000;
const MOST_UPLOAD: u64 = 500 * 1024 * 1024;
const CANCELLED: &str = "cancelled";
/// The kinds of file a recording may be, as FFmpeg names them: not the ones that open further files.
const FORMATS: &str = "mp3,mov,aac,flac,wav,w64,ogg,matroska,aiff,asf,caf";

/// A song to split, as the browser names it. All but `id` and the source are the browser's own, handed back with the result.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    #[serde(default)]
    job: String,
    /// The song's id in the library.
    id: String,
    mix_audio_id: String,
    /// The recording's file name.
    name: String,
    /// The recording ("/library/..."), when it is a file of the library.
    #[serde(default)]
    path: Option<String>,
    /// Else audio the browser sent (`split_upload`), as out of a Guitar Pro file.
    #[serde(default)]
    upload: Option<String>,
    /// The library file the audio comes from: the recording, or the tab that holds it. A result goes when it does.
    origin: String,
    /// What the browser needs again when it adds the stems (sync points, the tab).
    #[serde(default)]
    extra: Value,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    source: String,
    level_db: f64,
    bytes: u64,
}

/// A finished set, waiting in results/<job>/ with its parts.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Done {
    #[serde(flatten)]
    job: Job,
    frames: u64,
    made: u64,
    parts: Vec<Part>,
}

#[derive(Clone, Serialize)]
struct Item {
    state: &'static str,
    phase: &'static str,
    percent: usize,
    overall: usize,
    #[serde(skip_serializing_if = "String::is_empty")]
    message: String,
}

impl Item {
    fn new(state: &'static str) -> Item {
        Item { state, phase: "", percent: 0, overall: 0, message: String::new() }
    }
}

#[derive(Default)]
struct State {
    queue: VecDeque<Job>,
    current: Option<Job>,
    /// By song id, for the page: what became of each song of this run.
    items: BTreeMap<String, Item>,
    /// Results being added: job, the browser that has it and until when.
    claims: HashMap<String, (String, Instant)>,
    error: String,
}

struct Shared {
    library: PathBuf,
    /// /config/split
    dir: PathBuf,
    models: PathBuf,
    state: Mutex<State>,
    wake: Condvar,
    /// Stops the song being split.
    cancel: AtomicBool,
    /// The process of that song: the model's, or FFmpeg's.
    child: Mutex<Option<Child>>,
}

pub struct Splits(Arc<Shared>);

pub fn endpoint(name: &str) -> Option<Endpoint> {
    let (post, writes) = match name {
        "split" | "split_results" | "split_file" => (false, false),
        "split_run" | "split_upload" | "split_claim" | "split_done" => (true, true),
        _ => return None,
    };
    Some(Endpoint { post, writes })
}

fn text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

/// The graphics card to split on: only when the container was given one (compose.gpu.yml, compose.nvidia.yml). Without
/// that check a driver that draws on the processor could be picked, which is slower than asking for the processor.
fn card() -> Option<Device> {
    let opens = |path: PathBuf| OpenOptions::new().read(true).write(true).open(path).is_ok();
    let render = fs::read_dir("/dev/dri").ok().is_some_and(|entries| {
        entries.flatten().any(|e| e.file_name().to_string_lossy().starts_with("renderD") && opens(e.path()))
    });
    // Under WSL2, as with Docker Desktop on Windows, ROCm reaches the card through /dev/dxg alone
    let wsl = cfg!(feature = "rocm") && opens("/dev/dxg".into());
    Device::gpu().filter(|_| render || wsl || opens("/dev/nvidiactl".into()))
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// A name the server made: nothing else is used as part of a path.
fn token(name: &str) -> Result<&str, String> {
    if (8..=64).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(name)
    } else {
        Err("Not an id".into())
    }
}

/// How far the whole of a split is, as the app shows it (src/audioSync/stemSplit.js, progressReporter).
fn overall(phase: &str, percent: usize, downloaded: bool) -> usize {
    let from = if downloaded { 15 } else { 5 };
    let p = percent.min(100);
    match phase {
        "read" => p * 5 / 100,
        "model" => 5 + p / 10,
        "prepare" => from,
        "split" => from + p * (85 - from) / 100,
        "encode" => 85 + p * 13 / 100,
        _ => p,
    }
}

impl Splits {
    pub fn start(library: &Path, config: &Path) -> Result<Splits, String> {
        let library = library.canonicalize().map_err(|e| format!("The library folder is not available: {e}"))?;
        let dir = config.join("split");
        // Whatever a split that was stopped left
        let _ = fs::remove_dir_all(dir.join("work"));
        for sub in ["work", "results", "uploads"] {
            fs::create_dir_all(dir.join(sub)).map_err(text)?;
        }
        let queue: VecDeque<Job> = fs::read(dir.join("queue.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let items = queue.iter().map(|j| (j.id.clone(), Item::new("queued"))).collect();
        let shared = Arc::new(Shared {
            library,
            models: config.join("models"),
            dir,
            state: Mutex::new(State { queue, items, ..State::default() }),
            wake: Condvar::new(),
            cancel: AtomicBool::new(false),
            child: Mutex::new(None),
        });
        let worker = shared.clone();
        std::thread::spawn(move || worker.run());
        Ok(Splits(shared))
    }

    pub fn call(&self, name: &str, params: &HashMap<String, String>, body: Vec<u8>) -> Reply {
        let shared = &self.0;
        let answer = match name {
            "split" => Ok(Reply::Json(shared.said())),
            "split_run" => shared.ask(&body).map(|()| Reply::Json(Value::Null)),
            "split_upload" => shared.upload(params, &body).map(|()| Reply::Json(Value::Null)),
            "split_results" => Ok(Reply::Json(json!(shared.results()))),
            "split_claim" => shared.claim(&body).map(|ok| Reply::Json(json!({ "claimed": ok }))),
            "split_file" => shared.file(params).map(Reply::Bytes),
            "split_done" => shared.done(&body).map(|()| Reply::Json(Value::Null)),
            _ => Err("Unknown call".into()),
        };
        answer.unwrap_or_else(|e| Reply::Error(400, e))
    }
}

impl Shared {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn save_queue(&self, state: &State) {
        // The song being split is still to do until it is done
        let all: Vec<&Job> = state.current.iter().chain(&state.queue).collect();
        let part = self.dir.join("queue.json.part");
        if let Err(e) = serde_json::to_vec(&all).map_err(text).and_then(|b| fs::write(&part, b).and_then(|()| fs::rename(&part, self.dir.join("queue.json"))).map_err(text)) {
            eprintln!("split: the queue was not saved: {e}");
        }
    }

    /// The shape of the desktop app's answer (bulkStemsTool.js, splitHostState), so a browser shows both the same way.
    fn said(&self) -> Value {
        let state = self.state();
        let position = |id: &str| state.queue.iter().position(|j| j.id == id).map_or(-1, |i| i as i64 + 1);
        let items: Vec<Value> = state
            .items
            .iter()
            .map(|(id, item)| {
                let mut value = json!(item);
                value["position"] = json!(position(id));
                json!([id, value])
            })
            .collect();
        let custom = model::custom(&self.models).map(|(_, name)| name);
        let installed = custom.is_some() || fs::metadata(self.models.join(model::MODEL.file)).is_ok_and(|m| m.len() == model::MODEL.size);
        json!({
            "info": { "modelInstalled": installed, "customModel": custom, "modelBytes": model::MODEL.size, "bundled": false, "running": state.current.is_some(), "graphics": if card().is_some() { "card" } else { "none" }, "background": false, "server": true },
            "run": {
                "running": state.current.is_some() || !state.queue.is_empty(),
                "current": state.current.as_ref().map(|j| &j.id),
                "total": state.items.len(),
                "error": state.error,
                "items": items,
            },
        })
    }

    /// `{ songs: [Job] }` to split, or `{ stop: true }`.
    fn ask(&self, body: &[u8]) -> Result<(), String> {
        #[derive(Deserialize)]
        struct Ask {
            #[serde(default)]
            songs: Vec<Job>,
            #[serde(default)]
            stop: bool,
        }
        let ask: Ask = serde_json::from_slice(body).map_err(text)?;
        if ask.stop {
            self.stop();
            return Ok(());
        }
        let waiting: Vec<String> = self.results().into_iter().map(|r| r.job.id).collect();
        let mut state = self.state();
        if state.current.is_none() && state.queue.is_empty() {
            state.items.clear();
            state.error.clear();
        }
        for mut job in ask.songs {
            if state.queue.len() >= MOST_QUEUED {
                return Err("The queue is full".into());
            }
            let there = state.current.as_ref().is_some_and(|j| j.id == job.id) || state.queue.iter().any(|j| j.id == job.id);
            if there || waiting.contains(&job.id) {
                continue;
            }
            // Refused now rather than when its turn comes
            self.source(&job)?;
            job.job = new_token()[..16].to_string();
            state.items.insert(job.id.clone(), Item::new("queued"));
            state.queue.push_back(job);
        }
        self.save_queue(&state);
        self.wake.notify_all();
        Ok(())
    }

    fn stop(&self) {
        let mut state = self.state();
        for job in std::mem::take(&mut state.queue) {
            state.items.remove(&job.id);
            self.forget_upload(&job);
        }
        if state.current.is_some() {
            self.cancel.store(true, Ordering::SeqCst);
            self.kill();
        }
        self.save_queue(&state);
    }

    fn kill(&self) {
        if let Some(child) = self.child.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            let _ = child.kill();
        }
    }

    /// The file a job reads, which must be there and be what the job says.
    fn source(&self, job: &Job) -> Result<PathBuf, String> {
        let origin = resolve(&self.library, &job.origin)?;
        if !origin.is_file() {
            return Err(format!("The recording of {} is not in the library", job.name));
        }
        let file = match (&job.path, &job.upload) {
            (Some(path), None) => resolve(&self.library, path)?,
            (None, Some(upload)) => self.dir.join("uploads").join(token(upload)?),
            _ => return Err("A song needs one recording".into()),
        };
        if !file.is_file() {
            return Err(format!("The recording of {} is not there", job.name));
        }
        Ok(file)
    }

    fn upload(&self, params: &HashMap<String, String>, body: &[u8]) -> Result<(), String> {
        let upload = token(params.get("upload").map(String::as_str).unwrap_or(""))?;
        let offset: u64 = params.get("offset").and_then(|v| v.parse().ok()).ok_or("No offset")?;
        if offset.saturating_add(body.len() as u64) > MOST_UPLOAD {
            return Err("The recording is too large".into());
        }
        let path = self.dir.join("uploads").join(upload);
        let mut file = OpenOptions::new().write(true).create(true).truncate(offset == 0).open(path).map_err(text)?;
        if offset > file.metadata().map_err(text)?.len() {
            return Err("A piece of the file is missing".into());
        }
        file.seek(SeekFrom::Start(offset)).map_err(text)?;
        file.write_all(body).map_err(text)
    }

    fn forget_upload(&self, job: &Job) {
        if let Some(Ok(upload)) = job.upload.as_deref().map(token) {
            let _ = fs::remove_file(self.dir.join("uploads").join(upload));
        }
    }

    /// The sets that wait, oldest first. Old ones and ones whose recording is gone are removed on the way.
    fn results(&self) -> Vec<Done> {
        let mut out = Vec::new();
        let Ok(entries) = fs::read_dir(self.dir.join("results")) else { return out };
        for entry in entries.flatten() {
            let done: Option<Done> = fs::read(entry.path().join("result.json")).ok().and_then(|b| serde_json::from_slice(&b).ok());
            // A library folder that is not there at all (unmounted) says nothing about its recordings
            let gone = |d: &Done| self.library.join("_library").is_dir() && !resolve(&self.library, &d.job.origin).is_ok_and(|p| p.is_file());
            match done {
                Some(done) if now().saturating_sub(done.made) < KEEP.as_secs() && !gone(&done) => out.push(done),
                _ => {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
        out.sort_by(|a, b| a.made.cmp(&b.made).then_with(|| a.job.id.cmp(&b.job.id)));
        out
    }

    /// `{ job, claimant }`: false when another browser has it.
    fn claim(&self, body: &[u8]) -> Result<bool, String> {
        let ask: Value = serde_json::from_slice(body).map_err(text)?;
        let job = token(ask["job"].as_str().unwrap_or(""))?;
        let claimant = token(ask["claimant"].as_str().unwrap_or(""))?;
        let mut state = self.state();
        if !self.dir.join("results").join(job).is_dir() {
            return Ok(false);
        }
        let held = state.claims.get(job).is_some_and(|(who, until)| who != claimant && Instant::now() < *until);
        if !held {
            state.claims.insert(job.to_string(), (claimant.to_string(), Instant::now() + CLAIM));
        }
        Ok(!held)
    }

    fn file(&self, params: &HashMap<String, String>) -> Result<Vec<u8>, String> {
        let job = token(params.get("job").map(String::as_str).unwrap_or(""))?;
        let part = params.get("part").map(String::as_str).unwrap_or("");
        if !NAMES.contains(&part) {
            return Err("No such part".into());
        }
        let number = |key: &str| params.get(key).and_then(|v| v.parse::<u64>().ok());
        let mut file = File::open(self.dir.join("results").join(job).join(format!("{part}.m4a"))).map_err(text)?;
        file.seek(SeekFrom::Start(number("start").unwrap_or(0))).map_err(text)?;
        let mut bytes = Vec::new();
        file.take(number("len").unwrap_or(MAX_PIECE).min(MAX_PIECE)).read_to_end(&mut bytes).map_err(text)?;
        Ok(bytes)
    }

    /// `{ job, claimant }`: the stems are in the library (or are not wanted), so the holding copy goes.
    fn done(&self, body: &[u8]) -> Result<(), String> {
        let ask: Value = serde_json::from_slice(body).map_err(text)?;
        let job = token(ask["job"].as_str().unwrap_or(""))?;
        let claimant = ask["claimant"].as_str().unwrap_or("");
        let mut state = self.state();
        if state.claims.get(job).is_none_or(|(who, _)| who != claimant) {
            return Err("Another browser is adding these stems".into());
        }
        let folder = self.dir.join("results").join(job);
        let done: Option<Done> = fs::read(folder.join("result.json")).ok().and_then(|b| serde_json::from_slice(&b).ok());
        fs::remove_dir_all(&folder).map_err(text)?;
        state.claims.remove(job);
        if let Some(item) = done.and_then(|d| state.items.get_mut(&d.job.id)) {
            *item = Item::new("done");
        }
        Ok(())
    }

    fn run(self: Arc<Self>) {
        loop {
            let job = {
                let mut state = self.state();
                while state.queue.is_empty() {
                    state = self.wake.wait(state).unwrap_or_else(|e| e.into_inner());
                }
                let job = state.queue.pop_front().expect("not empty");
                state.current = Some(job.clone());
                state.items.insert(job.id.clone(), Item::new("splitting"));
                self.cancel.store(false, Ordering::SeqCst);
                job
            };
            println!("split: {}", job.name);
            let started = Instant::now();
            let work = self.dir.join("work").join(&job.job);
            let result = self.split(&job, &work);
            let _ = fs::remove_dir_all(&work);
            self.forget_upload(&job);
            let mut state = self.state();
            state.current = None;
            match result {
                Ok(()) => {
                    println!("split: {} done in {} s", job.name, started.elapsed().as_secs());
                    state.items.insert(job.id.clone(), Item::new("ready"));
                }
                Err(why) if why == CANCELLED => {
                    state.items.remove(&job.id);
                }
                Err(why) => {
                    eprintln!("split: {} failed: {why}", job.name);
                    let mut item = Item::new("failed");
                    item.message = why;
                    state.items.insert(job.id.clone(), item);
                }
            }
            self.save_queue(&state);
        }
    }

    fn progress(&self, id: &str, phase: &'static str, percent: usize, downloaded: bool) {
        if let Some(item) = self.state().items.get_mut(id) {
            item.phase = phase;
            item.percent = percent;
            item.overall = overall(phase, percent, downloaded);
        }
    }

    fn check(&self) -> Result<(), String> {
        if self.cancel.load(Ordering::SeqCst) { Err(CANCELLED.into()) } else { Ok(()) }
    }

    /// Starts a process that `stop` can end. Its standard output is returned.
    fn spawn(&self, command: &mut Command) -> Result<std::process::ChildStdout, String> {
        let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).spawn().map_err(text)?;
        let out = child.stdout.take().ok_or("no output")?;
        *self.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
        // A stop that came before there was a process to end
        if self.cancel.load(Ordering::SeqCst) {
            self.kill();
        }
        Ok(out)
    }

    fn wait(&self) -> Result<bool, String> {
        // Taken out of the lock only once it has ended, so `kill` can reach it meanwhile
        loop {
            let mut slot = self.child.lock().unwrap_or_else(|e| e.into_inner());
            let Some(child) = slot.as_mut() else { return Err("no process".into()) };
            if let Some(status) = child.try_wait().map_err(text)? {
                slot.take();
                return Ok(status.success());
            }
            drop(slot);
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn ffmpeg(&self, args: &[&std::ffi::OsStr]) -> Result<(), String> {
        let mut command = Command::new("ffmpeg");
        command.args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y"]).args(args).stderr(Stdio::piped());
        let _ = self.spawn(&mut command)?;
        let errors = self.child.lock().unwrap_or_else(|e| e.into_inner()).as_mut().and_then(|c| c.stderr.take());
        let mut said = String::new();
        if let Some(errors) = errors {
            let _ = errors.take(4096).read_to_string(&mut said);
        }
        let ok = self.wait()?;
        self.check()?;
        if ok { Ok(()) } else { Err(said.lines().last().unwrap_or("FFmpeg failed").to_string()) }
    }

    fn split(&self, job: &Job, work: &Path) -> Result<(), String> {
        let source = self.source(job)?;
        fs::create_dir_all(work).map_err(text)?;
        if let Some(free) = free_memory() {
            if free < LEAST_MEMORY {
                return Err(format!("Not enough free memory: splitting needs {:.1} GB and {:.1} GB is free", LEAST_MEMORY as f64 / 1e9, free as f64 / 1e9));
            }
        }
        let custom = model::custom(&self.models).map(|(path, _)| path);
        let downloaded = custom.is_none() && !fs::metadata(self.models.join(model::MODEL.file)).is_ok_and(|m| m.len() == model::MODEL.size);
        let say = |phase: &'static str, percent: usize| self.progress(&job.id, phase, percent, downloaded);

        say("read", 0);
        let mix = work.join("mix.f32");
        // One second past the longest, so a longer file is told apart from one that ends there
        let most = (MOST_SECONDS + 1).to_string();
        let rate = RATE.to_string();
        self.ffmpeg(&[
            "-protocol_whitelist".as_ref(), "file".as_ref(), "-format_whitelist".as_ref(), FORMATS.as_ref(),
            "-i".as_ref(), source.as_os_str(), "-map".as_ref(), "0:a:0".as_ref(), "-t".as_ref(), most.as_ref(),
            "-f".as_ref(), "f32le".as_ref(), "-ar".as_ref(), rate.as_ref(), "-ac".as_ref(), "2".as_ref(), mix.as_os_str(),
        ])
        .map_err(|e| if e == CANCELLED { e } else { format!("This audio file could not be read: {e}") })?;
        let frames = fs::metadata(&mix).map_err(text)?.len() / FRAME;
        if frames == 0 {
            return Err("This audio file has no audio".into());
        }
        if frames > MOST_SECONDS * RATE {
            return Err("This recording is longer than an hour".into());
        }
        say("read", 100);

        let model = match custom {
            Some(path) => path,
            None => model::ensure(&model::MODEL, &self.models, &self.cancel, &mut |p| say("model", p)).map_err(|e| {
                if self.cancel.load(Ordering::SeqCst) { CANCELLED.into() } else { text(e) }
            })?,
        };
        self.check()?;
        say("prepare", 0);
        let (files, peak) = self.separate(&model, work, &say)?;

        let gain = chunks::shared_gain(peak);
        let out = work.join("out");
        fs::create_dir_all(&out).map_err(text)?;
        let mut parts = Vec::new();
        for (i, (name, raw)) in NAMES.iter().zip(&files).enumerate() {
            self.check()?;
            say("encode", 100 * i / NAMES.len());
            let level_db = level(raw, gain).map_err(text)?;
            let stem = out.join(format!("{name}.m4a"));
            let volume = format!("volume={gain}");
            self.ffmpeg(&[
                "-f".as_ref(), "f32le".as_ref(), "-ar".as_ref(), rate.as_ref(), "-ac".as_ref(), "2".as_ref(), "-i".as_ref(), raw.as_os_str(),
                "-af".as_ref(), volume.as_ref(), "-c:a".as_ref(), "aac".as_ref(), "-b:a".as_ref(), "192k".as_ref(),
                "-movflags".as_ref(), "+faststart".as_ref(), stem.as_os_str(),
            ])?;
            fs::remove_file(raw).map_err(text)?;
            parts.push(Part { source: name.to_string(), level_db, bytes: fs::metadata(&stem).map_err(text)?.len() });
        }
        let done = Done { job: job.clone(), frames, made: now(), parts };
        fs::write(out.join("result.json"), serde_json::to_vec(&done).map_err(text)?).map_err(text)?;
        self.check()?;
        fs::rename(&out, self.dir.join("results").join(&job.job)).map_err(text)
    }

    /// Runs the model on the graphics card when there is one, else or after that fails on the processor.
    fn separate(&self, model: &Path, work: &Path, say: &dyn Fn(&'static str, usize)) -> Result<(Vec<PathBuf>, f32), String> {
        if let Some(card) = card() {
            let compiled = std::env::var_os("ORT_MIGRAPHX_MODEL_CACHE_PATH");
            if card == Device::MiGraphX && compiled.is_some_and(|dir| fs::read_dir(dir).map_or(true, |mut d| d.next().is_none())) {
                eprintln!("split: preparing the model for the graphics card, which takes several minutes the first time");
            }
            match self.separate_on(card, model, work, say) {
                Err(Failed::Device(why)) => eprintln!("split: the graphics card could not run the model ({why}), using the processor"),
                other => return other.map_err(Failed::text),
            }
        }
        self.separate_on(Device::Cpu, model, work, say).map_err(Failed::text)
    }

    /// Runs the model in a process of its own.
    fn separate_on(&self, device: Device, model: &Path, work: &Path, say: &dyn Fn(&'static str, usize)) -> Result<(Vec<PathBuf>, f32), Failed> {
        let mut command = Command::new(std::env::current_exe().map_err(text)?);
        command.arg(WORKER).arg(model).arg(work).arg(device.name());
        let output = self.spawn(&mut command)?;
        let mut files = Vec::new();
        let mut ended = None;
        for line in BufReader::new(output).lines() {
            let Ok(line) = line else { break };
            let (word, rest) = line.split_once(' ').unwrap_or((&line, ""));
            match word {
                "split" => say("split", rest.parse().unwrap_or(0)),
                "file" => files.push(PathBuf::from(rest)),
                "done" => ended = Some(rest.parse::<f32>().map_err(|_| Failed::Other("The splitter's answer could not be read".into()))),
                "engine" => ended = Some(Err(Failed::Device(rest.to_string()))),
                "error" => ended = Some(Err(Failed::Other(rest.to_string()))),
                _ => {}
            }
        }
        let _ = self.wait()?;
        self.check()?;
        match ended {
            Some(Ok(peak)) if files.len() == NAMES.len() => Ok((files, peak)),
            Some(Err(why)) => Err(why),
            // A graphics driver that crashes ends the process without a word
            _ => Err(Failed::Device("The splitter stopped before it was done; the server may have run out of memory".into())),
        }
    }
}

/// Why the model's process did not split.
enum Failed {
    /// The device could not run it, so another one may.
    Device(String),
    Other(String),
}

impl Failed {
    fn text(self) -> String {
        match self {
            Failed::Device(why) | Failed::Other(why) => why,
        }
    }
}

impl From<String> for Failed {
    fn from(why: String) -> Failed {
        Failed::Other(why)
    }
}

/// The model's process: splits `dir`/mix.f32 and tells how it goes, a line at a time.
pub fn work(args: &[String]) -> ! {
    let [model, dir, device] = args else { std::process::exit(2) };
    let say = |line: String| {
        let mut out = std::io::stdout();
        // Nothing left to tell means the server is gone, and so is the reason to go on
        if writeln!(out, "{}", line.replace(['\r', '\n'], " ")).and_then(|()| out.flush()).is_err() {
            std::process::exit(1);
        }
    };
    let dir = Path::new(dir);
    let split = || -> Result<chunks::Separated, Error> {
        let device = Device::available()
            .into_iter()
            .find(|d| device == d.name())
            .ok_or_else(|| Error::Engine("This build cannot use that device".into()))?;
        let mut engine = Ort::new(Path::new(model), device, 0, dir).map_err(Error::Engine)?;
        say("split 0".into());
        let mut shown = 0;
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
        Err(why) => say(format!("error {why}")),
    }
    std::process::exit(0);
}

/// The loudness of a file of raw floats once `gain` is applied, in dBFS (RMS).
fn level(raw: &Path, gain: f32) -> std::io::Result<f64> {
    let mut input = BufReader::new(File::open(raw)?);
    let mut bytes = [0u8; 4];
    let (mut energy, mut count) = (0.0f64, 0u64);
    loop {
        match input.read_exact(&mut bytes) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(e),
        }
        let value = f64::from(f32::from_le_bytes(bytes) * gain);
        energy += value * value;
        count += 1;
    }
    Ok(10.0 * (energy / count.max(1) as f64).max(1e-12).log10())
}

/// What the machine, and the container's limit if it has one, leave free. None where neither can be read.
fn free_memory() -> Option<u64> {
    let number = |file: &str| fs::read_to_string(file).ok()?.trim().parse::<u64>().ok();
    let machine = fs::read_to_string("/proc/meminfo").ok().and_then(|info| {
        let line = info.lines().find_map(|l| l.strip_prefix("MemAvailable:"))?;
        line.trim().trim_end_matches(" kB").parse::<u64>().ok().map(|kb| kb * 1024)
    });
    let limit = number("/sys/fs/cgroup/memory.max").and_then(|max| {
        // Page cache counts as used but is given back when asked for
        let stat = fs::read_to_string("/sys/fs/cgroup/memory.stat").unwrap_or_default();
        let cache = stat.lines().find_map(|l| l.strip_prefix("inactive_file ")?.parse::<u64>().ok()).unwrap_or(0);
        Some(max.saturating_sub(number("/sys/fs/cgroup/memory.current")?.saturating_sub(cache)))
    });
    match (machine, limit) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    }
}

#[cfg(test)]
mod tests;
