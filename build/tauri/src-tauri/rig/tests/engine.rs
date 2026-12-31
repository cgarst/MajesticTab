//! The engine with a capture that changes nothing (a one-weight linear model), so what comes out is predictable.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::path::PathBuf;

use rig::shift::PitchShift;
use rig::{Calibration, Engine, Kind, Pedal, Preset, SAMPLE_RATE};

/// Counts this thread's allocations, so tests running beside each other do not count each other's.
struct Counting;
thread_local!(static ALLOCATIONS: Cell<usize> = const { Cell::new(0) });
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let _ = ALLOCATIONS.try_with(|a| a.set(a.get() + 1));
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}
#[global_allocator]
static ALLOCATOR: Counting = Counting;

fn capture(name: &str, rate: u32) -> PathBuf {
    let path = std::env::temp_dir().join(format!("rig-test-{}-{name}.nam", std::process::id()));
    let json = format!(
        r#"{{"version":"0.5.4","architecture":"Linear","config":{{"receptive_field":1,"bias":false}},"weights":[1.0],"sample_rate":{rate}}}"#
    );
    // Written aside and moved, so a test reading the same name never sees half a file
    let part = path.with_extension(format!("{:?}", std::thread::current().id()));
    std::fs::write(&part, json).unwrap();
    std::fs::rename(&part, &path).unwrap();
    path
}

fn preset(name: &str) -> Preset {
    Preset {
        name: name.into(),
        nam: capture(name, SAMPLE_RATE),
        cab: "".into(),
        gate_db: -90.0,
        input_db: 0.0,
        level_db: 0.0,
        pre: vec![],
        post: vec![],
    }
}

fn echoing() -> Preset {
    let delay = Kind::Delay { left_ms: 300.0, right_ms: 450.0, feedback: 0.4, mix: 0.5 };
    Preset { post: vec![delay.into()], ..preset("echo") }
}

fn tone(samples: usize) -> Vec<f32> {
    (0..samples).map(|i| 0.3 * (std::f32::consts::TAU * 220.0 * i as f32 / SAMPLE_RATE as f32).sin()).collect()
}

/// Runs in blocks of 64 and returns the interleaved output.
fn run(engine: &mut Engine, input: &[f32]) -> Vec<f32> {
    let mut out = vec![0.0; input.len() * 2];
    for (i, o) in input.chunks(64).zip(out.chunks_mut(128)) {
        engine.process(i, o);
    }
    out
}

fn largest_step(out: &[f32]) -> f32 {
    out.chunks(2).zip(out.chunks(2).skip(1)).map(|(a, b)| (b[0] - a[0]).abs()).fold(0.0, f32::max)
}

#[test]
fn switching_has_no_click() {
    let mut engine = Engine::new(&[preset("a"), preset("b")]).unwrap();
    let input = tone(48_000);
    let steady = largest_step(&run(&mut engine, &input)[9_600..]);
    engine.select(1);
    let switched = run(&mut engine, &input);
    assert_eq!(engine.active(), 1);
    // The two cross fade the same signal here, which adds up to 3 dB in the middle
    assert!(largest_step(&switched) < steady * 1.6, "{} against {steady}", largest_step(&switched));
}

#[test]
fn echoes_outlast_the_switch_away() {
    let mut engine = Engine::new(&[echoing(), preset("dry")]).unwrap();
    run(&mut engine, &tone(48_000));
    engine.select(1);
    let silence = vec![0.0; 48_000];
    let out = run(&mut engine, &silence);
    let after_the_fade = &out[2 * 9_600..2 * 24_000];
    assert!(after_the_fade.iter().any(|s| s.abs() > 0.01));
}

#[test]
fn a_request_during_a_switch_is_followed() {
    let mut engine = Engine::new(&[preset("one"), preset("two"), preset("three")]).unwrap();
    engine.select(1);
    run(&mut engine, &tone(64));
    engine.select(2);
    run(&mut engine, &tone(48_000));
    assert_eq!(engine.active(), 2);
}

/// One of every pedal, its knobs left at their defaults.
fn pedals(kinds: &[&str]) -> Vec<Pedal> {
    kinds.iter().map(|k| serde_json::from_str(&format!(r#"{{"type":"{k}"}}"#)).unwrap()).collect()
}

const IN_FRONT: [&str; 8] = ["compressor", "eq", "chorus", "flanger", "phaser", "tremolo", "delay", "tape_delay"];

#[test]
fn every_pedal_plays_without_allocating() {
    let mut after = IN_FRONT.to_vec();
    after.extend(["ping_pong", "reverb"]);
    let all = Preset { pre: pedals(&IN_FRONT), post: pedals(&after), ..preset("all") };
    let mut engine = Engine::new(&[all, echoing()]).unwrap();
    let input = tone(2048);
    let mut out = vec![0.0; 4096];
    let before = ALLOCATIONS.with(Cell::get);
    for turn in 0..400 {
        engine.select(turn / 100 % 2);
        engine.set_transpose([0, -1, 3, -12][turn / 50 % 4]);
        let n = [32, 64, 128, 2048][turn % 4];
        engine.process(&input[..n], &mut out[..2 * n]);
        assert!(out[..2 * n].iter().all(|s| s.is_finite() && s.abs() <= 1.0));
    }
    assert_eq!(ALLOCATIONS.with(Cell::get), before);
}

#[test]
fn each_pedal_changes_the_sound_and_off_does_not() {
    let input = tone(48_000);
    let dry = run(&mut Engine::new(&[preset("dry")]).unwrap(), &input);
    for kind in IN_FRONT.iter().chain(&["ping_pong", "reverb"]) {
        let mut engine = Engine::new(&[Preset { post: pedals(&[kind]), ..preset(kind) }]).unwrap();
        // A flat EQ changes nothing by design
        if *kind != "eq" {
            assert_ne!(run(&mut engine, &input), dry, "{kind}");
        }
        let off = pedals(&[kind]).into_iter().map(|p| Pedal { on: false, ..p }).collect();
        let mut engine = Engine::new(&[Preset { post: off, ..preset(kind) }]).unwrap();
        assert_eq!(run(&mut engine, &input), dry, "{kind} off");
    }
}

#[test]
fn stereo_pedals_are_refused_in_front_of_the_amp() {
    for kind in ["ping_pong", "reverb"] {
        assert!(Engine::new(&[Preset { pre: pedals(&[kind]), ..preset(kind) }]).is_err());
    }
}

/// Strength of one frequency in a signal, by the Goertzel method.
fn strength(signal: &[f32], hz: f32) -> f32 {
    let k = 2.0 * (std::f32::consts::TAU * hz / SAMPLE_RATE as f32).cos();
    let (mut a, mut b) = (0.0f32, 0.0f32);
    for (i, s) in signal.iter().enumerate() {
        // A Hann window, so a neighbouring frequency does not leak in
        let w = 0.5 - 0.5 * (std::f32::consts::TAU * i as f32 / signal.len() as f32).cos();
        (a, b) = (s * w + k * a - b, a);
    }
    (a * a + b * b - k * a * b).sqrt() * 4.0 / signal.len() as f32
}

fn shifted(semitones: i32, notes: &[f32]) -> (Vec<f32>, f64) {
    let mut block: Vec<f32> = (0..96_000)
        .map(|i| {
            notes.iter().map(|hz| 0.3 * (std::f32::consts::TAU * hz * i as f32 / SAMPLE_RATE as f32).sin()).sum()
        })
        .collect();
    let mut shift = PitchShift::new();
    shift.set(semitones);
    let (mut delay, mut blocks) = (0.0, 0);
    for chunk in block.chunks_mut(64) {
        shift.process(chunk);
        delay += shift.delay_samples();
        blocks += 1;
    }
    (block.split_off(48_000), delay / f64::from(blocks))
}

#[test]
fn a_note_comes_out_at_the_shifted_pitch() {
    for (semitones, hz) in [(-1, 65.41), (-2, 65.41), (-1, 82.41), (-2, 82.41), (-1, 220.0), (-5, 220.0), (2, 220.0), (-12, 330.0)] {
        let (out, delay) = shifted(semitones, &[hz]);
        let want = hz * 2f32.powf(semitones as f32 / 12.0);
        let (at_target, at_source) = (strength(&out, want), strength(&out, hz));
        println!("{semitones:+} on {hz} Hz: {at_target:.3} of 0.300 at {want:.1} Hz, {at_source:.3} left at the old pitch, mean delay {:.1} ms", delay / 48.0);
        assert!(at_target > 0.2 && at_source < 0.05, "{semitones} on {hz}");
    }
}

#[test]
fn a_fifth_stays_two_notes() {
    let (out, _) = shifted(-1, &[110.0, 164.81]);
    for hz in [110.0f32, 164.81] {
        let want = hz * 2f32.powf(-1.0 / 12.0);
        println!("chord note {want:.1} Hz: {:.3} of 0.300", strength(&out, want));
        assert!(strength(&out, want) > 0.15);
    }
}

#[test]
fn a_low_power_chord_stays_two_notes() {
    let (out, delay) = shifted(-1, &[82.41, 123.47]);
    for hz in [82.41f32, 123.47] {
        let want = hz * 2f32.powf(-1.0 / 12.0);
        println!("low chord note {want:.1} Hz: {:.3} of 0.300, mean delay {:.1} ms", strength(&out, want), delay / 48.0);
        assert!(strength(&out, want) > 0.15);
    }
}

#[test]
fn no_shift_is_the_input_untouched() {
    let input = tone(4096);
    let mut block = input.clone();
    PitchShift::new().process(&mut block);
    assert_eq!(block, input);
}

#[test]
fn calibration_sets_the_level_into_the_capture() {
    let input = tone(9_600);
    let peak = |engine: &mut Engine| run(engine, &input)[9_600..].iter().fold(0.0f32, |a, s| a.max(s.abs()));
    let mut engine = Engine::new(&[preset("level")]).unwrap();
    let before = peak(&mut engine);
    engine.calibrate(Calibration { input_db: 6.0, interface_dbu: None });
    let after = peak(&mut engine);
    assert!((after / before - 2.0).abs() < 0.05, "{before} then {after}");
}

#[test]
fn a_capture_at_another_rate_is_refused() {
    let wrong = Preset { nam: capture("wrong-rate", 44_100), ..preset("slow") };
    assert!(Engine::new(&[wrong]).is_err());
}

#[test]
fn no_capture_passes_the_guitar_to_the_pedals() {
    let input = tone(9_600);
    let mut engine = Engine::new(&[Preset { nam: "".into(), gate_db: -90.0, ..preset("di") }]).unwrap();
    engine.start_at(0);
    let out = run(&mut engine, &input);
    assert!(out.iter().any(|s| s.abs() > 0.1));
}

#[test]
fn a_cabinet_shapes_the_sound_and_keeps_its_level() {
    // A response of one sample: after level matching, the sound is as it was
    let path = std::env::temp_dir().join(format!("rig-test-{}-cab.wav", std::process::id()));
    let mut wav = Vec::new();
    wav.extend(b"RIFF\x2a\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\xbb\0\0\0\x77\x01\0\x02\0\x10\0data\x06\0\0\0");
    wav.extend([0x00, 0x40, 0, 0, 0, 0]);
    std::fs::write(&path, wav).unwrap();
    let input = tone(9_600);
    let play = |cab: PathBuf| {
        let mut engine = Engine::new(&[Preset { nam: "".into(), cab, gate_db: -90.0, ..preset("cab") }]).unwrap();
        engine.start_at(0);
        run(&mut engine, &input)
    };
    let (dry, wet) = (play("".into()), play(path));
    assert!(dry.iter().zip(&wet).all(|(a, b)| (a - b).abs() < 1e-3));
}

/// The samples that come with the app load and make sound.
#[test]
fn the_sample_captures_and_cabinets_play() {
    let folder = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../src/rig/samples"));
    let input = tone(48_000);
    for nam in ["American clean", "British crunch", "Modern high gain", "Solid-state clean", "British chime", "Boutique overdrive", "Bass amp"] {
        for cab in ["British", "Modern", "Bass"] {
            let p = Preset { nam: folder.join(format!("{nam}.nam")), cab: folder.join(format!("{cab} cabinet.wav")), gate_db: -90.0, ..preset(nam) };
            let mut engine = Engine::new(&[p]).unwrap();
            engine.start_at(0);
            let out = run(&mut engine, &input);
            let rms = (out.iter().map(|s| s * s).sum::<f32>() / out.len() as f32).sqrt();
            println!("{nam} / {cab}: {:.1} dB", 20.0 * rms.log10());
            assert!(rms.is_finite() && rms > 0.005, "{nam} with {cab} is silent");
        }
    }
}
