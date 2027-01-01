//! The engine on a sound card. Input and output are opened apart, so the audio crosses a small ring between them.
//! Windows has its own WASAPI back end (live/wasapi.rs) and, with the `asio` feature, ASIO (live/asio.rs), and Android
//! uses AAudio (live/aaudio.rs). The other platforms use cpal (live/portable.rs), which the ASIO back end runs on too.

use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, AtomicUsize, Ordering::Relaxed};

use ringbuf::traits::{Consumer, Observer, Producer, Split};
use ringbuf::{HeapCons, HeapProd, HeapRb};

use crate::backing::{self, Feed, Mix};
use crate::calibration::Calibration;
use crate::engine::{Engine, MAX_BLOCK};

/// The samples kept for `Control::heard`, about 170 ms.
const TAP: usize = 8192;

/// The newest input samples, as `f32` bits, in a ring indexed by the capture count.
struct Tap(Box<[AtomicU32]>);

impl Default for Tap {
    fn default() -> Self {
        Tap((0..TAP).map(|_| AtomicU32::new(0)).collect())
    }
}

/// What the running rig is asked and what it reports.
#[derive(Default)]
pub struct Control {
    pub wanted: AtomicUsize,
    pub active: AtomicUsize,
    /// Semitones of pitch shift, negative down.
    pub transpose: AtomicI32,
    /// Silences the output, for measuring the input.
    pub muted: AtomicBool,
    /// The calibration's `input_db`, as `f32` bits, and the interface level it goes with.
    input_db: AtomicU32,
    interface_dbu: AtomicU32,
    /// The latency check (latency.rs): while set, nothing is heard but its clicks.
    pub(crate) probing: AtomicBool,
    pub(crate) click: AtomicBool,
    /// Samples captured and played since the start.
    pub(crate) captured: AtomicU64,
    pub(crate) played: AtomicU64,
    /// The capture count when the click went out and when it came back (`u64::MAX` before), the input waiting between
    /// the two sides then, and how loud counts as heard.
    pub(crate) clicked_at: AtomicU64,
    pub(crate) heard_at: AtomicU64,
    pub(crate) waited: AtomicUsize,
    pub(crate) threshold: AtomicU32,
    /// What the input has been hearing, for the tuner.
    tap: Tap,
    /// Highest input sample so far, as `f32` bits.
    input_peak: AtomicU32,
    /// How loud the backing is mixed in, as a linear gain in `f32` bits.
    backing_gain: AtomicU32,
    /// Samples that were not there when the output needed them.
    pub missing: AtomicUsize,
    pub errors: AtomicUsize,
    /// A device went away and its stream has ended: the rig has to be started again.
    pub lost: AtomicBool,
    /// Highest input sample since the last `take_peak`, for the app's log.
    window_peak: AtomicU32,
    /// What the streams have reported since the last `take_events`, for the app's log.
    events: Mutex<Vec<String>>,
    /// An engine waiting to take over, and the one it replaced, which is dropped off the audio thread.
    next: Mutex<Option<Engine>>,
    old: Mutex<Option<Engine>>,
}

impl Control {
    pub fn set_calibration(&self, calibration: Calibration) {
        self.input_db.store(calibration.input_db.to_bits(), Relaxed);
        self.interface_dbu.store(calibration.interface_dbu.unwrap_or(f32::NAN).to_bits(), Relaxed);
    }

    fn calibration(&self) -> Calibration {
        let dbu = f32::from_bits(self.interface_dbu.load(Relaxed));
        Calibration {
            input_db: f32::from_bits(self.input_db.load(Relaxed)),
            interface_dbu: (!dbu.is_nan()).then_some(dbu),
        }
    }

    pub fn set_backing_gain(&self, gain: f32) {
        self.backing_gain.store(gain.to_bits(), Relaxed);
    }

    pub fn take_peak(&self) -> f32 {
        f32::from_bits(self.window_peak.swap(0, Relaxed))
    }

    /// Samples captured and played since the start: both rise while the streams run.
    pub fn frames(&self) -> (u64, u64) {
        (self.captured.load(Relaxed), self.played.load(Relaxed))
    }

    /// Keeps what a stream reported. Never waits, and keeps only the first few until they are read.
    #[allow(dead_code)] // not every back end reports in words
    fn note(&self, event: String) {
        if let Ok(mut events) = self.events.try_lock()
            && events.len() < 8
        {
            events.push(event);
        }
    }

    pub fn take_events(&self) -> Vec<String> {
        self.events.lock().map(|mut events| std::mem::take(&mut *events)).unwrap_or_default()
    }

    /// The newest `len` samples of the guitar's channel, before any processing, at `SAMPLE_RATE`.
    pub fn heard(&self, len: usize) -> Vec<f32> {
        let end = self.captured.load(Relaxed);
        let start = end.saturating_sub(len.min(TAP) as u64);
        (start..end).map(|n| f32::from_bits(self.tap.0[n as usize % TAP].load(Relaxed))).collect()
    }

    pub fn input_peak(&self) -> f32 {
        f32::from_bits(self.input_peak.load(Relaxed))
    }

    pub fn reset_input_peak(&self) {
        self.input_peak.store(0, Relaxed);
    }

    /// Hands the running rig an edited engine. Call off the audio thread, after `Engine::start_at`.
    pub fn replace(&self, engine: Engine) {
        drop(self.old.lock().ok().and_then(|mut old| old.take()));
        if let Ok(mut next) = self.next.lock() {
            *next = Some(engine);
        }
    }

    /// Takes a waiting engine without blocking or freeing anything.
    fn take_next(&self, engine: &mut Engine) -> bool {
        let (Ok(mut next), Ok(mut old)) = (self.next.try_lock(), self.old.try_lock()) else { return false };
        if old.is_some() {
            return false;
        }
        match next.take() {
            Some(new) => {
                *old = Some(std::mem::replace(engine, new));
                true
            }
            None => false,
        }
    }
}

#[cfg(target_os = "android")]
#[path = "live/aaudio.rs"]
mod aaudio;
#[cfg(all(windows, feature = "asio"))]
#[path = "live/asio.rs"]
mod asio;
#[cfg(any(not(any(windows, target_os = "android")), all(windows, feature = "asio")))]
#[path = "live/portable.rs"]
mod portable;
#[cfg(windows)]
#[path = "live/wasapi.rs"]
mod wasapi;

/// Running streams, closed when dropped.
type Streams = Box<dyn std::any::Any + Send>;

/// An input or output to choose from.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    /// The driver behind it, where the system says (Windows): who made it, and its version.
    pub provider: String,
    pub version: String,
}

/// Whether the rig has its output to itself, so no other sound can play there.
pub const EXCLUSIVE: bool = cfg!(windows);

/// Whether this build has ASIO.
pub const ASIO: bool = cfg!(all(windows, feature = "asio"));

/// What an ASIO device's id starts with.
pub const ASIO_PREFIX: &str = "asio:";

/// The buffer sizes to offer, in samples. Windows drivers go no lower than 3 ms in exclusive mode.
pub const BUFFERS: &[u32] = if cfg!(windows) { &[144, 192, 256, 480] } else { &[64, 128, 256] };

/// ASIO's, which the driver narrows to what it takes.
pub const ASIO_BUFFERS: &[u32] = &[64, 128, 256, 512];

/// The inputs and the outputs. An ASIO device is in both lists under one id.
pub fn devices() -> Result<(Vec<Device>, Vec<Device>), String> {
    #[cfg(windows)]
    {
        #[allow(unused_mut)]
        let (mut inputs, mut outputs) = wasapi::devices()?;
        #[cfg(feature = "asio")]
        {
            let (i, o) = asio::devices();
            inputs.extend(i);
            outputs.extend(o);
        }
        Ok((inputs, outputs))
    }
    // The activity lists them (android-MainActivity.kt)
    #[cfg(target_os = "android")]
    return Ok(Default::default());
    #[cfg(not(any(windows, target_os = "android")))]
    portable::devices()
}

/// The system's default output, which the app plays on: an exclusive rig would silence it there, and on macOS the rig
/// shares it. Empty when there is none, where the app's sound can be moved
/// (Linux), or where the system chooses (iOS, Android).
pub fn default_output() -> String {
    #[cfg(windows)]
    return wasapi::default_output();
    #[cfg(target_os = "macos")]
    return portable::default_output();
    #[cfg(any(target_os = "linux", target_os = "ios", target_os = "android"))]
    String::new()
}

fn open(capture: Capture, playback: Playback, options: &Options) -> Result<(Streams, String, String), String> {
    #[cfg(windows)]
    {
        let asio = [&options.input, &options.output].map(|id| id.starts_with(ASIO_PREFIX));
        if !asio[0] && !asio[1] {
            return wasapi::start(capture, playback, options);
        }
        if options.input != options.output {
            return Err("ASIO uses one driver for both the input and the output".into());
        }
        #[cfg(feature = "asio")]
        return asio::start(capture, playback, options);
        #[cfg(not(feature = "asio"))]
        Err("This build has no ASIO".into())
    }
    #[cfg(target_os = "android")]
    return aaudio::start(capture, playback, options);
    #[cfg(not(any(windows, target_os = "android")))]
    portable::start(capture, playback, options)
}

#[derive(Clone)]
pub struct Options {
    pub calibration: Calibration,
    /// An input device's id, or part of its name or id; the system default when empty.
    pub input: String,
    pub output: String,
    /// Which channel of the input device the guitar is on, from 0.
    pub channel: usize,
    pub buffer: u32,
}

/// Running until dropped.
pub struct Live {
    pub control: Arc<Control>,
    pub input_name: String,
    pub output_name: String,
    /// Sound to mix into the output along with the guitar.
    pub backing: Arc<Feed>,
    _streams: Streams,
}

pub fn start(engine: Engine, options: &Options) -> Result<Live, String> {
    let control = Arc::new(Control::default());
    control.set_calibration(options.calibration);
    control.set_backing_gain(1.0);
    control.clicked_at.store(u64::MAX, Relaxed);
    control.heard_at.store(u64::MAX, Relaxed);
    let (feed, mix) = backing::channel();
    control.wanted.store(engine.active(), Relaxed);
    control.active.store(engine.active(), Relaxed);
    let (tx, rx) = HeapRb::<f32>::new(4 * MAX_BLOCK).split();
    let capture = Capture { control: control.clone(), ring: tx };
    let playback = Playback {
        control: control.clone(),
        ring: rx,
        engine,
        backing: mix,
        mono: vec![0.0; MAX_BLOCK].into_boxed_slice(),
        started: false,
        calibration: Calibration::default(),
    };
    let (streams, input_name, output_name) = open(capture, playback, options)?;
    Ok(Live { control, input_name, output_name, backing: feed, _streams: streams })
}

/// The input's side of the ring, fed one sample of the guitar's channel at a time.
struct Capture {
    control: Arc<Control>,
    ring: HeapProd<f32>,
}

impl Capture {
    fn push(&mut self, s: f32) {
        let c = &self.control;
        let n = c.captured.fetch_add(1, Relaxed);
        c.tap.0[n as usize % TAP].store(s.to_bits(), Relaxed);
        if n >= c.clicked_at.load(Relaxed) && c.heard_at.load(Relaxed) == u64::MAX
            && s.abs() > f32::from_bits(c.threshold.load(Relaxed))
        {
            c.heard_at.store(n, Relaxed);
        }
        // The only writer besides the reader's reset, so a plain load and store will do
        if s.abs() > f32::from_bits(c.window_peak.load(Relaxed)) {
            c.window_peak.store(s.abs().to_bits(), Relaxed);
        }
        if s.abs() > self.control.input_peak() {
            self.control.input_peak.store(s.abs().to_bits(), Relaxed);
        }
        // A full ring means the output has stopped; there is nothing to do with the sample
        let _ = self.ring.try_push(s);
    }
}

/// The output's side: the engine, run on what has arrived.
struct Playback {
    control: Arc<Control>,
    ring: HeapCons<f32>,
    engine: Engine,
    backing: Mix,
    mono: Box<[f32]>,
    started: bool,
    calibration: Calibration,
}

impl Playback {
    /// Samples of input waiting to be played.
    #[cfg(windows)]
    fn waiting(&self) -> usize {
        self.ring.occupied_len()
    }

    /// Fills interleaved stereo.
    fn fill(&mut self, data: &mut [f32]) {
        let c = &self.control;
        if c.take_next(&mut self.engine) {
            // The new one has not been told the gain yet
            self.calibration = c.calibration();
            self.engine.calibrate(self.calibration);
        }
        self.engine.select(c.wanted.load(Relaxed));
        self.engine.set_transpose(c.transpose.load(Relaxed));
        if c.calibration() != self.calibration {
            self.calibration = c.calibration();
            self.engine.calibrate(self.calibration);
        }
        for out in data.chunks_mut(2 * MAX_BLOCK) {
            let n = out.len() / 2;
            // A backlog from start-up must not become permanent delay: keep at most one period waiting
            while self.ring.occupied_len() > 2 * n {
                self.ring.try_pop();
            }
            let got = self.ring.pop_slice(&mut self.mono[..n]);
            self.mono[got..n].fill(0.0);
            self.started |= got > 0;
            if self.started {
                c.missing.fetch_add(n - got, Relaxed);
            }
            self.engine.process(&self.mono[..n], out);
            if c.muted.load(Relaxed) {
                out.fill(0.0);
            }
            self.backing.add(out, f32::from_bits(c.backing_gain.load(Relaxed)));
            // The check's cable runs from the output to the input: anything else sent would come round again
            if c.probing.load(Relaxed) {
                out.fill(0.0);
                if c.click.swap(false, Relaxed) {
                    let click = out.len().min(16);
                    out[..click].fill(0.5);
                    c.waited.store(self.ring.occupied_len(), Relaxed);
                    c.heard_at.store(u64::MAX, Relaxed);
                    c.clicked_at.store(c.captured.load(Relaxed), Relaxed);
                }
            }
            c.played.fetch_add(n as u64, Relaxed);
        }
        c.active.store(self.engine.active(), Relaxed);
    }
}
