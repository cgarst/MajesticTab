//! Plays the rig from a terminal.
//!
//!   rig-play <presets.json> [--device NAME] [--input NAME] [--output NAME] [--channel 1] [--buffer 64]
//!            [--transpose SEMITONES] [--cycle SECONDS] [--check]
//!            [--calibrate] [--input-db DB] [--interface-dbu DBU]
//!
//! Type a preset's number and Enter to switch, `t -1` to shift the pitch, `i 6` to set the input gain, q to stop.
//! `--calibrate` measures your hardest strumming and saves the gain beside the presets file. `--cycle` switches by itself; `--check` opens no device
//! and reports each preset's level and the time taken.

use std::sync::atomic::Ordering::Relaxed;
use std::time::{Duration, Instant};

use rig::calibration::{Measured, measure};
use rig::{Calibration, Engine, Preset, SAMPLE_RATE, live};

fn main() {
    if let Err(e) = run() {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let path = args.next().ok_or("usage: rig-play <presets.json> [options]")?;
    let saved = std::path::Path::new(&path).with_extension("calibration.json");
    let mut options = live::Options {
        calibration: match std::fs::read_to_string(&saved) {
            Ok(text) => serde_json::from_str(&text).map_err(|e| format!("{}: {e}", saved.display()))?,
            Err(_) => Calibration::default(),
        },
        input: String::new(),
        output: String::new(),
        channel: 0,
        buffer: 64,
    };
    let mut calibrate = false;
    let (mut cycle, mut check, mut transpose) = (None, false, 0);
    while let Some(arg) = args.next() {
        let mut value = || args.next().ok_or(format!("{arg} needs a value"));
        match arg.as_str() {
            "--device" => {
                options.input = value()?;
                options.output = options.input.clone();
            }
            "--input" => options.input = value()?,
            "--output" => options.output = value()?,
            "--channel" => options.channel = value()?.parse::<usize>().map_err(|e| e.to_string())?.saturating_sub(1),
            "--buffer" => options.buffer = value()?.parse().map_err(|_| "--buffer takes a number")?,
            "--cycle" => cycle = Some(value()?.parse::<u64>().map_err(|_| "--cycle takes seconds")?.max(1)),
            "--transpose" => transpose = value()?.parse::<i32>().map_err(|_| "--transpose takes semitones")?,
            "--check" => check = true,
            "--calibrate" => calibrate = true,
            "--input-db" => options.calibration.input_db = value()?.parse().map_err(|_| "--input-db takes dB")?,
            "--interface-dbu" => {
                options.calibration.interface_dbu = Some(value()?.parse().map_err(|_| "--interface-dbu takes dBu")?);
            }
            _ => return Err(format!("unknown option {arg}")),
        }
    }
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?;
    let presets: Vec<Preset> = serde_json::from_str(&text).map_err(|e| format!("{path}: {e}"))?;
    let engine = Engine::new(&presets)?;
    if check {
        return offline(engine, &presets, options.buffer as usize, options.calibration, transpose);
    }

    let live = live::start(engine, &options)?;
    println!("in:  {}\nout: {}", live.input_name, live.output_name);
    for (i, p) in presets.iter().enumerate() {
        println!("  {}  {}", i + 1, p.name);
    }
    let control = live.control.clone();
    control.transpose.store(transpose, Relaxed);
    let mut calibration = options.calibration;
    if calibrate {
        control.muted.store(true, Relaxed);
        println!("strum as hard as you ever play, for 10 seconds (no sound comes out)");
        std::thread::sleep(Duration::from_secs(10));
        let peak = control.input_peak();
        return match measure(peak) {
            Measured::Silent => Err(format!("nothing heard (peak {peak:.3}): check the input and channel")),
            Measured::Clipped => Err("the input clipped: turn the interface's gain down (or switch INST off) and run this again".into()),
            Measured::Gain(db) => {
                calibration.input_db = db;
                let text = serde_json::to_string_pretty(&calibration).map_err(|e| e.to_string())?;
                std::fs::write(&saved, text).map_err(|e| format!("{}: {e}", saved.display()))?;
                println!("peak {peak:.3}: input gain {db:+} dB, saved to {}", saved.display());
                println!("leave the interface's gain knob where it is, or calibrate again");
                Ok(())
            }
        };
    }
    println!("input gain {:+} dB", calibration.input_db);
    match cycle {
        Some(seconds) => {
            for turn in 0..presets.len() * 3 {
                control.wanted.store(turn % presets.len(), Relaxed);
                println!("{}", presets[turn % presets.len()].name);
                std::thread::sleep(Duration::from_secs(seconds));
            }
        }
        None => {
            println!("number + Enter to switch, t -1 (or t 0) to shift the pitch, i 6 to set input gain, q to stop");
            for line in std::io::stdin().lines() {
                let line = line.map_err(|e| e.to_string())?;
                if line.trim() == "q" {
                    break;
                }
                if let Some(semitones) = line.trim().strip_prefix('t').and_then(|v| v.trim().parse::<i32>().ok()) {
                    control.transpose.store(semitones, Relaxed);
                    println!("shift {semitones:+}");
                }
                if let Some(db) = line.trim().strip_prefix('i').and_then(|v| v.trim().parse::<f32>().ok()) {
                    calibration.input_db = db;
                    control.set_calibration(calibration);
                    println!("input gain {db:+} dB");
                }
                if let Some(i) = line.trim().parse::<usize>().ok().filter(|i| (1..=presets.len()).contains(i)) {
                    control.wanted.store(i - 1, Relaxed);
                    println!("{}", presets[i - 1].name);
                }
            }
        }
    }
    println!(
        "input peak {:.3}, samples missing {}, stream errors {}",
        control.input_peak(),
        control.missing.load(Relaxed),
        control.errors.load(Relaxed)
    );
    Ok(())
}

/// A plucked-string stand-in through each preset in turn.
fn offline(
    mut engine: Engine,
    presets: &[Preset],
    block: usize,
    calibration: Calibration,
    transpose: i32,
) -> Result<(), String> {
    engine.calibrate(calibration);
    engine.set_transpose(transpose);
    let sr = SAMPLE_RATE as f32;
    let input: Vec<f32> = (0..SAMPLE_RATE as usize * 3)
        .map(|i| {
            let t = (i % (SAMPLE_RATE as usize / 2)) as f32 / sr;
            let tone: f32 = (1..6).map(|h| (std::f32::consts::TAU * 110.0 * h as f32 * t).sin() / h as f32).sum();
            0.2 * tone * (-4.0 * t).exp()
        })
        .collect();
    let mut out = vec![0.0; 2 * block];
    for (i, preset) in presets.iter().enumerate() {
        engine.select(i);
        let (mut peak, mut sum, mut count, mut worst) = (0.0f32, 0.0f64, 0usize, Duration::ZERO);
        for chunk in input.chunks_exact(block) {
            let start = Instant::now();
            engine.process(chunk, &mut out);
            worst = worst.max(start.elapsed());
            if engine.active() == i {
                for &s in &out {
                    peak = peak.max(s.abs());
                    sum += f64::from(s) * f64::from(s);
                    count += 1;
                }
            }
        }
        println!(
            "{:10} peak {peak:.3}  rms {:.1} dBFS  slowest block {} us of {} us",
            preset.name,
            10.0 * (sum / count.max(1) as f64).log10(),
            worst.as_micros(),
            block * 1_000_000 / SAMPLE_RATE as usize
        );
    }
    Ok(())
}
