//! The app's other sound, mixed into the rig's output. It comes from up to `SLOTS` sources, each at its own rate and on
//! its own clock, so each has a small buffer of its own and is resampled a little fast or slow to stay level with it.

use std::sync::atomic::{AtomicU32, Ordering::Relaxed};
use std::sync::{Arc, Mutex};

use ringbuf::traits::{Consumer, Observer, Producer, Split};
use ringbuf::{HeapCons, HeapProd, HeapRb};

use crate::engine::SAMPLE_RATE;

pub const SLOTS: usize = 8;

/// What is held back to ride out an uneven delivery.
const HELD_MS: u32 = 30;
/// The most a source is sped up or slowed to follow its clock: too little to hear.
const MOST_CORRECTION: f64 = 0.005;

type Frame = [f32; 2];

/// Where the sources are written. Not for the audio thread.
pub struct Feed {
    slots: Vec<(Mutex<HeapProd<Frame>>, Arc<AtomicU32>)>,
}

impl Feed {
    /// Adds interleaved stereo at `rate` to a source. What does not fit is dropped.
    pub fn push(&self, slot: usize, rate: u32, samples: &[f32]) {
        let Some((ring, told)) = self.slots.get(slot) else { return };
        if !(8_000..=192_000).contains(&rate) {
            return;
        }
        told.store(rate, Relaxed);
        if let Ok(mut ring) = ring.lock() {
            ring.push_iter(samples.chunks_exact(2).map(|s| [s[0], s[1]]));
        }
    }
}

struct Source {
    ring: HeapCons<Frame>,
    rate: Arc<AtomicU32>,
    /// Two frames on each side of the one being played, for the curve between them.
    near: [Frame; 4],
    at: f64,
    /// How full the buffer has been lately, in frames.
    level: f64,
    playing: bool,
}

/// The reading end, run on the audio thread: it neither blocks nor allocates.
pub(crate) struct Mix {
    sources: Vec<Source>,
}

pub(crate) fn channel() -> (Arc<Feed>, Mix) {
    let (mut slots, mut sources) = (Vec::new(), Vec::new());
    for _ in 0..SLOTS {
        let (tx, rx) = HeapRb::<Frame>::new(SAMPLE_RATE as usize / 2).split();
        let rate = Arc::new(AtomicU32::new(SAMPLE_RATE));
        slots.push((Mutex::new(tx), rate.clone()));
        sources.push(Source { ring: rx, rate, near: [[0.0; 2]; 4], at: 0.0, level: 0.0, playing: false });
    }
    (Arc::new(Feed { slots }), Mix { sources })
}

impl Mix {
    /// Adds every source into interleaved stereo at the engine's rate.
    pub(crate) fn add(&mut self, out: &mut [f32], gain: f32) {
        for source in &mut self.sources {
            source.add(out, gain);
        }
    }
}

impl Source {
    fn add(&mut self, out: &mut [f32], gain: f32) {
        let rate = self.rate.load(Relaxed);
        let held = (rate * HELD_MS / 1000) as usize;
        if !self.playing {
            if self.ring.occupied_len() < held {
                return;
            }
            self.playing = true;
            self.level = held as f64;
        }
        // A long stall on the other side must not become a long delay here
        if self.ring.occupied_len() > 5 * held {
            self.ring.skip(self.ring.occupied_len() - held);
            self.level = held as f64;
        }
        self.level += 0.02 * (self.ring.occupied_len() as f64 - self.level);
        let correction = ((self.level - held as f64) / held as f64 * 0.01).clamp(-MOST_CORRECTION, MOST_CORRECTION);
        let step = f64::from(rate) / f64::from(SAMPLE_RATE) * (1.0 + correction);
        for frame in out.chunks_exact_mut(2) {
            while self.at >= 1.0 {
                let Some(next) = self.ring.try_pop() else {
                    self.playing = false;
                    return;
                };
                self.near = [self.near[1], self.near[2], self.near[3], next];
                self.at -= 1.0;
            }
            let t = self.at as f32;
            for (side, out) in frame.iter_mut().enumerate() {
                let [a, b, c, d] = [self.near[0][side], self.near[1][side], self.near[2][side], self.near[3][side]];
                // Catmull-Rom
                let s = b + 0.5 * t * (c - a + t * (2.0 * a - 5.0 * b + 4.0 * c - d + t * (3.0 * (b - c) + d - a)));
                *out = (*out + gain * s).clamp(-1.0, 1.0);
            }
            self.at += step;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feeds a tone from a clock running `drift` fast, and plays ten seconds of it.
    fn play(rate: u32, drift: f64) -> Vec<f32> {
        let (feed, mut mix) = channel();
        let (mut sent, mut owed, mut heard) = (0u64, 0.0, Vec::new());
        for _ in 0..3750 {
            owed += 128.0 * f64::from(rate) / 48_000.0 * (1.0 + drift);
            while owed >= 256.0 {
                let block: Vec<f32> = (sent..sent + 256)
                    .flat_map(|i| {
                        let s = (std::f64::consts::TAU * 440.0 * i as f64 / f64::from(rate)).sin() as f32 * 0.5;
                        [s, s]
                    })
                    .collect();
                feed.push(0, rate, &block);
                sent += 256;
                owed -= 256.0;
            }
            let mut out = [0.0; 256];
            mix.add(&mut out, 1.0);
            heard.extend(out.iter().step_by(2));
        }
        heard
    }

    #[test]
    fn a_source_on_its_own_clock_plays_without_gaps() {
        for (rate, drift) in [(48_000, 0.0), (44_100, 0.0), (48_000, 0.002), (44_100, -0.002)] {
            let heard = play(rate, drift);
            let steady = &heard[4_800..];
            // A gap or a skip shows as a step far larger than a 440 Hz sine's
            let largest = steady.windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0, f32::max);
            assert!(largest < 0.04, "{rate} {drift}: step of {largest}");
            let crossings = steady.windows(2).filter(|w| w[0] < 0.0 && w[1] >= 0.0).count() as f64;
            let pitch = crossings * 48_000.0 / steady.len() as f64;
            assert!((pitch - 440.0).abs() < 3.0, "{rate} {drift}: {pitch} Hz");
        }
    }
}
