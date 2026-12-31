//! ASIO, through cpal (live/portable.rs). A driver is loaded one at a time and serves both directions, so listing the
//! devices, which loads each in turn, waits while the rig holds one. All of it runs on threads of its own, where the
//! drivers' COM setup cannot clash with the caller's.

use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::mpsc;
use std::thread::JoinHandle;

use super::{Capture, Device, Options, Playback, Streams, portable};

type Lists = (Vec<Device>, Vec<Device>);

/// What was found the last time the drivers were free to look at.
static FOUND: Mutex<Option<Lists>> = Mutex::new(None);
static RUNNING: AtomicUsize = AtomicUsize::new(0);

/// The drivers, or none: a machine without ASIO is the usual case.
pub(super) fn devices() -> Lists {
    let Ok(mut found) = FOUND.lock() else { return Lists::default() };
    if RUNNING.load(Relaxed) == 0 {
        let look = std::thread::spawn(|| portable::devices().unwrap_or_default());
        *found = look.join().ok();
    }
    found.clone().unwrap_or_default()
}

/// The thread holding a driver's streams, which it closes when this is dropped.
struct Held {
    stop: Option<mpsc::Sender<()>>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Held {
    fn drop(&mut self) {
        self.stop = None;
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        RUNNING.fetch_sub(1, Relaxed);
    }
}

pub(super) fn start(capture: Capture, playback: Playback, options: &Options) -> Result<(Streams, String, String), String> {
    // Listed first, while no driver is held
    devices();
    let options = options.clone();
    let (stop, stopped) = mpsc::channel::<()>();
    let (ready, opened) = mpsc::channel();
    let thread = std::thread::Builder::new()
        .name("rig asio".into())
        .spawn(move || match portable::start(capture, playback, &options) {
            Ok((streams, input, output)) => {
                let _ = ready.send(Ok((input, output)));
                let _ = stopped.recv();
                drop(streams);
            }
            Err(e) => {
                let _ = ready.send(Err(e));
            }
        })
        .map_err(|e| e.to_string())?;
    RUNNING.fetch_add(1, Relaxed);
    let held = Held { stop: Some(stop), thread: Some(thread) };
    let (input, output) = opened.recv().map_err(|_| "the ASIO driver stopped".to_string())??;
    Ok((Box::new(held), input, output))
}
