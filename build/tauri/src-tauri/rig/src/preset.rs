//! What a preset holds: the amp capture, the cabinet and the pedals before and after it. Paths are on this device; a preset is
//! never put into a song pack.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Preset {
    pub name: String,
    /// The `.nam` capture. It must expect 48 kHz, and include the cabinet unless `cab` is set. Empty for no amp: the guitar goes straight
    /// to the pedals.
    #[serde(default)]
    pub nam: PathBuf,
    /// The cabinet's impulse response (a WAV file), after the amp. Empty when the capture includes the cabinet.
    #[serde(default)]
    pub cab: PathBuf,
    /// Noise gate threshold before everything else, in dBFS.
    #[serde(default = "default_gate")]
    pub gate_db: f32,
    /// Extra level into the amp, on top of the calibration: more is more drive.
    #[serde(default)]
    pub input_db: f32,
    /// Level after the amp, on top of the loudness matching.
    #[serde(default)]
    pub level_db: f32,
    /// Pedals in front of the amp, in order. Mono; reverb and ping-pong cannot go here.
    #[serde(default)]
    pub pre: Vec<Pedal>,
    /// Pedals after the amp, in order. Stereo.
    #[serde(default)]
    pub post: Vec<Pedal>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct Pedal {
    #[serde(flatten)]
    pub kind: Kind,
    #[serde(default = "yes")]
    pub on: bool,
}

impl From<Kind> for Pedal {
    fn from(kind: Kind) -> Self {
        Self { kind, on: true }
    }
}

/// Each pedal and its knobs. A knob left out takes the value here.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Kind {
    Compressor {
        #[serde(default = "n24")]
        threshold_db: f32,
        #[serde(default = "p4")]
        ratio: f32,
        #[serde(default = "p10")]
        attack_ms: f32,
        #[serde(default = "p100")]
        release_ms: f32,
        #[serde(default)]
        makeup_db: f32,
    },
    Eq {
        #[serde(default)]
        bass_db: f32,
        #[serde(default)]
        mid_db: f32,
        #[serde(default)]
        treble_db: f32,
    },
    Chorus {
        #[serde(default = "p1_5")]
        rate_hz: f32,
        #[serde(default = "p1")]
        depth_ms: f32,
        #[serde(default = "half")]
        mix: f32,
    },
    Flanger {
        #[serde(default = "quarter")]
        rate_hz: f32,
        #[serde(default = "p2")]
        depth_ms: f32,
        #[serde(default = "half")]
        feedback: f32,
        #[serde(default = "half")]
        mix: f32,
    },
    Phaser {
        #[serde(default = "half")]
        rate_hz: f32,
        #[serde(default = "half")]
        feedback: f32,
        #[serde(default = "half")]
        mix: f32,
    },
    Tremolo {
        #[serde(default = "p5")]
        rate_hz: f32,
        #[serde(default = "half")]
        depth: f32,
    },
    /// Two delay lines, one to each side.
    Delay {
        #[serde(default = "p375")]
        left_ms: f32,
        #[serde(default = "p375")]
        right_ms: f32,
        #[serde(default = "third")]
        feedback: f32,
        #[serde(default = "quarter")]
        mix: f32,
    },
    TapeDelay {
        #[serde(default = "p375")]
        time_ms: f32,
        #[serde(default = "third")]
        feedback: f32,
        #[serde(default = "quarter")]
        mix: f32,
        #[serde(default = "fifth")]
        drive: f32,
    },
    /// Echoes that alternate between the sides.
    PingPong {
        #[serde(default = "p375")]
        time_ms: f32,
        #[serde(default = "third")]
        feedback: f32,
        #[serde(default = "quarter")]
        mix: f32,
    },
    Reverb {
        #[serde(default = "half")]
        size: f32,
        #[serde(default = "half")]
        damping: f32,
        #[serde(default = "quarter")]
        mix: f32,
    },
}

fn yes() -> bool {
    true
}

macro_rules! defaults {
    ($($name:ident = $value:expr),* $(,)?) => { $(fn $name() -> f32 { $value })* };
}
defaults!(
    default_gate = -60.0, n24 = -24.0, p4 = 4.0, p10 = 10.0, p100 = 100.0, p1 = 1.0, p1_5 = 1.5, p2 = 2.0, p5 = 5.0,
    p375 = 375.0, half = 0.5, third = 0.35, quarter = 0.25, fifth = 0.2,
);
