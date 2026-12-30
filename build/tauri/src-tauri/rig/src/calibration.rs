//! Matching the guitar to the captures. A capture reacts to level as its amp did, so the same guitar through more or
//! less interface gain sounds like a different amount of drive.

use serde::{Deserialize, Serialize};

/// Where the hardest strum should peak, in dBFS, when the interface's level in volts is not known. A working figure,
/// to be tuned by ear.
const TARGET_PEAK_DB: f32 = -12.0;

/// Belongs to the device and its interface, not to a preset. Both knobs hold only while the interface's gain does.
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
pub struct Calibration {
    /// Gain from the interface into the captures.
    #[serde(default)]
    pub input_db: f32,
    /// The voltage at which the interface reaches full scale, in dBu, from its manual at the gain in use. With a
    /// capture that says what level it was made at, this gives the exact gain, and `input_db` is not used for it.
    #[serde(default)]
    pub interface_dbu: Option<f32>,
}

impl Calibration {
    /// The gain for a capture made at `captured_dbu`.
    pub fn gain_db(&self, captured_dbu: Option<f32>) -> f32 {
        let gain = match (self.interface_dbu, captured_dbu) {
            (Some(interface), Some(capture)) => interface - capture,
            _ => self.input_db,
        };
        gain.clamp(-36.0, 36.0)
    }
}

/// What a few seconds of hard strumming says about the input.
#[derive(Debug, PartialEq)]
pub enum Measured {
    Silent,
    /// The interface ran out of range: its gain knob has to come down first.
    Clipped,
    /// The `input_db` that brings this peak to the target.
    Gain(f32),
}

pub fn measure(peak: f32) -> Measured {
    if peak < 0.01 {
        Measured::Silent
    } else if peak >= 0.98 {
        Measured::Clipped
    } else {
        Measured::Gain((TARGET_PEAK_DB - 20.0 * peak.log10()).round())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_weak_guitar_is_turned_up_and_clipping_is_refused() {
        assert_eq!(measure(0.125), Measured::Gain(6.0));
        assert_eq!(measure(1.0), Measured::Clipped);
        assert_eq!(measure(0.001), Measured::Silent);
    }

    #[test]
    fn levels_in_dbu_win_when_both_are_known() {
        let c = Calibration { input_db: 6.0, interface_dbu: Some(15.0) };
        assert_eq!(c.gain_db(Some(12.0)), 3.0);
        assert_eq!(c.gain_db(None), 6.0);
    }
}
