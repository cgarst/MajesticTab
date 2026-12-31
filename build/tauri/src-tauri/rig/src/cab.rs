//! The speaker cabinet: the amp's sound convolved with an impulse response from a WAV file, for captures of an amp
//! head alone. Only the start of the response is used, short enough to convolve directly.

use std::path::Path;

use crate::engine::SAMPLE_RATE;

/// About 43 ms: a cabinet has died away by then.
const TAPS: usize = 2048;
/// Summed side by side, so the compiler can use the processor's vector units.
const LANES: usize = 16;
const MAX_FILE: u64 = 1 << 20;

pub struct Cab {
    /// The response, last sample first.
    taps: Vec<f32>,
    /// The latest `TAPS` input samples, written twice so that they are always in one piece.
    history: Vec<f32>,
    at: usize,
}

impl Cab {
    /// Reads and prepares a response. Allocates: call it off the audio thread.
    pub fn open(path: &Path) -> Result<Self, String> {
        let size = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
        if size > MAX_FILE {
            return Err("the cabinet file is over 1 MB".into());
        }
        let (mut response, rate) = read_wav(&std::fs::read(path).map_err(|e| e.to_string())?)?;
        if rate != SAMPLE_RATE {
            response = resample(&response, rate);
        }
        Self::new(response)
    }

    fn new(mut taps: Vec<f32>) -> Result<Self, String> {
        taps.resize(TAPS, 0.0);
        let fade = TAPS / 4;
        for i in 0..fade {
            let t = (i + 1) as f32 / fade as f32 * std::f32::consts::FRAC_PI_2;
            taps[TAPS - fade + i] *= t.cos();
        }
        let gain = guitar_gain(&taps);
        if !(gain.is_finite() && gain > 1e-9) {
            return Err("the cabinet file is silent".into());
        }
        for s in &mut taps {
            *s /= gain;
        }
        taps.reverse();
        Ok(Self { taps, history: vec![0.0; 2 * TAPS], at: 0 })
    }

    /// Does not allocate.
    pub fn process(&mut self, block: &mut [f32]) {
        for s in block {
            self.history[self.at] = *s;
            self.history[self.at + TAPS] = *s;
            self.at = (self.at + 1) % TAPS;
            let window = &self.history[self.at..self.at + TAPS];
            let mut sums = [0.0f32; LANES];
            for (w, t) in window.chunks_exact(LANES).zip(self.taps.chunks_exact(LANES)) {
                for i in 0..LANES {
                    sums[i] += w[i] * t[i];
                }
            }
            *s = sums.iter().sum();
        }
    }
}

/// The response's level where a guitar is, 80 Hz to 5 kHz with each octave counted alike, so that changing cabinets
/// does not change the loudness much.
fn guitar_gain(taps: &[f32]) -> f32 {
    const POINTS: usize = 48;
    let power: f32 = (0..POINTS)
        .map(|k| {
            let hz = 80.0 * (5000.0f32 / 80.0).powf(k as f32 / (POINTS - 1) as f32);
            let step = std::f64::consts::TAU * f64::from(hz) / f64::from(SAMPLE_RATE);
            let (re, im) = taps.iter().enumerate().fold((0.0, 0.0), |(re, im), (n, &s)| {
                let (sin, cos) = (step * n as f64).sin_cos();
                (re + f64::from(s) * cos, im + f64::from(s) * sin)
            });
            (re * re + im * im) as f32
        })
        .sum();
    (power / POINTS as f32).sqrt()
}

/// To the rig's rate, with a windowed sinc.
fn resample(input: &[f32], rate: u32) -> Vec<f32> {
    const HALF: f64 = 16.0;
    let step = f64::from(rate) / f64::from(SAMPLE_RATE);
    let cutoff = (1.0 / step).min(1.0);
    let length = ((input.len() as f64 / step).ceil() as usize).min(TAPS);
    (0..length)
        .map(|n| {
            let centre = n as f64 * step;
            let reach = HALF / cutoff;
            let from = (centre - reach).ceil().max(0.0) as usize;
            let to = ((centre + reach).floor() as usize + 1).min(input.len());
            let sum: f64 = (from..to)
                .map(|i| {
                    let x = (i as f64 - centre) * cutoff;
                    let sinc = if x.abs() < 1e-9 { 1.0 } else { (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x) };
                    let window = 0.5 + 0.5 * (std::f64::consts::PI * x / HALF).cos();
                    f64::from(input[i]) * sinc * window * cutoff
                })
                .sum();
            sum as f32
        })
        .collect()
}

/// The first channel of a WAV file (PCM of 16, 24 or 32 bits, or 32-bit float) and its sample rate.
fn read_wav(bytes: &[u8]) -> Result<(Vec<f32>, u32), String> {
    let bad = || "not a WAV file the rig can read".to_string();
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(bad());
    }
    let u16_at = |b: &[u8], i: usize| u16::from_le_bytes([b[i], b[i + 1]]);
    let u32_at = |b: &[u8], i: usize| u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
    let (mut format, mut data) = (None, None);
    let mut at = 12;
    while at + 8 <= bytes.len() {
        let size = u32_at(bytes, at + 4) as usize;
        let body = &bytes[at + 8..(at + 8).saturating_add(size).min(bytes.len())];
        match &bytes[at..at + 4] {
            b"fmt " if body.len() >= 16 => {
                let mut kind = u16_at(body, 0);
                // Extensible: the real kind starts the sub-format
                if kind == 0xfffe && body.len() >= 26 {
                    kind = u16_at(body, 24);
                }
                format = Some((kind, usize::from(u16_at(body, 2)), u32_at(body, 4), u16_at(body, 14)));
            }
            b"data" => data = Some(body),
            _ => {}
        }
        at = (at + 8).saturating_add(size + (size & 1));
    }
    let (Some((kind, channels, rate, bits)), Some(data)) = (format, data) else { return Err(bad()) };
    let sample: fn(&[u8]) -> f32 = match (kind, bits) {
        (1, 16) => |b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0,
        (1, 24) => |b| (i32::from_le_bytes([0, b[0], b[1], b[2]]) >> 8) as f32 / 8_388_608.0,
        (1, 32) => |b| i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32 / 2_147_483_648.0,
        (3, 32) => |b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        _ => return Err(bad()),
    };
    if channels == 0 || !(8_000..=384_000).contains(&rate) {
        return Err(bad());
    }
    let width = usize::from(bits / 8);
    let samples: Vec<f32> = data.chunks_exact(width * channels).map(|frame| sample(&frame[..width])).collect();
    if samples.is_empty() || samples.iter().any(|s| !s.is_finite()) {
        return Err(bad());
    }
    Ok((samples, rate))
}
