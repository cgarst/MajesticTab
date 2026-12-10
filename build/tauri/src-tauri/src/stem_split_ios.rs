//! The iOS side of splitting (stem_split.rs): how much memory there is, and the continued processing task (iOS 26 and
//! newer) that lets a split go on when the app is left. The system shows its progress with a way to stop it. It is done
//! here and not in the page, which may not run while the app is in the background. On an iPhone 15 Pro the model runs
//! about five times slower there.

use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::thread::sleep;
use std::time::Duration;

use block2::{Block, RcBlock};
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool};
use objc2::msg_send;
use objc2_foundation::{NSError, NSString};
use separator::engine::Device;
use tauri::AppHandle;

use super::CANCEL;

/// Appends a line to `tmp/majestictab-ios.log` in the app's container, which can be read from a computer (stderr cannot).
pub fn log(line: &str) {
    use std::io::Write;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() % 100_000);
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(std::env::temp_dir().join("majestictab-ios.log")) {
        let _ = writeln!(file, "{now} {line}");
    }
}

#[link(name = "BackgroundTasks", kind = "framework")]
extern "C" {}

extern "C" {
    /// What the app may still use before iOS ends it (os/proc.h).
    fn os_proc_available_memory() -> usize;
}

/// Free memory a split wants before it starts: it peaked at 1.6 GB with Core ML and 2.3 GB on the processor.
pub fn enough_memory(device: Device) -> bool {
    let needed: usize = if device == Device::Cpu { 2_700_000_000 } else { 2_000_000_000 };
    // The simulator has no limit to report
    cfg!(target_abi = "sim") || unsafe { os_proc_available_memory() } >= needed
}

/// What the app may still use, in MB.
pub fn free_megabytes() -> usize {
    let bytes = unsafe { os_proc_available_memory() };
    bytes / 1_048_576
}

fn request_class() -> Option<&'static AnyClass> {
    AnyClass::get(c"BGContinuedProcessingTaskRequest")
}

/// Whether this iOS lets a split go on in the background.
pub fn can_go_on() -> bool {
    request_class().is_some()
}

/// Of a thousand, over the whole run of the model.
static DONE: AtomicUsize = AtomicUsize::new(0);
/// The task that is wanted; 0 is none. A task that starts late sees that it is over.
static CURRENT: AtomicU32 = AtomicU32::new(0);
static NEXT: AtomicU32 = AtomicU32::new(1);
static SUCCEEDED: AtomicBool = AtomicBool::new(false);
static STOPPED: AtomicBool = AtomicBool::new(false);

pub fn progress(phase: &str, percent: usize) {
    let done = match phase {
        "model" => percent,
        "split" => 100 + percent * 9,
        _ => return,
    };
    DONE.fetch_max(done.min(1000), Ordering::SeqCst);
}

pub struct BackgroundTask {
    managed: bool,
}

impl BackgroundTask {
    /// Asks for the task while the app is in front. Without it the split pauses when the app is left.
    /// If the page already owns an active `library_task_*` (e.g. a bulk stem run), reuse that task instead of starting a per-song one.
    pub fn start(app: &AppHandle, name: String) -> Self {
        if crate::library_task_ios::is_active() {
            log(&format!("split uses active page background task, available memory {} MB", unsafe { os_proc_available_memory() } / 1_048_576));
            return BackgroundTask { managed: true };
        }
        let id = NEXT.fetch_add(1, Ordering::SeqCst);
        DONE.store(0, Ordering::SeqCst);
        SUCCEEDED.store(false, Ordering::SeqCst);
        STOPPED.store(false, Ordering::SeqCst);
        CURRENT.store(id, Ordering::SeqCst);
        log(&format!("split {id} begins, available memory {} MB", unsafe { os_proc_available_memory() } / 1_048_576));
        if let Some(class) = request_class() {
            // An identifier is registered once in a run of the app, under the wildcard in Info.plist
            let identifier = format!("{}.split.{}-{id}", app.config().identifier, std::process::id());
            submit(class, id, &identifier, &name);
        } else {
            log("this iOS has no continued processing tasks");
        }
        BackgroundTask { managed: false }
    }

    /// Ends the task, and says whether iOS, or the person from its progress display, had stopped the split.
    pub fn end(self, succeeded: bool) -> bool {
        if self.managed {
            let stopped = crate::library_task_ios::was_expired() && !succeeded;
            log(&format!("split (managed) ends, succeeded {succeeded}, stopped by iOS {stopped}"));
            return stopped;
        }
        SUCCEEDED.store(succeeded, Ordering::SeqCst);
        let id = CURRENT.swap(0, Ordering::SeqCst);
        let stopped = STOPPED.load(Ordering::SeqCst) && !succeeded;
        log(&format!("split {id} ends, succeeded {succeeded}, stopped by iOS {stopped}, at {} of 1000", DONE.load(Ordering::SeqCst)));
        stopped
    }
}

fn submit(class: &AnyClass, id: u32, identifier: &str, name: &str) {
    let Some(scheduler_class) = AnyClass::get(c"BGTaskScheduler") else { return };
    let identifier = NSString::from_str(identifier);
    let handler = RcBlock::new(move |task: NonNull<AnyObject>| keep(id, unsafe { task.as_ref() }));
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
        let title = NSString::from_str("Separating instruments");
        let subtitle = NSString::from_str(name);
        let request: Retained<AnyObject> =
            msg_send![allocated, initWithIdentifier: &*identifier, title: &*title, subtitle: &*subtitle];
        // Now or not at all: a split does not wait in a queue
        let _: () = msg_send![&*request, setStrategy: 0isize];
        let submitted: Result<(), Retained<NSError>> = msg_send![&*scheduler, submitTaskRequest: &*request, error: _];
        match submitted {
            Ok(()) => log(&format!("background task {identifier} submitted")),
            Err(error) => log(&format!("iOS did not take the background task: {}", error.localizedDescription())),
        }
    }
}

/// The task's own thread: passes the progress on until the split is over.
fn keep(id: u32, task: &AnyObject) {
    log(&format!("background task {id} started"));
    let expired = RcBlock::new(move || {
        let wanted = CURRENT.load(Ordering::SeqCst) == id;
        log(&format!("background task {id} EXPIRED at {} of 1000, still wanted {wanted}", DONE.load(Ordering::SeqCst)));
        if wanted {
            STOPPED.store(true, Ordering::SeqCst);
            CANCEL.store(true, Ordering::SeqCst);
        }
    });
    let expired: &Block<dyn Fn()> = &expired;
    unsafe {
        let _: () = msg_send![task, setExpirationHandler: expired];
        let progress: Retained<AnyObject> = msg_send![task, progress];
        let _: () = msg_send![&*progress, setTotalUnitCount: 1000i64];
        let mut waited = 0;
        while CURRENT.load(Ordering::SeqCst) == id {
            // iOS ends a task that seems to stand still, and loading the model says nothing for a while
            waited += 1;
            let done = DONE.load(Ordering::SeqCst).max(waited.min(9));
            let _: () = msg_send![&*progress, setCompletedUnitCount: done as i64];
            sleep(Duration::from_secs(1));
        }
        let _: () = msg_send![task, setTaskCompletedWithSuccess: Bool::new(SUCCEEDED.load(Ordering::SeqCst))];
        log(&format!("background task {id} completed, success {}", SUCCEEDED.load(Ordering::SeqCst)));
    }
}
