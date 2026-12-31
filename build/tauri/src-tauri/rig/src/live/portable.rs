//! cpal: PipeWire on Linux, the system's default host elsewhere, and ASIO on Windows (live/asio.rs).

use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{BufferSize, FromSample, SampleFormat, SizedSample, StreamConfig};

use super::{Capture, Control, Device, Options, Playback, Streams};
use crate::engine::{MAX_BLOCK, SAMPLE_RATE};

pub(super) fn devices() -> Result<(Vec<Device>, Vec<Device>), String> {
    let (mut inputs, mut outputs) = (Vec::new(), Vec::new());
    for d in host()?.devices().map_err(|e| e.to_string())? {
        let id = d.id().map(|i| i.to_string()).unwrap_or_default();
        let entry = || Device { id: id.clone(), name: label(&d), provider: String::new(), version: String::new() };
        // A speaker's monitor would feed the rig to itself, and the default devices are offered as "default" by the page
        let monitor = id.contains("alsa_output") || id.ends_with("sink_default");
        if d.supports_input() && !monitor {
            inputs.push(entry());
        }
        if d.supports_output() && !id.ends_with("_default") {
            outputs.push(entry());
        }
    }
    Ok((inputs, outputs))
}

#[cfg(target_os = "macos")]
pub(super) fn default_output() -> String {
    cpal::default_host().default_output_device().and_then(|d| d.id().ok()).map(|i| i.to_string()).unwrap_or_default()
}

fn host() -> Result<cpal::Host, String> {
    #[cfg(target_os = "linux")]
    if let Ok(host) = cpal::host_from_id(cpal::HostId::PipeWire) {
        return Ok(host);
    }
    #[cfg(windows)]
    return cpal::host_from_id(cpal::HostId::Asio).map_err(|e| e.to_string());
    #[cfg(not(windows))]
    Ok(cpal::default_host())
}

fn label(device: &cpal::Device) -> String {
    device.description().map(|d| d.name().to_string()).unwrap_or_default()
}

fn find(host: &cpal::Host, want: &str, input: bool) -> Result<cpal::Device, String> {
    let found = if want.is_empty() {
        if input { host.default_input_device() } else { host.default_output_device() }
    } else {
        let id = |d: &cpal::Device| d.id().map(|i| i.to_string()).unwrap_or_default();
        let fits = |d: &cpal::Device| if input { d.supports_input() } else { d.supports_output() };
        let all = || host.devices().map(|all| all.filter(fits)).map_err(|e| e.to_string());
        // An exact id first: two inputs of one interface share most of their names
        all()?.find(|d| id(d) == want).or(all()?.find(|d| label(d).contains(want) || id(d).contains(want)))
    };
    found.ok_or_else(|| format!("no {} device matching '{want}'", if input { "input" } else { "output" }))
}

pub(super) fn start(
    capture: Capture,
    playback: Playback,
    options: &Options,
) -> Result<(Streams, String, String), String> {
    let host = host()?;
    let input = find(&host, &options.input, true)?;
    // An ASIO driver is loaded once: the output is the device already found, not a second look for it
    let output = if cfg!(windows) { input.clone() } else { find(&host, &options.output, false)? };
    let recorded = input.default_input_config().map_err(|e| format!("input: {e}"))?;
    let channels = usize::from(recorded.channels());
    if options.channel >= channels {
        return Err(format!("{} has {channels} channel(s)", label(&input)));
    }
    let played = output.default_output_config().map_err(|e| format!("output: {e}"))?;
    #[allow(unused_mut)]
    let mut buffer = options.buffer;
    // An ASIO driver takes its own range of sizes and its own sample types
    #[cfg(windows)]
    if let cpal::SupportedBufferSize::Range { min, max } = *played.buffer_size() {
        buffer = buffer.clamp(min, max);
    }
    let format = |own: SampleFormat| if cfg!(windows) { own } else { SampleFormat::F32 };
    // On iOS the app sets the session's buffer (src/rig_ios.rs): cpal takes no size under 256 there
    let size = if cfg!(target_os = "ios") { BufferSize::Default } else { BufferSize::Fixed(buffer) };
    let config = |channels| StreamConfig { channels, sample_rate: SAMPLE_RATE, buffer_size: size };
    let control = capture.control.clone();

    let recording = {
        let (device, config, channel) = (&input, config(channels as u16), options.channel);
        let errors = counting(control.clone());
        match format(recorded.sample_format()) {
            SampleFormat::F32 => record::<f32>(device, config, channel, capture, errors),
            SampleFormat::I32 => record::<i32>(device, config, channel, capture, errors),
            SampleFormat::I24 => record::<cpal::I24>(device, config, channel, capture, errors),
            SampleFormat::I16 => record::<i16>(device, config, channel, capture, errors),
            SampleFormat::F64 => record::<f64>(device, config, channel, capture, errors),
            other => return Err(format!("input: {other} samples are not supported")),
        }
    }
    .map_err(|e| format!("input: {e}"))?;

    let playing = {
        let (device, config) = (&output, config(2));
        let errors = counting(control);
        match format(played.sample_format()) {
            SampleFormat::F32 => play::<f32>(device, config, playback, errors),
            SampleFormat::I32 => play::<i32>(device, config, playback, errors),
            SampleFormat::I24 => play::<cpal::I24>(device, config, playback, errors),
            SampleFormat::I16 => play::<i16>(device, config, playback, errors),
            SampleFormat::F64 => play::<f64>(device, config, playback, errors),
            other => return Err(format!("output: {other} samples are not supported")),
        }
    }
    .map_err(|e| format!("output: {e}"))?;

    recording.play().map_err(|e| format!("input: {e}"))?;
    playing.play().map_err(|e| format!("output: {e}"))?;
    Ok((Box::new((recording, playing)), label(&input), label(&output)))
}

fn record<T: SizedSample>(
    device: &cpal::Device,
    config: StreamConfig,
    channel: usize,
    mut capture: Capture,
    errors: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<cpal::Stream, cpal::Error>
where
    f32: FromSample<T>,
{
    let channels = usize::from(config.channels);
    let data = move |data: &[T], _: &cpal::InputCallbackInfo| {
        for frame in data.chunks(channels) {
            capture.push(f32::from_sample_(frame[channel]));
        }
    };
    device.build_input_stream(config, data, errors, None)
}

fn play<T: SizedSample + FromSample<f32>>(
    device: &cpal::Device,
    config: StreamConfig,
    mut playback: Playback,
    errors: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<cpal::Stream, cpal::Error> {
    let mut stereo = vec![0.0f32; 2 * MAX_BLOCK].into_boxed_slice();
    let data = move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
        for out in data.chunks_mut(stereo.len()) {
            let part = &mut stereo[..out.len()];
            playback.fill(part);
            for (out, &s) in out.iter_mut().zip(part.iter()) {
                *out = T::from_sample_(s);
            }
        }
    };
    device.build_output_stream(config, data, errors, None)
}

fn counting(control: Arc<Control>) -> impl FnMut(cpal::Error) {
    move |e| {
        control.errors.fetch_add(1, Relaxed);
        control.note(format!("{:?}: {e}", e.kind()));
        // iOS moves to another device by itself: unplugging the interface would leave the phone's microphone playing
        // through its speaker. Its other route changes, such as the webview's own, leave the streams running
        if cfg!(target_os = "ios") {
            if matches!(e.kind(), cpal::ErrorKind::DeviceChanged) {
                control.muted.store(true, Relaxed);
                control.lost.store(true, Relaxed);
            } else if matches!(e.kind(), cpal::ErrorKind::DeviceNotAvailable) {
                control.lost.store(true, Relaxed);
            }
            return;
        }
        if matches!(e.kind(), cpal::ErrorKind::DeviceNotAvailable | cpal::ErrorKind::StreamInvalidated) {
            control.lost.store(true, Relaxed);
        }
    }
}
