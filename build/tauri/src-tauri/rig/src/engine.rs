//! The signal path: pitch shift, then the preset's gate, front pedals, amp capture, cabinet, level and
//! back pedals.
//!
//! Switching: the incoming amp first runs unheard (an idle capture holds old audio and sounds wrong for its first
//! tens of milliseconds), then the two cross fade. Each preset has its own pedals, so the one being left keeps
//! the echoes and reverb after its amp while they die away.

use crate::cab::Cab;
use crate::calibration::Calibration;
use crate::fx::{Chain, DcBlocker, Gate};
use crate::preset::Preset;
use crate::shift::PitchShift;

pub const SAMPLE_RATE: u32 = 48_000;
/// The largest block `process` takes in one piece.
pub const MAX_BLOCK: usize = 2048;

const PRE_ROLL: usize = SAMPLE_RATE as usize / 10; // 100 ms
const CROSS_FADE: usize = SAMPLE_RATE as usize / 50; // 20 ms
/// Loudness every capture is brought to, from the figure in its file.
const TARGET_LOUDNESS: f32 = -18.0;

fn from_db(db: f32) -> f32 {
    10f32.powf(db / 20.0)
}

struct Amp {
    gate: Gate,
    pedals: Chain,
    model: Option<nam_rs::Model>,
    /// The level the capture was made at, when its file says.
    captured_dbu: Option<f32>,
    /// Calibration comes first, so the gate and front pedals see the same level on every interface.
    input: f32,
    /// The preset's own extra level into the capture.
    drive: f32,
    cab: Option<Cab>,
    dc: DcBlocker,
    level: f32,
}

impl Amp {
    fn process(&mut self, block: &mut [f32]) {
        for s in &mut *block {
            *s *= self.input;
        }
        self.gate.process(block);
        // In front of the amp only the left side is used
        self.pedals.process(block, &mut [0.0; MAX_BLOCK][..block.len()]);
        for s in &mut *block {
            *s *= self.drive;
        }
        if let Some(model) = &mut self.model {
            model.process_buffer(block);
        }
        if let Some(cab) = &mut self.cab {
            cab.process(block);
        }
        self.dc.process(block);
        for s in block {
            *s *= self.level;
        }
    }
}

/// The preset's capture, and the gain in dB that brings it to the common loudness.
fn load(p: &Preset) -> Result<(Option<nam_rs::Model>, f32), String> {
    if p.nam.as_os_str().is_empty() {
        return Ok((None, 0.0));
    }
    let name = &p.name;
    let fail = |e: nam_rs::Error| format!("{name}: {e}");
    let file = nam_rs::NamModel::from_file(&p.nam).map_err(fail)?;
    let rate = file.expected_sample_rate();
    if rate != f64::from(SAMPLE_RATE) {
        return Err(format!("{name}: the capture is made for {rate} Hz, the rig runs at {SAMPLE_RATE}"));
    }
    let model = nam_rs::Model::from_nam(&file).map_err(fail)?;
    let matching = TARGET_LOUDNESS - model.loudness().unwrap_or(TARGET_LOUDNESS);
    Ok((Some(model), matching))
}

struct Slot {
    amp: Amp,
    after: Chain,
    /// Samples of tail still to be played after being left.
    tail_left: usize,
}

#[derive(Clone, Copy)]
enum Switch {
    Settled,
    PreRoll { to: usize, done: usize },
    Fade { to: usize, done: usize },
}

pub struct Engine {
    shift: PitchShift,
    slots: Vec<Slot>,
    active: usize,
    wanted: usize,
    switch: Switch,
}

impl Engine {
    /// Loads every preset. Allocates and parses: call it off the audio thread.
    pub fn new(presets: &[Preset]) -> Result<Self, String> {
        if presets.is_empty() {
            return Err("no presets".into());
        }
        let slots = presets
            .iter()
            .map(|p| {
                let (model, matching) = load(p)?;
                let captured_dbu = model.as_ref().and_then(|m| m.input_level_dbu());
                let cab = (!p.cab.as_os_str().is_empty())
                    .then(|| Cab::open(&p.cab).map_err(|e| format!("{}: {e}", p.name)))
                    .transpose()?;
                let gate = Gate::new(from_db(p.gate_db));
                let chain = |pedals, stereo| Chain::new(pedals, stereo).map_err(|e| format!("{}: {e}", p.name));
                let level = from_db(matching + p.level_db);
                let amp = Amp {
                    gate,
                    pedals: chain(&p.pre, false)?,
                    model,
                    captured_dbu,
                    input: 1.0,
                    drive: from_db(p.input_db),
                    cab,
                    dc: DcBlocker::default(),
                    level,
                };
                Ok(Slot { amp, after: chain(&p.post, true)?, tail_left: 0 })
            })
            .collect::<Result<Vec<_>, String>>()?;
        Ok(Self { shift: PitchShift::new(), slots, active: 0, wanted: 0, switch: Switch::Settled })
    }

    /// Starts on a preset with its capture already settled, for an engine about to take over. Off the audio thread.
    pub fn start_at(&mut self, preset: usize) {
        if preset < self.slots.len() {
            (self.active, self.wanted, self.switch) = (preset, preset, Switch::Settled);
        }
        let (silence, mut out) = ([0.0; 512], [0.0; 1024]);
        for _ in 0..PRE_ROLL.div_ceil(silence.len()) {
            self.process(&silence, &mut out);
        }
    }

    /// Asks for a preset. Safe on the audio thread; a request made during a switch follows it.
    pub fn select(&mut self, preset: usize) {
        if preset < self.slots.len() {
            self.wanted = preset;
        }
    }

    /// Sets the gain on the guitar's signal for this device and interface. Does not allocate.
    pub fn calibrate(&mut self, calibration: Calibration) {
        for slot in &mut self.slots {
            let amp = &mut slot.amp;
            amp.input = from_db(calibration.gain_db(amp.captured_dbu));
        }
    }

    /// Shifts the guitar by this many semitones before everything else, to match a tab's tuning.
    pub fn set_transpose(&mut self, semitones: i32) {
        self.shift.set(semitones);
    }

    /// The preset being heard.
    pub fn active(&self) -> usize {
        self.active
    }

    /// Mono `input` to interleaved stereo `out` (twice as long). Does not allocate.
    pub fn process(&mut self, input: &[f32], out: &mut [f32]) {
        for (input, out) in input.chunks(MAX_BLOCK).zip(out.chunks_mut(2 * MAX_BLOCK)) {
            self.block(input, out);
        }
    }

    fn block(&mut self, input: &[f32], out: &mut [f32]) {
        let n = input.len();
        out.fill(0.0);
        let mut shifted = [0.0; MAX_BLOCK];
        shifted[..n].copy_from_slice(input);
        self.shift.process(&mut shifted[..n]);
        let input = &shifted[..n];
        if matches!(self.switch, Switch::Settled) && self.wanted != self.active {
            self.switch = Switch::PreRoll { to: self.wanted, done: 0 };
        }
        let mut current = [0.0; MAX_BLOCK];
        current[..n].copy_from_slice(input);
        self.slots[self.active].amp.process(&mut current[..n]);
        let mut incoming = [0.0; MAX_BLOCK];
        incoming[..n].copy_from_slice(input);

        let (from, mut entering) = (self.active, None);
        match self.switch {
            Switch::Settled => {}
            Switch::PreRoll { to, done } => {
                self.slots[to].amp.process(&mut incoming[..n]);
                let done = done + n;
                self.switch = if done >= PRE_ROLL { Switch::Fade { to, done: 0 } } else { Switch::PreRoll { to, done } };
            }
            Switch::Fade { to, done } => {
                self.slots[to].amp.process(&mut incoming[..n]);
                for i in 0..n {
                    // Equal power
                    let t = ((done + i) as f32 / CROSS_FADE as f32).min(1.0) * std::f32::consts::FRAC_PI_2;
                    current[i] *= t.cos();
                    incoming[i] *= t.sin();
                }
                entering = Some(to);
                let done = done + n;
                if done >= CROSS_FADE {
                    self.slots[from].tail_left = self.slots[from].after.tail_samples;
                    self.slots[to].tail_left = 0;
                    self.active = to;
                    self.switch = Switch::Settled;
                } else {
                    self.switch = Switch::Fade { to, done };
                }
            }
        }

        play(&mut self.slots[from].after, &current[..n], out);
        if let Some(to) = entering {
            play(&mut self.slots[to].after, &incoming[..n], out);
        }
        let silence = [0.0; MAX_BLOCK];
        for (i, slot) in self.slots.iter_mut().enumerate() {
            if i != from && Some(i) != entering && slot.tail_left > 0 {
                play(&mut slot.after, &silence[..n], out);
                slot.tail_left = slot.tail_left.saturating_sub(n);
            }
        }
        for s in out {
            *s = limit(*s);
        }
    }
}

/// Runs a mono amp sound through the pedals after it and adds the result to the interleaved stereo `out`.
fn play(pedals: &mut Chain, input: &[f32], out: &mut [f32]) {
    let n = input.len();
    let (mut left, mut right) = ([0.0; MAX_BLOCK], [0.0; MAX_BLOCK]);
    left[..n].copy_from_slice(input);
    right[..n].copy_from_slice(input);
    pedals.process(&mut left[..n], &mut right[..n]);
    for i in 0..n {
        out[2 * i] += left[i];
        out[2 * i + 1] += right[i];
    }
}

/// Leaves everything under 0.9 alone and bends the rest so it never reaches full scale.
fn limit(x: f32) -> f32 {
    let a = x.abs();
    if a <= 0.9 { x } else { (0.9 + 0.1 * ((a - 0.9) / 0.1).tanh()).copysign(x) }
}
