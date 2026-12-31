//! AAudio, Android's own back end: cpal asks for neither low latency, a sharing mode nor an input preset there.
//! The app says which devices (the page gets their ids from the activity); an empty id leaves it to the system.

use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;

use ndk::audio::{
    AudioCallbackResult, AudioDirection, AudioFormat, AudioInputPreset, AudioPerformanceMode, AudioSharingMode,
    AudioStream, AudioStreamBuilder,
};

use super::{Capture, Control, Options, Playback, Streams};
use crate::engine::SAMPLE_RATE;

/// Running streams, stopped and closed when dropped.
struct Pair(AudioStream, AudioStream);

// SAFETY: AAudio's calls may come from any thread, and after they are made the pair is only dropped
unsafe impl Send for Pair {}

impl Drop for Pair {
    fn drop(&mut self) {
        let _ = self.0.request_stop();
        let _ = self.1.request_stop();
    }
}

fn builder(direction: AudioDirection, id: &str, control: Arc<Control>) -> Result<AudioStreamBuilder, String> {
    let mut b = AudioStreamBuilder::new()
        .map_err(|e| e.to_string())?
        .direction(direction)
        .performance_mode(AudioPerformanceMode::LowLatency)
        .sample_rate(SAMPLE_RATE as i32)
        .format(AudioFormat::PCM_Float)
        // Any error ends an AAudio stream, most often because its device was unplugged
        .error_callback(Box::new(move |_, _| {
            control.errors.fetch_add(1, Relaxed);
            control.muted.store(true, Relaxed);
            control.lost.store(true, Relaxed);
        }));
    if !id.is_empty() {
        b = b.device_id(id.parse().map_err(|_| format!("no device '{id}'"))?);
    }
    Ok(b)
}

fn check(stream: &AudioStream) -> Result<(), String> {
    if stream.sample_rate() != SAMPLE_RATE as i32 || stream.format() != AudioFormat::PCM_Float {
        return Err("This device cannot run at 48 kHz".into());
    }
    Ok(())
}

pub(super) fn start(
    mut capture: Capture,
    mut playback: Playback,
    options: &Options,
) -> Result<(Streams, String, String), String> {
    let control = capture.control.clone();
    let channel = options.channel;
    let input = builder(AudioDirection::Input, &options.input, control.clone())?
        // The guitar is this app's alone, and goes to it unprocessed. A device may still only give a shared stream
        .sharing_mode(AudioSharingMode::Exclusive)
        .input_preset(AudioInputPreset::VoicePerformance)
        .data_callback(Box::new(move |stream, data, frames| {
            let channels = stream.channel_count() as usize;
            // SAFETY: AAudio gives `frames` frames of the float format the stream was opened with
            let data = unsafe { std::slice::from_raw_parts(data.cast::<f32>(), frames as usize * channels) };
            for frame in data.chunks(channels) {
                capture.push(frame.get(channel).copied().unwrap_or(0.0));
            }
            AudioCallbackResult::Continue
        }))
        .open_stream()
        .map_err(|e| format!("input: {e}"))?;
    check(&input)?;
    let channels = input.channel_count() as usize;
    if channel >= channels {
        return Err(format!("The input has {channels} channel(s)"));
    }

    // Shared, so that the app's own sound can play beside the guitar
    let output = builder(AudioDirection::Output, &options.output, control)?
        .sharing_mode(AudioSharingMode::Shared)
        .channel_count(2)
        .data_callback(Box::new(move |_, data, frames| {
            // SAFETY: as above, two channels as asked
            let out = unsafe { std::slice::from_raw_parts_mut(data.cast::<f32>(), frames as usize * 2) };
            playback.fill(out);
            AudioCallbackResult::Continue
        }))
        .open_stream()
        .map_err(|e| format!("output: {e}"))?;
    check(&output)?;
    // No smaller than one burst, which is what the device takes at a time
    let _ = output.set_buffer_size_in_frames((options.buffer as i32).max(output.frames_per_burst()));

    let pair = Pair(input, output);
    pair.0.request_start().map_err(|e| format!("input: {e}"))?;
    pair.1.request_start().map_err(|e| format!("output: {e}"))?;
    Ok((Box::new(pair), "Input".into(), "Output".into()))
}
