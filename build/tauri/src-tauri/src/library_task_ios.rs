//! The first read of a large library goes on when the iPhone app is left (iOS 26 and newer), with the system's own progress
//! display. It is the continued processing task that a split into stems uses (stem_split_ios.rs, which this follows), with
//! state of its own so the two never meet.
//!
//! The native read (src/library_task.rs, library-read's `Reporter`) holds this task itself through `IosTask`: it asks for the task, moves its
//! progress, and stops when `cancelled()` says the system's time for the task is up (the expiration handler). The three commands below are the
//! same task for the page's own read, which is what runs when a folder is left to the JavaScript read (src/utils/iosBackgroundTask.js); there
//! the page goes on running only as far as iOS lets it. Whether the Rust thread goes on while the app is left is what a first run on a device
//! shows. Nothing here on another platform.

use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::thread::sleep;
use std::time::Duration;

use block2::{Block, RcBlock};
use objc2::msg_send;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool};
use objc2_foundation::{NSError, NSString};
use tauri::{AppHandle, Emitter};

#[link(name = "BackgroundTasks", kind = "framework")]
extern "C" {}

fn log(line: &str) {
    append(&format!("library read: {line}"));
}

/// Writes a panic to the same file before the usual handling: its message and the place in the code. A command that
/// panics only never answers the page, and stderr cannot be read on a phone.
pub fn log_panics() {
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        append(&format!("thread '{}' {info}", thread.name().unwrap_or("unnamed")).replace('\n', " "));
        before(info);
    }));
}

/// Appends a line to `tmp/majestictab-ios.log` in the app's container, the file the split writes to.
pub fn append(line: &str) {
    use std::io::Write;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() % 100_000);
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(std::env::temp_dir().join("majestictab-ios.log")) {
        let _ = writeln!(file, "{now} {line}");
    }
}

/// The newest lines of that file, for the log the person shares (src/utils/appLog.js).
#[tauri::command]
pub fn native_log() -> String {
    let text = std::fs::read(std::env::temp_dir().join("majestictab-ios.log")).unwrap_or_default();
    let tail = String::from_utf8_lossy(&text[text.len().saturating_sub(20_000)..]).into_owned();
    tail
}

/// Of a thousand, over the whole read.
static DONE: AtomicUsize = AtomicUsize::new(0);
/// The task that is wanted; 0 is none. A task that starts late sees that it is over.
static CURRENT: AtomicU32 = AtomicU32::new(0);
static NEXT: AtomicU32 = AtomicU32::new(1);
/// The task that was asked for by a song's download (song_fetch_ios.rs), if it is one.
static SONG: AtomicU32 = AtomicU32::new(0);
/// Whether that download counts nothing while a file arrives, so its bar creeps.
static CREEPS: AtomicBool = AtomicBool::new(false);
static SUCCEEDED: AtomicBool = AtomicBool::new(false);
/// iOS said the time for the task is up (its expiration handler ran while the task was still wanted).
static EXPIRED: AtomicBool = AtomicBool::new(false);

/// Whether an iOS continued processing task started via `library_task_begin` / `IosTask` is currently active. A song download's does
/// not count: it ends as soon as the files are here, so other work must ask for its own.
pub fn is_active() -> bool {
    let current = CURRENT.load(Ordering::SeqCst);
    current != 0 && current != SONG.load(Ordering::SeqCst)
}

/// The task for a song's download. Returns its id, or 0 when none was asked for: iOS before 26, or other work is running under a
/// task, which already keeps the app going.
pub fn begin_song_task(app: &AppHandle, title: &str, counted: bool) -> u32 {
    if is_active() {
        return 0;
    }
    CREEPS.store(!counted, Ordering::SeqCst);
    begin_task(app, "song", "Loading song", title)
}

/// Whether the task `id` is still the one wanted.
pub fn is_current(id: u32) -> bool {
    CURRENT.load(Ordering::SeqCst) == id
}

/// Ends a song download's task, unless another has taken its place.
pub fn end_song_task(id: u32, succeeded: bool) {
    if CURRENT.load(Ordering::SeqCst) == id {
        library_task_end(succeeded);
    }
}

/// Whether the most recent `library_task_*` task was expired by iOS.
pub fn was_expired() -> bool {
    EXPIRED.load(Ordering::SeqCst)
}

/// Asks for the task while the app is in front. Returns whether iOS has continued processing tasks (iOS 26 and newer).
#[tauri::command]
pub fn library_task_begin(
    app: AppHandle,
    kind: Option<String>,
    title: Option<String>,
    subtitle: Option<String>,
) -> bool {
    let kind = match kind.as_deref() {
        Some("split") => "split",
        Some("sync") => "sync",
        Some("backup") => "backup",
        _ => "library",
    };
    let title = title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Indexing your library");
    begin_task(&app, kind, title, &subtitle.unwrap_or_default()) != 0
}

fn begin_task(app: &AppHandle, kind: &str, title: &str, subtitle: &str) -> u32 {
    let Some(class) = AnyClass::get(c"BGContinuedProcessingTaskRequest") else {
        log("this iOS has no continued processing tasks");
        return 0;
    };
    let id = NEXT.fetch_add(1, Ordering::SeqCst);
    DONE.store(0, Ordering::SeqCst);
    SUCCEEDED.store(false, Ordering::SeqCst);
    EXPIRED.store(false, Ordering::SeqCst);
    if kind == "song" {
        SONG.store(id, Ordering::SeqCst);
    }
    CURRENT.store(id, Ordering::SeqCst);
    // An identifier is registered once in a run of the app, under the wildcard in Info.plist
    let identifier = format!("{}.{kind}.{}-{id}", app.config().identifier, std::process::id());
    submit(app.clone(), class, id, &identifier, title, subtitle);
    id
}

/// How far the read is, `done` of `total` songs; with no total yet the display keeps moving on its own.
#[tauri::command]
pub fn library_task_progress(done: usize, total: usize) {
    if total > 0 {
        DONE.fetch_max((done * 1000 / total).min(1000), Ordering::SeqCst);
    }
}

/// The native read's task (library-read's `TaskSink`).
pub struct IosTask {
    app: AppHandle,
}

impl IosTask {
    pub fn new(app: AppHandle) -> Self {
        IosTask { app }
    }
}

impl library_read::task::TaskSink for IosTask {
    fn begin(&mut self, title: &str, detail: &str) {
        let heading = if title.trim().is_empty() { "Indexing your library" } else { title };
        begin_task(&self.app, "library", heading, detail);
    }
    fn update(&mut self, _detail: &str, percent: u8, indeterminate: bool) {
        if !indeterminate {
            library_task_progress(percent as usize, 100);
        }
    }
    fn end(&mut self, outcome: library_read::task::Outcome, _message: &str) {
        library_task_end(outcome == library_read::task::Outcome::Done);
    }
    fn cancelled(&mut self) -> bool {
        EXPIRED.load(Ordering::SeqCst)
    }
}

/// Ends the task.
#[tauri::command]
pub fn library_task_end(succeeded: bool) {
    SUCCEEDED.store(succeeded, Ordering::SeqCst);
    let id = CURRENT.swap(0, Ordering::SeqCst);
    log(&format!("{id} ends, succeeded {succeeded}, at {} of 1000", DONE.load(Ordering::SeqCst)));
}

fn submit(app: AppHandle, class: &AnyClass, id: u32, identifier: &str, heading: &str, subtitle: &str) {
    let Some(scheduler_class) = AnyClass::get(c"BGTaskScheduler") else { return };
    let identifier = NSString::from_str(identifier);
    let handler = RcBlock::new(move |task: NonNull<AnyObject>| keep(app.clone(), id, unsafe { task.as_ref() }));
    let handler: &Block<dyn Fn(NonNull<AnyObject>)> = &handler;
    unsafe {
        let scheduler: Retained<AnyObject> = msg_send![scheduler_class, sharedScheduler];
        let queue: Option<&AnyObject> = None;
        let registered: Bool =
            msg_send![&*scheduler, registerForTaskWithIdentifier: &*identifier, usingQueue: queue, launchHandler: handler];
        if !registered.as_bool() {
            log("the background task could not be registered");
            return;
        }
        let allocated: Allocated<AnyObject> = msg_send![class, alloc];
        let title = NSString::from_str(heading);
        let subtitle = NSString::from_str(subtitle);
        let request: Retained<AnyObject> =
            msg_send![allocated, initWithIdentifier: &*identifier, title: &*title, subtitle: &*subtitle];
        // Now or not at all, as for a split
        let _: () = msg_send![&*request, setStrategy: 0isize];
        let submitted: Result<(), Retained<NSError>> = msg_send![&*scheduler, submitTaskRequest: &*request, error: _];
        match submitted {
            Ok(()) => log(&format!("background task {identifier} submitted")),
            Err(error) => log(&format!("iOS did not take the background task: {}", error.localizedDescription())),
        }
    }
}

/// The task's own thread: passes the progress on until the read is over.
fn keep(app: AppHandle, id: u32, task: &AnyObject) {
    log(&format!("background task {id} started"));
    let expired = RcBlock::new(move || {
        // The native read sees this through `cancelled()` and stops at its next song; cancel any active stem split and notify the page too.
        if SONG.load(Ordering::SeqCst) == id {
            // Nothing to cancel: the downloads go on for as long as iOS lets the app run
            let _ = CURRENT.compare_exchange(id, 0, Ordering::SeqCst, Ordering::SeqCst);
        } else if CURRENT.load(Ordering::SeqCst) == id {
            EXPIRED.store(true, Ordering::SeqCst);
            #[cfg(stem_split)]
            crate::stem_split::stem_split_cancel();
            let _ = app.emit("background-task-expired", ());
        }
        log(&format!("background task {id} EXPIRED at {} of 1000, still wanted {}", DONE.load(Ordering::SeqCst), CURRENT.load(Ordering::SeqCst) == id));
    });
    let expired: &Block<dyn Fn()> = &expired;
    unsafe {
        let _: () = msg_send![task, setExpirationHandler: expired];
        let progress: Retained<AnyObject> = msg_send![task, progress];
        let _: () = msg_send![&*progress, setTotalUnitCount: 1000i64];
        let mut waited = 0;
        let mut shown = 0;
        while CURRENT.load(Ordering::SeqCst) == id {
            // iOS ends a task that seems to stand still, and listing a large folder, or one large reply from a library server,
            // says nothing for a while: the bar then creeps on from where it is
            waited += 1;
            // A song from a folder is a few large files with no count inside each, so its bar creeps between them
            let creep = if SONG.load(Ordering::SeqCst) == id && CREEPS.load(Ordering::SeqCst) { (waited * 8).min(900) } else { (shown + 1).min(990) };
            shown = DONE.load(Ordering::SeqCst).max(creep);
            let _: () = msg_send![&*progress, setCompletedUnitCount: shown as i64];
            sleep(Duration::from_secs(1));
        }
        let _: () = msg_send![task, setTaskCompletedWithSuccess: Bool::new(SUCCEEDED.load(Ordering::SeqCst))];
        log(&format!("background task {id} completed, success {}", SUCCEEDED.load(Ordering::SeqCst)));
    }
}
