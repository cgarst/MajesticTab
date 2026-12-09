//! How a native read tells the system it is working: the part that does not depend on the platform. A read runs under an Android foreground
//! service or an iOS continued processing task so the OS does not stop it when the app is left; this module is what the read calls (`Reporter`),
//! and the platform's side (src-tauri: JNI into the activity on Android, the BGContinuedProcessingTask on iOS) is a `TaskSink`.
//!
//! The wording is the page's (src/folderLibrary.js sayReading): "<n> of <total> songs", the title "Reading your library".

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Done,
    Error,
    Cancelled,
}

impl Outcome {
    pub fn name(self) -> &'static str {
        match self {
            Outcome::Done => "done",
            Outcome::Error => "error",
            Outcome::Cancelled => "cancelled",
        }
    }
}

/// The platform's task. Every method may be called from the read's own thread; none may block for long.
pub trait TaskSink: Send {
    fn begin(&mut self, title: &str, detail: &str);
    /// `percent` is 0..=100; `indeterminate` while the total is not known (listing a large folder).
    fn update(&mut self, detail: &str, percent: u8, indeterminate: bool);
    fn end(&mut self, outcome: Outcome, message: &str);
    /// The person tapped Cancel on the notification, or the system said the time is up.
    fn cancelled(&mut self) -> bool;
}

/// A sink that does nothing: desktop, and a platform that has no background task.
#[derive(Default)]
pub struct NoTask {
    pub cancel: Arc<AtomicBool>,
}

impl TaskSink for NoTask {
    fn begin(&mut self, _: &str, _: &str) {}
    fn update(&mut self, _: &str, _: u8, _: bool) {}
    fn end(&mut self, _: Outcome, _: &str) {}
    fn cancelled(&mut self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }
}

pub const TITLE: &str = "Reading your library";
/// The notification is not changed more often than this, as the service itself throttles (BackgroundTaskService.THROTTLE_MS).
pub const MIN_GAP_MS: u64 = 400;

pub struct Reporter<S: TaskSink> {
    sink: S,
    clock: Box<dyn Fn() -> u64 + Send>,
    last_at: Option<u64>,
    last_percent: Option<u8>,
    ended: bool,
}

pub fn detail_of(done: usize, total: usize) -> String {
    format!("{} of {} {}", group(done), group(total), if total == 1 { "song" } else { "songs" })
}

/// 12,345 as `toLocaleString()` writes it in English.
fn group(n: usize) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

impl<S: TaskSink> Reporter<S> {
    pub fn new(mut sink: S, clock: Box<dyn Fn() -> u64 + Send>) -> Self {
        sink.begin(TITLE, "");
        Reporter { sink, clock, last_at: None, last_percent: None, ended: false }
    }

    /// Before the number of songs is known.
    pub fn listing(&mut self, found: usize) {
        if self.due(None) {
            let detail = if found == 0 { String::new() } else { format!("{} files found", group(found)) };
            self.sink.update(&detail, 0, true);
        }
    }

    pub fn progress(&mut self, done: usize, total: usize) {
        if total == 0 {
            return;
        }
        let percent = ((100 * done) / total).min(100) as u8;
        // the last song always goes through, the rest are thinned out
        if done >= total || self.due(Some(percent)) {
            self.last_at = Some((self.clock)());
            self.last_percent = Some(percent);
            self.sink.update(&detail_of(done, total), percent, false);
        }
    }

    fn due(&mut self, percent: Option<u8>) -> bool {
        let now = (self.clock)();
        let gap_ok = self.last_at.map_or(true, |t| now.saturating_sub(t) >= MIN_GAP_MS);
        let changed = percent.is_none() || self.last_percent != percent;
        let ok = gap_ok && changed;
        if ok && percent.is_none() {
            self.last_at = Some(now);
        }
        ok
    }

    pub fn cancelled(&mut self) -> bool {
        !self.ended && self.sink.cancelled()
    }

    pub fn end(&mut self, outcome: Outcome, songs: usize) {
        if self.ended {
            return;
        }
        self.ended = true;
        let message = match outcome {
            Outcome::Done => format!("{} {} in your library", group(songs), if songs == 1 { "song" } else { "songs" }),
            Outcome::Error => "The library could not be read".to_string(),
            Outcome::Cancelled => String::new(),
        };
        self.sink.end(outcome, &message);
    }
}

/// A read that is dropped without ending (a panic, an early return) still ends its task, as an error, so the notification does not stay.
impl<S: TaskSink> Drop for Reporter<S> {
    fn drop(&mut self) {
        if !self.ended {
            self.ended = true;
            self.sink.end(Outcome::Error, "The library could not be read");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default, Clone)]
    struct Log(Arc<Mutex<Vec<String>>>, Arc<AtomicBool>);
    impl TaskSink for Log {
        fn begin(&mut self, t: &str, d: &str) {
            self.0.lock().unwrap().push(format!("begin {t}|{d}"));
        }
        fn update(&mut self, d: &str, p: u8, i: bool) {
            self.0.lock().unwrap().push(format!("update {d}|{p}|{i}"));
        }
        fn end(&mut self, o: Outcome, m: &str) {
            self.0.lock().unwrap().push(format!("end {}|{m}", o.name()));
        }
        fn cancelled(&mut self) -> bool {
            self.1.load(Ordering::SeqCst)
        }
    }
    fn clock(t: &Arc<Mutex<u64>>) -> Box<dyn Fn() -> u64 + Send> {
        let t = t.clone();
        Box::new(move || *t.lock().unwrap())
    }

    #[test]
    fn updates_are_thinned_and_the_last_one_goes_through() {
        let log = Log::default();
        let now = Arc::new(Mutex::new(0u64));
        let mut r = Reporter::new(log.clone(), clock(&now));
        r.listing(0);
        for done in 1..=1000 {
            *now.lock().unwrap() += 10; // 10 ms a song
            r.progress(done, 1000);
        }
        r.end(Outcome::Done, 1000);
        let lines = log.0.lock().unwrap().clone();
        assert_eq!(lines[0], "begin Reading your library|");
        assert_eq!(lines[1], "update |0|true");
        assert!(lines.len() < 40, "{} lines", lines.len());
        assert_eq!(lines[lines.len() - 2], "update 1,000 of 1,000 songs|100|false");
        assert_eq!(lines[lines.len() - 1], "end done|1,000 songs in your library");
    }

    #[test]
    fn a_read_that_is_dropped_ends_its_task() {
        let log = Log::default();
        {
            let _r = Reporter::new(log.clone(), Box::new(|| 0));
        }
        assert_eq!(log.0.lock().unwrap().last().unwrap(), "end error|The library could not be read");
        // and an ended read does not end twice
        let log = Log::default();
        {
            let mut r = Reporter::new(log.clone(), Box::new(|| 0));
            r.end(Outcome::Cancelled, 0);
        }
        assert_eq!(log.0.lock().unwrap().iter().filter(|l| l.starts_with("end")).count(), 1);
    }

    #[test]
    fn cancel_is_seen_until_the_end() {
        let log = Log::default();
        let mut r = Reporter::new(log.clone(), Box::new(|| 0));
        assert!(!r.cancelled());
        log.1.store(true, Ordering::SeqCst);
        assert!(r.cancelled());
        r.end(Outcome::Cancelled, 0);
        assert!(!r.cancelled());
    }

    #[test]
    fn wording_matches_the_page() {
        assert_eq!(detail_of(1, 1), "1 of 1 song");
        assert_eq!(detail_of(1234, 12345), "1,234 of 12,345 songs");
    }
}
