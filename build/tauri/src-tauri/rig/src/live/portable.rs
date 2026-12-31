//! cpal: PipeWire on Linux, the system's default host elsewhere.

use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{BufferSize, StreamConfig};

use super::{Capture, Control, Device, Options, Playback};
use crate::engine::SAMPLE_RATE;

pub(super) type Streams = (cpal::Stream, cpal::Stream);

pub(super) fn devices() -> Result<(Vec<Device>, Vec<Device>), String> {
    let (mut inputs, mut outputs) = (Vec::new(), Vec::new());
    for d in host()?.devices().map_err(|e| e.to_string())? {
        let id = d.id().map(|i| i.to_string()).unwrap_or_default();
        let entry = || Device { id: id.clone(), name: label(&d) };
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

pub(super) fn default_output() -> String {
    String::new()
}

fn host() -> Result<cpal::Host, String> {
    #[cfg(target_os = "linux")]
    if let Ok(host) = cpal::host_from_id(cpal::HostId::PipeWire) {
        return Ok(host);
    }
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
    mut capture: Capture,
    mut playback: Playback,
    options: &Options,
) -> Result<(Streams, String, String), String> {
    let host = host()?;
    let input = find(&host, &options.input, true)?;
    let output = find(&host, &options.output, false)?;
    let channels = usize::from(input.default_input_config().map_err(|e| e.to_string())?.channels());
    if options.channel >= channels {
        return Err(format!("{} has {channels} channel(s)", label(&input)));
    }
    let config = |channels| StreamConfig { channels, sample_rate: SAMPLE_RATE, buffer_size: BufferSize::Fixed(options.buffer) };
    let control = capture.control.clone();

    let channel = options.channel;
    let recording = input
        .build_input_stream(
            config(channels as u16),
            move |data: &[f32], _: &_| {
                for frame in data.chunks(channels) {
                    capture.push(frame[channel]);
                }
            },
            counting(control.clone()),
            None,
        )
        .map_err(|e| format!("input: {e}"))?;

    let playing = output
        .build_output_stream(config(2), move |data: &mut [f32], _: &_| playback.fill(data), counting(control), None)
        .map_err(|e| format!("output: {e}"))?;

    recording.play().map_err(|e| format!("input: {e}"))?;
    playing.play().map_err(|e| format!("output: {e}"))?;
    Ok(((recording, playing), label(&input), label(&output)))
}

fn counting(control: Arc<Control>) -> impl FnMut(cpal::Error) {
    move |_| {
        control.errors.fetch_add(1, Relaxed);
    }
}
