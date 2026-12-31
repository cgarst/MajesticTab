//! The latency check: with a cable from the output to the input, clicks are sent out and timed on their way back,
//! through the streams the rig plays through. Nothing else is heard meanwhile, or the loop would feed itself.

use std::sync::atomic::Ordering::Relaxed;
use std::thread::sleep;
use std::time::Duration;

use serde::Serialize;

use crate::engine::SAMPLE_RATE;
use crate::live::Control;

const CLICKS: usize = 8;
const NEEDED: usize = 5;

#[derive(Debug, Serialize)]
pub struct Report {
    /// From the input jack to the output jack as the rig plays it, in milliseconds: the middle of the clicks' times.
    pub ms: f64,
    pub least_ms: f64,
    pub most_ms: f64,
    /// The share of the sound the output asked for, against what the input brought. Below 1 the driver skips.
    pub delivered: f64,
}

/// Silences the rig for the check, or lets it play again. Kept up while the cable is in.
pub fn hold(control: &Control, on: bool) {
    control.probing.store(on, Relaxed);
}

/// Sends the clicks and times them. The rig stays silent afterwards, until `hold(control, false)`. Blocks for seconds.
pub fn check(control: &Control) -> Result<Report, String> {
    hold(control, true);
    control.clicked_at.store(u64::MAX, Relaxed);
    sleep(Duration::from_millis(400));
    control.reset_input_peak();
    sleep(Duration::from_millis(500));
    let noise = control.input_peak();
    if noise > 0.05 {
        return Err("The input is not quiet. Unplug your guitar, and connect only the cable from the output.".into());
    }
    control.threshold.store((noise * 8.0).max(0.003).to_bits(), Relaxed);
    let count = || (control.captured.load(Relaxed), control.played.load(Relaxed));
    let before = count();
    let mut times = Vec::new();
    for _ in 0..CLICKS {
        control.clicked_at.store(u64::MAX, Relaxed);
        control.click.store(true, Relaxed);
        sleep(Duration::from_millis(600));
        let (sent, back) = (control.clicked_at.load(Relaxed), control.heard_at.load(Relaxed));
        if sent != u64::MAX && back != u64::MAX {
            let samples = back - sent + control.waited.load(Relaxed) as u64;
            times.push(samples as f64 * 1000.0 / f64::from(SAMPLE_RATE));
        }
    }
    control.clicked_at.store(u64::MAX, Relaxed);
    let after = count();
    if times.len() < NEEDED {
        return Err("The clicks did not come back. Check the cable, the input and your interface's gain.".into());
    }
    times.sort_by(f64::total_cmp);
    Ok(Report {
        ms: times[times.len() / 2],
        least_ms: times[0],
        most_ms: times[times.len() - 1],
        delivered: ((after.1 - before.1) as f64 / (after.0 - before.0).max(1) as f64).min(1.0),
    })
}
