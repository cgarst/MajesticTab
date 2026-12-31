//! Pitch shift for playing along in another tuning, made for low latency.
//!
//! A read point runs through a short delay line slower or faster than the writing. When it drifts too far it jumps
//! back to the place in the last few milliseconds whose waveform best matches where it is, and cross fades, so the
//! jump falls a whole number of periods back. The crate's FFT shifter is too coarse for low guitar notes and adds
//! more than 20 ms; its grain shifter jumps blindly and warbles.

const SIZE: usize = 8192;
/// Nearest and furthest the read point gets behind the writing, in samples (3 and 28 ms). Shorter is quicker but
/// tears chords apart, whose two notes only line up again after a long stretch.
const NEAR: f64 = 144.0;
const FAR: f64 = 1344.0;
/// Shortest jump, and how much waveform is compared when choosing one.
const MIN_JUMP: f64 = 192.0;
const WINDOW: usize = 512;
const FADE: usize = 256;
/// How far below the best match a nearer one may score and still be taken.
const SLACK: f32 = 0.08;

pub struct PitchShift {
    line: Box<[f32]>,
    write: usize,
    delay: f64,
    previous: f64,
    fading: usize,
    semitones: i32,
    ratio: f64,
    /// How fast the faded-out read point still moves against the writing.
    drift: f64,
}

impl Default for PitchShift {
    fn default() -> Self {
        Self::new()
    }
}

impl PitchShift {
    pub fn new() -> Self {
        Self {
            line: vec![0.0; SIZE].into_boxed_slice(),
            write: 0,
            delay: (NEAR + FAR) / 2.0,
            previous: 0.0,
            fading: 0,
            semitones: 0,
            ratio: 1.0,
            drift: 0.0,
        }
    }

    /// From an octave down to an octave up. 0 passes the signal through with no delay. A change is cross faded.
    pub fn set(&mut self, semitones: i32) {
        let semitones = semitones.clamp(-12, 12);
        if semitones != self.semitones {
            // What was being heard fades out: the dry signal (no delay) or the old shift
            self.previous = if self.semitones == 0 { 0.0 } else { self.delay };
            self.drift = 1.0 - self.ratio;
            self.fading = FADE;
            if self.semitones == 0 {
                self.delay = (NEAR + FAR) / 2.0;
            }
            self.semitones = semitones;
            self.ratio = 2f64.powf(f64::from(semitones) / 12.0);
        }
    }

    /// How far behind the input the output is now, in samples.
    pub fn delay_samples(&self) -> f64 {
        if self.semitones == 0 { 0.0 } else { self.delay }
    }

    pub fn process(&mut self, block: &mut [f32]) {
        for s in block {
            self.line[self.write] = *s;
            if self.semitones != 0 || self.fading > 0 {
                let mut out = if self.semitones == 0 { *s } else { self.read(self.delay) };
                if self.fading > 0 {
                    let old = self.fading as f32 / FADE as f32;
                    let faded = if self.previous == 0.0 { *s } else { self.read(self.previous) };
                    out += (faded - out) * old;
                    if self.previous != 0.0 {
                        self.previous += self.drift;
                    }
                    self.fading -= 1;
                }
                *s = out;
                if self.semitones != 0 {
                    self.delay += 1.0 - self.ratio;
                }
                if self.semitones != 0 && self.fading == 0 {
                    if self.delay > FAR {
                        self.jump(NEAR, self.delay - MIN_JUMP);
                    } else if self.delay < NEAR {
                        self.jump(self.delay + MIN_JUMP, FAR);
                    }
                }
            }
            self.write = (self.write + 1) % SIZE;
        }
    }

    /// The signal `back` samples ago, with a four-point curve between samples.
    fn read(&self, back: f64) -> f32 {
        let at = (self.write + SIZE) as f64 - back.max(2.0);
        let i = at as usize;
        let t = at.fract() as f32;
        let [a, b, c, d] = [i - 1, i, i + 1, i + 2].map(|k| self.line[k % SIZE]);
        b + 0.5
            * t
            * (c - a + t * (2.0 * a - 5.0 * b + 4.0 * c - d + t * (3.0 * (b - c) + d - a)))
    }

    /// Moves the read point to the best-matching delay between `from` and `to`.
    fn jump(&mut self, from: f64, to: f64) {
        let here = self.delay as usize;
        let score = |delay: usize| {
            let (mut dot, mut energy) = (0.0f32, 1e-9f32);
            for k in (0..WINDOW).step_by(2) {
                let a = self.line[(self.write + 2 * SIZE - here - k) % SIZE];
                let b = self.line[(self.write + 2 * SIZE - delay - k) % SIZE];
                dot += a * b;
                energy += b * b;
            }
            dot / energy.sqrt()
        };
        let (from, to) = (from as usize, to.max(from) as usize);
        let mut scores = [0.0f32; SIZE / 8];
        let steps = ((to - from) / 4 + 1).min(scores.len());
        for (i, s) in scores[..steps].iter_mut().enumerate() {
            *s = score(from + 4 * i);
        }
        // The most recent of the good matches, not only the very best: less delay for the same sound
        let top = scores[..steps].iter().copied().fold(f32::MIN, f32::max);
        let good = top - top.abs() * SLACK;
        let mut i = scores[..steps].iter().position(|&s| s >= good).unwrap_or(0);
        while i + 1 < steps && scores[i + 1] > scores[i] {
            i += 1;
        }
        let coarse = from + 4 * i;
        let best = (coarse.saturating_sub(3).max(from)..=(coarse + 3).min(to))
            .map(|d| (score(d), d))
            .max_by(|a, b| a.0.total_cmp(&b.0))
            .map_or(coarse, |(_, d)| d);
        self.previous = self.delay;
        self.drift = 1.0 - self.ratio;
        // Keep the fraction, so the two read points stay in step
        self.delay = best as f64 + self.delay.fract();
        self.fading = FADE;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_change_of_shift_does_not_click() {
        let mut shift = PitchShift::new();
        let (mut n, mut last, mut worst) = (0usize, 0.0f32, 0.0f32);
        for semitones in [0, -7, 0, -3, -7, 0] {
            shift.set(semitones);
            let mut block: Vec<f32> = (n..n + 4800).map(|i| 0.5 * (i as f32 * 0.02).sin()).collect();
            n += block.len();
            shift.process(&mut block);
            for x in block {
                worst = worst.max((x - last).abs());
                last = x;
            }
        }
        // The sine's own largest step is 0.01
        assert!(worst < 0.03, "a step of {worst}");
    }
}
