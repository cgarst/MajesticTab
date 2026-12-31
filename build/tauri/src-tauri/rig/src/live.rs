//! The engine on a sound card. cpal opens input and output apart, so the audio crosses a small ring between them.

use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicUsize, Ordering::Relaxed};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{BufferSize, StreamConfig};
use ringbuf::HeapRb;
use ringbuf::traits::{Consumer, Observer, Producer, Split};

use crate::calibration::Calibration;

use crate::engine::{Engine, MAX_BLOCK, SAMPLE_RATE};

/// What the running rig is asked and what it reports.
#[derive(Default)]
pub struct Control {
    pub wanted: AtomicUsize,
    pub active: AtomicUsize,
    /// Semitones of pitch shift, negative down.
    pub transpose: AtomicI32,
    /// The master volume in decibels, as `f32` bits. 0 until set.
    volume_db: AtomicU32,
    /// Silences the output, for measuring the input.
    pub muted: AtomicBool,
    /// The calibration's `input_db`, as `f32` bits, and the interface level it goes with.
    input_db: AtomicU32,
    interface_dbu: AtomicU32,
    /// Highest input sample so far, as `f32` bits.
    input_peak: AtomicU32,
    /// Samples that were not there when the output needed them.
    pub missing: AtomicUsize,
    pub errors: AtomicUsize,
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

    pub fn set_volume(&self, db: f32) {
        self.volume_db.store(db.clamp(-60.0, 24.0).to_bits(), Relaxed);
    }

    fn volume(&self) -> f32 {
        10f32.powf(f32::from_bits(self.volume_db.load(Relaxed)) / 20.0)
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

/// An input or output to choose from.
#[derive(Debug, serde::Serialize)]
pub struct Device {
    pub id: String,
    pub name: String,
}

/// The inputs and the outputs.
pub fn devices() -> Result<(Vec<Device>, Vec<Device>), String> {
    let (mut inputs, mut outputs) = (Vec::new(), Vec::new());
    for d in host()?.devices().map_err(|e| e.to_string())? {
        let id = d.id().map(|i| i.to_string()).unwrap_or_default();
        let entry = || Device { id: id.clone(), name: label(&d) };
        // A speaker's monitor would feed the rig to itself, and the default devices are offered as "default" by the page
        let monitor = id.contains("alsa_output") || id.ends_with("sink_default");
        if d.supports_input() && !monitor {
            inputs.push(entry());
        }
        if d.supports_output() && !id.ends_with("_default") {
            outputs.push(entry());
        }
    }
    Ok((inputs, outputs))
}

pub struct Options {
    pub calibration: Calibration,
    /// Part of the input device's name or id; the system default when empty.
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
    _streams: (cpal::Stream, cpal::Stream),
}

fn host() -> Result<cpal::Host, String> {
    #[cfg(target_os = "linux")]
    if let Ok(host) = cpal::host_from_id(cpal::HostId::PipeWire) {
        return Ok(host);
    }
    Ok(cpal::default_host())
}

fn label(device: &cpal::Device) -> String {
    device.description().map(|d| d.name().to_string()).unwrap_or_default()
}

fn find(host: &cpal::Host, want: &str, input: bool) -> Result<cpal::Device, String> {
    let found = if want.is_empty() {
        if input { host.default_input_device() } else { host.default_output_device() }
    } else {
        let id = |d: &cpal::Device| d.id().map(|i| i.to_string()).unwrap_or_default();
        let fits = |d: &cpal::Device| if input { d.supports_input() } else { d.supports_output() };
        let all = || host.devices().map(|all| all.filter(fits)).map_err(|e| e.to_string());
        // An exact id first: two inputs of one interface share most of their names
        all()?.find(|d| id(d) == want).or(all()?.find(|d| label(d).contains(want) || id(d).contains(want)))
    };
    found.ok_or_else(|| format!("no {} device matching '{want}'", if input { "input" } else { "output" }))
}

pub fn start(mut engine: Engine, options: &Options) -> Result<Live, String> {
    let host = host()?;
    let input = find(&host, &options.input, true)?;
    let output = find(&host, &options.output, false)?;
    let channels = usize::from(input.default_input_config().map_err(|e| e.to_string())?.channels());
    if options.channel >= channels {
        return Err(format!("{} has {channels} channel(s)", label(&input)));
    }
    let config = |channels| StreamConfig { channels, sample_rate: SAMPLE_RATE, buffer_size: BufferSize::Fixed(options.buffer) };
    let control = Arc::new(Control::default());
    control.set_calibration(options.calibration);
    control.wanted.store(engine.active(), Relaxed);
    control.active.store(engine.active(), Relaxed);
    let (mut tx, mut rx) = HeapRb::<f32>::new(4 * MAX_BLOCK).split();

    let (c, channel) = (control.clone(), options.channel);
    let capture = input
        .build_input_stream(
            config(channels as u16),
            move |data: &[f32], _: &_| {
                for frame in data.chunks(channels) {
                    let s = frame[channel];
                    if s.abs() > c.input_peak() {
                        c.input_peak.store(s.abs().to_bits(), Relaxed);
                    }
                    // A full ring means the output has stopped; there is nothing to do with the sample
                    let _ = tx.try_push(s);
                }
            },
            counting(control.clone()),
            None,
        )
        .map_err(|e| format!("input: {e}"))?;

    let c = control.clone();
    let mut mono = vec![0.0; MAX_BLOCK].into_boxed_slice();
    let mut started = false;
    let mut calibration = Calibration::default();
    let mut volume = None;
    let playback = output
        .build_output_stream(
            config(2),
            move |data: &mut [f32], _: &_| {
                if c.take_next(&mut engine) {
                    // The new one has not been told the gain yet
                    calibration = c.calibration();
                    engine.calibrate(calibration);
                }
                engine.select(c.wanted.load(Relaxed));
                engine.set_transpose(c.transpose.load(Relaxed));
                if c.calibration() != calibration {
                    calibration = c.calibration();
                    engine.calibrate(calibration);
                }
                for out in data.chunks_mut(2 * MAX_BLOCK) {
                    let n = out.len() / 2;
                    // A backlog from start-up must not become permanent delay: keep at most one period waiting
                    while rx.occupied_len() > 2 * n {
                        rx.try_pop();
                    }
                    let got = rx.pop_slice(&mut mono[..n]);
                    mono[got..n].fill(0.0);
                    started |= got > 0;
                    if started {
                        c.missing.fetch_add(n - got, Relaxed);
                    }
                    engine.process(&mono[..n], out);
                    let target = c.volume();
                    louder(out, volume.get_or_insert(target), target);
                    if c.muted.load(Relaxed) {
                        out.fill(0.0);
                    }
                }
                c.active.store(engine.active(), Relaxed);
            },
            counting(control.clone()),
            None,
        )
        .map_err(|e| format!("output: {e}"))?;

    capture.play().map_err(|e| format!("input: {e}"))?;
    playback.play().map_err(|e| format!("output: {e}"))?;
    Ok(Live { control, input_name: label(&input), output_name: label(&output), _streams: (capture, playback) })
}

/// Applies the master volume to stereo frames, gliding to it so a change does not click. Peaks the boost would
/// push past full scale are rounded off instead of clipped.
fn louder(out: &mut [f32], gain: &mut f32, target: f32) {
    const KNEE: f32 = 0.8;
    for frame in out.chunks_mut(2) {
        *gain += (target - *gain) * 0.002;
        for s in frame {
            let x = *s * *gain;
            *s = if x.abs() <= KNEE { x } else { (KNEE + (1.0 - KNEE) * ((x.abs() - KNEE) / (1.0 - KNEE)).tanh()).copysign(x) };
        }
    }
}

fn counting(control: Arc<Control>) -> impl FnMut(cpal::Error) {
    move |_| {
        control.errors.fetch_add(1, Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::louder;

    #[test]
    fn the_volume_boosts_and_never_passes_full_scale() {
        let mut out = [0.1, -0.1, 0.9, -0.9];
        louder(&mut out, &mut 3.0, 3.0);
        assert!((out[0] - 0.3).abs() < 1e-6 && (out[1] + 0.3).abs() < 1e-6);
        assert!(out[2] > 0.99 && out[2] <= 1.0 && out[3] == -out[2]);
    }
}
