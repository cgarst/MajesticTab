//! The pedals, and the noise gate and DC blocker around the amp.
//!
//! Compressor, EQ filters, phaser, tremolo, delays and reverb are `infinitedsp-core`'s. Chorus and flanger are ours,
//! because that crate's have a fixed sweep rate. Everything the crate grows on first use is grown when a chain is
//! built, never on the audio thread.

use infinitedsp_core::FrameProcessor;
use infinitedsp_core::core::audio_param::AudioParam;
use infinitedsp_core::effects::dynamics::compressor::Compressor;
use infinitedsp_core::effects::filter::biquad::{Biquad, FilterType};
use infinitedsp_core::effects::modulation::phaser::Phaser;
use infinitedsp_core::effects::modulation::tremolo::Tremolo;
use infinitedsp_core::effects::time::delay::Delay;
use infinitedsp_core::effects::time::ping_pong_delay::PingPongDelay;
use infinitedsp_core::effects::time::reverb::Reverb;
use infinitedsp_core::effects::time::tape_delay::TapeDelay;

use crate::engine::{MAX_BLOCK, SAMPLE_RATE};
use crate::preset::{Kind, Pedal};

const SR: f32 = SAMPLE_RATE as f32;
const MAX_DELAY_SECONDS: f32 = 2.0;
/// Longest a preset's pedals keep running after it is left.
const MAX_TAIL_SECONDS: f32 = 8.0;

#[derive(Default)]
pub struct Gate {
    envelope: f32,
    gain: f32,
    threshold: f32,
}

impl Gate {
    pub fn new(threshold: f32) -> Self {
        Self { threshold, ..Self::default() }
    }

    pub fn process(&mut self, block: &mut [f32]) {
        for s in block {
            self.envelope = (self.envelope * 0.999).max(s.abs());
            let open = self.envelope > self.threshold;
            // Opens in under a millisecond, closes over about 25 ms
            let rate = if open { 0.05 } else { 0.0008 };
            self.gain += (f32::from(u8::from(open)) - self.gain) * rate;
            *s *= self.gain;
        }
    }
}

#[derive(Default)]
pub struct DcBlocker {
    x: f32,
    y: f32,
}

impl DcBlocker {
    pub fn process(&mut self, block: &mut [f32]) {
        for s in block {
            self.y = *s - self.x + 0.995 * self.y;
            self.x = *s;
            *s = self.y;
        }
    }
}

/// A short delay swept by a slow wave: chorus, or flanger with feedback.
struct Sweep {
    line: Box<[f32]>,
    write: usize,
    phase: f32,
    step: f32,
    base: f32,
    depth: f32,
    feedback: f32,
    mix: f32,
}

impl Sweep {
    fn new(rate_hz: f32, base_ms: f32, depth_ms: f32, feedback: f32, mix: f32, phase: f32) -> Self {
        let samples = |ms: f32| ms / 1000.0 * SR;
        Self {
            line: vec![0.0; samples(50.0) as usize].into_boxed_slice(),
            write: 0,
            phase,
            step: std::f32::consts::TAU * rate_hz.clamp(0.01, 20.0) / SR,
            base: samples(base_ms),
            depth: samples(depth_ms.clamp(0.0, base_ms - 0.1)),
            feedback: feedback.clamp(-0.95, 0.95),
            mix: mix.clamp(0.0, 1.0),
        }
    }

    fn process(&mut self, block: &mut [f32]) {
        let len = self.line.len();
        for s in block {
            self.phase = (self.phase + self.step) % std::f32::consts::TAU;
            let back = (self.base + self.depth * self.phase.sin()).max(1.0);
            let at = (self.write as f32 - back + len as f32) % len as f32;
            let (i, frac) = (at as usize % len, at.fract());
            let delayed = self.line[i] * (1.0 - frac) + self.line[(i + 1) % len] * frac;
            self.line[self.write] = *s + delayed * self.feedback;
            self.write = (self.write + 1) % len;
            *s += (delayed - *s) * self.mix;
        }
    }
}

enum Unit {
    Compressor(Box<[Compressor; 2]>),
    Eq(Box<[[Biquad; 3]; 2]>),
    Sweep([Sweep; 2]),
    Phaser([Box<Phaser>; 2]),
    Tremolo([Tremolo; 2]),
    Delay(Box<[Delay; 2]>, f32),
    Tape(Box<[TapeDelay; 2]>, f32),
    PingPong(PingPongDelay, f32),
    Reverb(Box<Reverb>, f32),
}

fn still(value: f32) -> AudioParam {
    AudioParam::Static(value)
}

fn seconds(ms: f32) -> AudioParam {
    still((ms / 1000.0).clamp(0.001, MAX_DELAY_SECONDS - 0.01))
}

/// How long echoes with this feedback take to fall 60 dB.
fn echo_seconds(ms: f32, feedback: f32) -> f32 {
    let repeats = if feedback > 0.0 { (0.001_f32.ln() / feedback.ln()).ceil() + 1.0 } else { 1.0 };
    repeats * ms / 1000.0
}

/// The pedal, and how long it can still be heard after its input stops.
fn build(kind: Kind, stereo: bool) -> Result<(Unit, f32), String> {
    fn pair<T>(mut make: impl FnMut(usize) -> T) -> [T; 2] {
        [make(0), make(1)]
    }
    fn at_rate<P: FrameProcessor<C>, C: infinitedsp_core::ChannelConfig>(mut p: P) -> P {
        p.set_sample_rate(SR);
        p
    }
    let unit = match kind {
        Kind::Compressor { threshold_db, ratio, attack_ms, release_ms, makeup_db } => (
            Unit::Compressor(Box::new(pair(|_| {
                let mut c = at_rate(Compressor::new(still(threshold_db), still(ratio.clamp(1.0, 100.0))));
                c.set_attack(still(attack_ms.clamp(0.1, 500.0)));
                c.set_release(still(release_ms.clamp(1.0, 2000.0)));
                c.set_makeup(still(makeup_db.clamp(-24.0, 24.0)));
                c
            }))),
            0.0,
        ),
        Kind::Eq { bass_db, mid_db, treble_db } => {
            let band = |shape, hz: f32, q: f32, db: f32| {
                let mut b = at_rate(Biquad::new(shape, still(hz), still(q)));
                b.set_gain(still(db.clamp(-18.0, 18.0)));
                b
            };
            let side = |_| {
                [
                    band(FilterType::LowShelf, 120.0, 0.7, bass_db),
                    band(FilterType::Peaking, 750.0, 0.7, mid_db),
                    band(FilterType::HighShelf, 3500.0, 0.7, treble_db),
                ]
            };
            (Unit::Eq(Box::new(pair(side))), 0.0)
        }
        // The sides sweep a quarter turn apart, for width
        Kind::Chorus { rate_hz, depth_ms, mix } => (
            Unit::Sweep(pair(|i| Sweep::new(rate_hz, 15.0, depth_ms, 0.0, mix, i as f32 * std::f32::consts::FRAC_PI_2))),
            0.05,
        ),
        Kind::Flanger { rate_hz, depth_ms, feedback, mix } => (
            Unit::Sweep(pair(|i| {
                Sweep::new(rate_hz, 3.0, depth_ms, feedback, mix, i as f32 * std::f32::consts::FRAC_PI_2)
            })),
            0.2,
        ),
        Kind::Phaser { rate_hz, feedback, mix } => (
            Unit::Phaser(pair(|_| {
                Box::new(at_rate(Phaser::new(
                    still(rate_hz.clamp(0.01, 20.0)),
                    still(300.0),
                    still(1600.0),
                    still(feedback.clamp(0.0, 0.9)),
                    still(mix.clamp(0.0, 1.0)),
                )))
            })),
            0.1,
        ),
        Kind::Tremolo { rate_hz, depth } => (
            Unit::Tremolo(pair(|_| {
                at_rate(Tremolo::new(still(rate_hz.clamp(0.1, 30.0)), still(depth.clamp(0.0, 1.0))))
            })),
            0.0,
        ),
        Kind::Delay { left_ms, right_ms, feedback, mix } => {
            let feedback = feedback.clamp(0.0, 0.9);
            let line = |ms| at_rate(Delay::new(MAX_DELAY_SECONDS, seconds(ms), still(feedback), still(1.0)));
            (
                Unit::Delay(Box::new([line(left_ms), line(right_ms)]), mix.clamp(0.0, 1.0)),
                echo_seconds(left_ms.max(right_ms), feedback),
            )
        }
        Kind::TapeDelay { time_ms, feedback, mix, drive } => {
            let feedback = feedback.clamp(0.0, 0.9);
            let lines = pair(|_| {
                let mut line =
                    at_rate(TapeDelay::new(MAX_DELAY_SECONDS, seconds(time_ms), still(feedback), still(1.0)));
                line.set_drive(still(drive.clamp(0.0, 4.0)));
                line
            });
            (Unit::Tape(Box::new(lines), mix.clamp(0.0, 1.0)), echo_seconds(time_ms, feedback))
        }
        Kind::PingPong { time_ms, feedback, mix } => {
            if !stereo {
                return Err("ping-pong goes after the amp".into());
            }
            let feedback = feedback.clamp(0.0, 0.9);
            let line = at_rate(PingPongDelay::new(MAX_DELAY_SECONDS, seconds(time_ms), still(feedback), still(1.0)));
            (Unit::PingPong(line, mix.clamp(0.0, 1.0)), echo_seconds(time_ms, feedback))
        }
        Kind::Reverb { size, damping, mix } => {
            if !stereo {
                return Err("reverb goes after the amp".into());
            }
            let size = size.clamp(0.0, 1.0);
            let reverb =
                at_rate(Reverb::new_with_params(still(size), still(damping.clamp(0.0, 1.0)), 0));
            (Unit::Reverb(Box::new(reverb), mix.clamp(0.0, 1.0)), 1.0 + 4.0 * size)
        }
    };
    Ok(unit)
}

/// Pedals in series. In front of the amp only the left side is used.
pub struct Chain {
    units: Vec<Unit>,
    stereo: bool,
    /// How long it can still be heard after its input stops.
    pub tail_samples: usize,
    scratch: Box<[f32]>,
}

impl Chain {
    pub fn new(pedals: &[Pedal], stereo: bool) -> Result<Self, String> {
        let mut units = Vec::new();
        let mut tail = 0.05;
        for pedal in pedals.iter().filter(|p| p.on) {
            let (unit, seconds) = build(pedal.kind, stereo)?;
            units.push(unit);
            tail += seconds;
        }
        let mut chain = Self {
            units,
            stereo,
            tail_samples: (tail.min(MAX_TAIL_SECONDS) * SR) as usize,
            scratch: vec![0.0; 2 * MAX_BLOCK].into_boxed_slice(),
        };
        // One largest block now grows everything the pedals grow lazily
        chain.process(&mut [0.0; MAX_BLOCK], &mut [0.0; MAX_BLOCK]);
        Ok(chain)
    }

    pub fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        let n = left.len();
        let sides = if self.stereo { 2 } else { 1 };
        for unit in &mut self.units {
            macro_rules! each_side {
                ($pair:expr) => {
                    for (p, side) in $pair.iter_mut().zip([&mut *left, &mut *right]).take(sides) {
                        p.process(side, 0);
                    }
                };
            }
            // These delays work in place: give them a copy, and add the echo to what was there
            macro_rules! echoes {
                ($lines:expr, $mix:expr) => {
                    for (line, side) in $lines.iter_mut().zip([&mut *left, &mut *right]).take(sides) {
                        let echo = &mut self.scratch[..n];
                        echo.copy_from_slice(side);
                        line.process(echo, 0);
                        for (s, e) in side.iter_mut().zip(echo) {
                            *s += *e * $mix;
                        }
                    }
                };
            }
            match unit {
                Unit::Compressor(p) => each_side!(p),
                Unit::Phaser(p) => each_side!(p),
                Unit::Tremolo(p) => each_side!(p),
                Unit::Eq(bands) => {
                    for (side, bands) in [&mut *left, &mut *right].into_iter().zip(bands.iter_mut()).take(sides) {
                        for band in bands {
                            band.process(side, 0);
                        }
                    }
                }
                Unit::Sweep(p) => {
                    for (p, side) in p.iter_mut().zip([&mut *left, &mut *right]).take(sides) {
                        p.process(side);
                    }
                }
                Unit::Delay(lines, mix) => echoes!(lines, *mix),
                Unit::Tape(lines, mix) => echoes!(lines, *mix),
                Unit::PingPong(line, mix) => {
                    // Fed on one side only, so the repeats bounce
                    let wet = &mut self.scratch[..2 * n];
                    for i in 0..n {
                        wet[2 * i] = 0.5 * (left[i] + right[i]);
                        wet[2 * i + 1] = 0.0;
                    }
                    line.process(wet, 0);
                    for i in 0..n {
                        left[i] += wet[2 * i] * *mix;
                        right[i] += wet[2 * i + 1] * *mix;
                    }
                }
                Unit::Reverb(reverb, mix) => {
                    let wet = &mut self.scratch[..2 * n];
                    for i in 0..n {
                        wet[2 * i] = left[i];
                        wet[2 * i + 1] = right[i];
                    }
                    reverb.process(wet, 0);
                    for i in 0..n {
                        left[i] += (wet[2 * i] - left[i]) * *mix;
                        right[i] += (wet[2 * i + 1] - right[i]) * *mix;
                    }
                }
            }
        }
    }
}
