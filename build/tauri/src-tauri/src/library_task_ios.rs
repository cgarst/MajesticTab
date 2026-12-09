//! The first read of a large library goes on when the iPhone app is left (iOS 26 and newer), with the system's own progress
//! display. It is the continued processing task that a split into stems uses (stem_split_ios.rs, which this follows), with
//! state of its own so the two never meet. Unlike a split, the read runs in the page (the library is read by the page's
//! code), so this only keeps the app running and shows progress: whether the page goes on running while the app is left
//! is what a first run on a device shows. The page calls the three commands below (src/utils/iosBackgroundTask.js).
//! Nothing here on another platform.

use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::thread::sleep;
use std::time::Duration;

use block2::{Block, RcBlock};
use objc2::msg_send;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool};
use objc2_foundation::{NSError, NSString};
use tauri::AppHandle;

#[link(name = "BackgroundTasks", kind = "framework")]
extern "C" {}

/// Appends a line to `tmp/majestictab-ios.log` in the app's container, the file the split writes to.
fn log(line: &str) {
    use std::io::Write;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() % 100_000);
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(std::env::temp_dir().join("majestictab-ios.log")) {
        let _ = writeln!(file, "{now} library read: {line}");
    }
}

/// Of a thousand, over the whole read.
static DONE: AtomicUsize = AtomicUsize::new(0);
/// The task that is wanted; 0 is none. A task that starts late sees that it is over.
static CURRENT: AtomicU32 = AtomicU32::new(0);
static NEXT: AtomicU32 = AtomicU32::new(1);
static SUCCEEDED: AtomicBool = AtomicBool::new(false);

/// Asks for the task while the app is in front. Returns whether iOS has continued processing tasks (iOS 26 and newer).
#[tauri::command]
pub fn library_task_begin(app: AppHandle, subtitle: Option<String>) -> bool {
    let Some(class) = AnyClass::get(c"BGContinuedProcessingTaskRequest") else {
        log("this iOS has no continued processing tasks");
        return false;
    };
    let id = NEXT.fetch_add(1, Ordering::SeqCst);
    DONE.store(0, Ordering::SeqCst);
    SUCCEEDED.store(false, Ordering::SeqCst);
    CURRENT.store(id, Ordering::SeqCst);
    // An identifier is registered once in a run of the app, under the wildcard in Info.plist
    let identifier = format!("{}.library.{}-{id}", app.config().identifier, std::process::id());
    submit(class, id, &identifier, &subtitle.unwrap_or_default());
    true
}

/// How far the read is, `done` of `total` songs; with no total yet the display keeps moving on its own.
#[tauri::command]
pub fn library_task_progress(done: usize, total: usize) {
    if total > 0 {
        DONE.fetch_max((done * 1000 / total).min(1000), Ordering::SeqCst);
    }
}

/// Ends the task.
#[tauri::command]
pub fn library_task_end(succeeded: bool) {
    SUCCEEDED.store(succeeded, Ordering::SeqCst);
    let id = CURRENT.swap(0, Ordering::SeqCst);
    log(&format!("{id} ends, succeeded {succeeded}, at {} of 1000", DONE.load(Ordering::SeqCst)));
}

fn submit(class: &AnyClass, id: u32, identifier: &str, subtitle: &str) {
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
        let title = NSString::from_str("Reading your library");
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
fn keep(id: u32, task: &AnyObject) {
    log(&format!("background task {id} started"));
    let expired = RcBlock::new(move || {
        // The read is not stopped from here: it is the page's, and there is nothing to cancel it with yet
        log(&format!("background task {id} EXPIRED at {} of 1000, still wanted {}", DONE.load(Ordering::SeqCst), CURRENT.load(Ordering::SeqCst) == id));
    });
    let expired: &Block<dyn Fn()> = &expired;
    unsafe {
        let _: () = msg_send![task, setExpirationHandler: expired];
        let progress: Retained<AnyObject> = msg_send![task, progress];
        let _: () = msg_send![&*progress, setTotalUnitCount: 1000i64];
        let mut waited = 0;
        while CURRENT.load(Ordering::SeqCst) == id {
            // iOS ends a task that seems to stand still, and listing a large folder says nothing for a while
            waited += 1;
            let done = DONE.load(Ordering::SeqCst).max(waited.min(9));
            let _: () = msg_send![&*progress, setCompletedUnitCount: done as i64];
            sleep(Duration::from_secs(1));
        }
        let _: () = msg_send![task, setTaskCompletedWithSuccess: Bool::new(SUCCEEDED.load(Ordering::SeqCst))];
        log(&format!("background task {id} completed, success {}", SUCCEEDED.load(Ordering::SeqCst)));
    }
}
