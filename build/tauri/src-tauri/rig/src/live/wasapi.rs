//! WASAPI in exclusive mode. cpal only opens shared mode, whose 10 ms periods are too slow to play through.
//! The rig has its devices to itself while it runs: nothing else is heard on its output.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::mpsc;
use std::thread::JoinHandle;

use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::{CloseHandle, HANDLE, PROPERTYKEY, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::*;
use windows::Win32::Media::KernelStreaming::{KSDATAFORMAT_SUBTYPE_PCM, WAVE_FORMAT_EXTENSIBLE};
use windows::Win32::Media::Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
use windows::Win32::System::Com::{
    CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree, STGM_READ,
};
use windows::Win32::System::Threading::{AvSetMmThreadCharacteristicsW, CreateEventW, SetEvent, WaitForSingleObject};
use windows::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW};
use windows::core::{GUID, HSTRING, w};

use super::{Capture, Control, Device, Options, Playback, Streams};
use crate::engine::{MAX_BLOCK, SAMPLE_RATE};

/// A device's thread, stopped and waited for when dropped, so the device is free again afterwards.
struct Stream {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Stream {
    fn drop(&mut self) {
        self.stop.store(true, Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn com() {
    // Fails harmlessly on a thread that already has COM in another mode
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
}

fn enumerator() -> Result<IMMDeviceEnumerator, String> {
    com();
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }.map_err(|e| e.to_string())
}

fn id(device: &IMMDevice) -> String {
    unsafe {
        let Ok(raw) = device.GetId() else { return String::new() };
        let id = raw.to_string().unwrap_or_default();
        CoTaskMemFree(Some(raw.0 as *const _));
        id
    }
}

fn label(device: &IMMDevice) -> String {
    let name = || unsafe { device.OpenPropertyStore(STGM_READ)?.GetValue(&PKEY_Device_FriendlyName) };
    name().map(|v| v.to_string()).unwrap_or_default()
}

/// The provider and version of the driver package behind an endpoint, or empty strings.
fn driver(device: &IMMDevice) -> (String, String) {
    // Names the package as "file.inf:hash:section:version:hardware id"
    let key = PROPERTYKEY { fmtid: GUID::from_u128(0x83da6326_97a6_4088_9453_a1923f573b29), pid: 3 };
    let package = || unsafe { device.OpenPropertyStore(STGM_READ)?.GetValue(&key) };
    let package = package().map(|v| v.to_string()).unwrap_or_default();
    let mut parts = package.split(':');
    let inf = parts.next().unwrap_or_default();
    let version = parts.nth(2).unwrap_or_default().to_string();
    if inf.is_empty() {
        return (String::new(), String::new());
    }
    // Windows' own packages keep their names; installed ones are renamed oem<n>.inf
    if !inf.to_ascii_lowercase().starts_with("oem") {
        return ("Microsoft".into(), version);
    }
    (provider(inf).unwrap_or_default(), version)
}

/// Who provides the installed package `inf`, from the sound devices that use it.
fn provider(inf: &str) -> Option<String> {
    let class = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e96c-e325-11ce-bfc1-08002be10318}";
    let text = |key: &str, name: &str| -> Option<String> {
        let mut buffer = [0u16; 260];
        let mut size = std::mem::size_of_val(&buffer) as u32;
        unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                &HSTRING::from(key),
                &HSTRING::from(name),
                RRF_RT_REG_SZ,
                None,
                Some(buffer.as_mut_ptr().cast()),
                Some(&mut size),
            )
        }
        .ok()
        .ok()?;
        let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        Some(String::from_utf16_lossy(&buffer[..end]))
    };
    // The class's devices are numbered from 0000, with gaps where one was removed
    (0..200).map(|i| format!(r"{class}\{i:04}")).find_map(|key| {
        text(&key, "InfPath").filter(|found| found.eq_ignore_ascii_case(inf))?;
        text(&key, "ProviderName")
    })
}

fn all(flow: EDataFlow) -> Result<Vec<IMMDevice>, String> {
    let found = enumerator()?;
    let list = || unsafe {
        let devices = found.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)?;
        (0..devices.GetCount()?).map(|i| devices.Item(i)).collect::<windows::core::Result<Vec<_>>>()
    };
    list().map_err(|e| e.to_string())
}

pub(super) fn devices() -> Result<(Vec<Device>, Vec<Device>), String> {
    let entries = |flow| -> Result<Vec<Device>, String> {
        Ok(all(flow)?
            .iter()
            .map(|d| {
                let (provider, version) = driver(d);
                Device { id: id(d), name: label(d), provider, version }
            })
            .collect())
    };
    Ok((entries(eCapture)?, entries(eRender)?))
}

pub(super) fn default_output() -> String {
    let found = enumerator().ok().and_then(|e| unsafe { e.GetDefaultAudioEndpoint(eRender, eConsole) }.ok());
    found.map(|d| id(&d)).unwrap_or_default()
}

fn find(want: &str, flow: EDataFlow) -> Result<IMMDevice, String> {
    let side = if flow == eCapture { "input" } else { "output" };
    if want.is_empty() {
        return unsafe { enumerator()?.GetDefaultAudioEndpoint(flow, eConsole) }.map_err(|_| format!("no {side} device"));
    }
    // By id first, as the page sends it
    if let Ok(device) = unsafe { enumerator()?.GetDevice(&HSTRING::from(want)) } {
        return Ok(device);
    }
    all(flow)?.into_iter().find(|d| label(d).contains(want)).ok_or_else(|| format!("no {side} device matching '{want}'"))
}

/// How a device takes its samples.
#[derive(Clone, Copy)]
enum Sample {
    F32,
    /// 24 bits at the top of 32.
    I24In32,
    I32,
    I24,
    I16,
}

impl Sample {
    const ALL: [Sample; 5] = [Sample::F32, Sample::I24In32, Sample::I32, Sample::I24, Sample::I16];

    fn bytes(self) -> usize {
        match self {
            Sample::F32 | Sample::I24In32 | Sample::I32 => 4,
            Sample::I24 => 3,
            Sample::I16 => 2,
        }
    }

    fn format(self, channels: u16) -> WAVEFORMATEXTENSIBLE {
        let bytes = self.bytes() as u16;
        let valid = if matches!(self, Sample::I24In32) { 24 } else { 8 * bytes };
        WAVEFORMATEXTENSIBLE {
            Format: WAVEFORMATEX {
                wFormatTag: WAVE_FORMAT_EXTENSIBLE as u16,
                nChannels: channels,
                nSamplesPerSec: SAMPLE_RATE,
                nAvgBytesPerSec: SAMPLE_RATE * u32::from(channels * bytes),
                nBlockAlign: channels * bytes,
                wBitsPerSample: 8 * bytes,
                cbSize: (size_of::<WAVEFORMATEXTENSIBLE>() - size_of::<WAVEFORMATEX>()) as u16,
            },
            Samples: WAVEFORMATEXTENSIBLE_0 { wValidBitsPerSample: valid },
            dwChannelMask: match channels {
                1 => 0x4,
                n => (1u32 << n.min(18)) - 1,
            },
            SubFormat: if matches!(self, Sample::F32) { KSDATAFORMAT_SUBTYPE_IEEE_FLOAT } else { KSDATAFORMAT_SUBTYPE_PCM },
        }
    }

    fn read(self, b: &[u8]) -> f32 {
        match self {
            Sample::F32 => f32::from_le_bytes([b[0], b[1], b[2], b[3]]),
            Sample::I24In32 | Sample::I32 => i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32 / 2_147_483_648.0,
            Sample::I24 => i32::from_le_bytes([0, b[0], b[1], b[2]]) as f32 / 2_147_483_648.0,
            Sample::I16 => f32::from(i16::from_le_bytes([b[0], b[1]])) / 32_768.0,
        }
    }

    fn write(self, s: f32, b: &mut [u8]) {
        let s = s.clamp(-1.0, 1.0);
        // The cast saturates, so full scale does not wrap
        let wide = (f64::from(s) * 2_147_483_648.0) as i32;
        match self {
            Sample::F32 => b.copy_from_slice(&s.to_le_bytes()),
            Sample::I24In32 | Sample::I32 => b.copy_from_slice(&wide.to_le_bytes()),
            Sample::I24 => b.copy_from_slice(&wide.to_le_bytes()[1..]),
            Sample::I16 => b.copy_from_slice(&((wide >> 16) as i16).to_le_bytes()),
        }
    }
}

/// Signalled by the input each time samples arrive.
struct Arrived(HANDLE);

// An event handle is meant to be used from several threads
unsafe impl Send for Arrived {}
unsafe impl Sync for Arrived {}

impl Arrived {
    fn new() -> Result<Self, String> {
        unsafe { CreateEventW(None, false, false, None) }.map(Arrived).map_err(|e| e.message())
    }
}

impl Drop for Arrived {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

/// An open device: its client, what signals each period, and the shape of its buffer.
struct Open {
    client: IAudioClient,
    event: HANDLE,
    sample: Sample,
    channels: usize,
    frames: u32,
}

impl Drop for Open {
    fn drop(&mut self) {
        unsafe {
            let _ = self.client.Stop();
            let _ = CloseHandle(self.event);
        }
    }
}

fn refusal(e: windows::core::Error) -> String {
    match e.code() {
        AUDCLNT_E_DEVICE_IN_USE => "Another program is using this device".into(),
        AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED => {
            "Turn on exclusive control for this device in Windows sound settings".into()
        }
        _ => e.message(),
    }
}

fn open(device: &IMMDevice, buffer: u32) -> Result<Open, String> {
    let activate = || unsafe { device.Activate::<IAudioClient>(CLSCTX_ALL, None) }.map_err(refusal);
    let mut client = activate()?;
    let native = unsafe {
        let mix = client.GetMixFormat().map_err(refusal)?;
        let channels = (*mix).nChannels;
        CoTaskMemFree(Some(mix as *const _));
        channels
    };
    // Stereo where the device has it, else all it has
    let choices = if native == 2 { vec![2] } else { vec![native, 2] };
    let (sample, channels) = choices
        .iter()
        .flat_map(|&c| Sample::ALL.into_iter().map(move |s| (s, c)))
        .find(|&(s, c)| {
            let format = s.format(c);
            unsafe { client.IsFormatSupported(AUDCLNT_SHAREMODE_EXCLUSIVE, &format.Format, None) }.is_ok()
        })
        .ok_or("This device does not take 48 kHz in exclusive mode")?;
    let format = sample.format(channels);
    let mut shortest = 0;
    unsafe { client.GetDevicePeriod(None, Some(&mut shortest)) }.map_err(refusal)?;
    // In the 100 ns units the client counts in
    let period_of = |frames: u32| (i64::from(frames) * 10_000_000 + i64::from(SAMPLE_RATE) / 2) / i64::from(SAMPLE_RATE);
    let period = period_of(buffer).max(shortest);
    let initialize = |client: &IAudioClient, period: i64| unsafe {
        client.Initialize(
            AUDCLNT_SHAREMODE_EXCLUSIVE,
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
            period,
            period,
            &format.Format,
            None,
        )
    };
    if let Err(e) = initialize(&client, period) {
        if e.code() != AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED {
            return Err(refusal(e));
        }
        // The driver says which size it would take, and a new client is needed to ask for it
        let aligned = unsafe { client.GetBufferSize() }.map_err(refusal)?;
        client = activate()?;
        initialize(&client, period_of(aligned)).map_err(refusal)?;
    }
    let frames = unsafe { client.GetBufferSize() }.map_err(refusal)?;
    let event = unsafe { CreateEventW(None, false, false, None) }.map_err(refusal)?;
    let open = Open { client, event, sample, channels: usize::from(channels), frames };
    unsafe { open.client.SetEventHandle(event) }.map_err(refusal)?;
    Ok(open)
}

/// What a stream's thread does each period, until it fails.
type Period = Box<dyn FnMut() -> windows::core::Result<()>>;

/// Opens `device` on a thread of its own, which is where its client has to live, and runs what `prepare` returns once
/// each period.
fn run(
    want: String,
    flow: EDataFlow,
    buffer: u32,
    control: Arc<Control>,
    prepare: impl FnOnce(&Open) -> Result<Period, String> + Send + 'static,
) -> Result<(Stream, String), String> {
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let (ready, opened) = mpsc::channel();
    let thread = std::thread::Builder::new()
        .name("rig audio".into())
        .spawn(move || {
            com();
            let mut task = 0;
            // Without it the thread is an ordinary one and drops out under load
            let _ = unsafe { AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut task) };
            let begin = || -> Result<(Open, Period, String), String> {
                let device = find(&want, flow)?;
                let open = open(&device, buffer)?;
                let period = prepare(&open)?;
                unsafe { open.client.Start() }.map_err(refusal)?;
                Ok((open, period, label(&device)))
            };
            let (open, mut period) = match begin() {
                Ok((open, period, name)) => {
                    let _ = ready.send(Ok(name));
                    (open, period)
                }
                Err(e) => {
                    let _ = ready.send(Err(e));
                    return;
                }
            };
            while !stopped.load(Relaxed) {
                // A timeout only comes round to look at `stopped`
                if unsafe { WaitForSingleObject(open.event, 100) } != WAIT_OBJECT_0 {
                    continue;
                }
                if period().is_err() {
                    // The device is gone, or was taken away
                    control.errors.fetch_add(1, Relaxed);
                    control.lost.store(true, Relaxed);
                    break;
                }
            }
        })
        .map_err(|e| e.to_string())?;
    let stream = Stream { stop, thread: Some(thread) };
    let name = opened.recv().map_err(|_| "the audio thread stopped".to_string())??;
    Ok((stream, name))
}

fn recording(open: &Open, mut capture: Capture, channel: usize, arrived: Arc<Arrived>) -> Result<Period, String> {
    let (sample, channels) = (open.sample, open.channels);
    if channel >= channels {
        return Err(format!("This device has {channels} channel(s)"));
    }
    let client: IAudioCaptureClient = unsafe { open.client.GetService() }.map_err(refusal)?;
    let frame = sample.bytes() * channels;
    Ok(Box::new(move || unsafe {
        // In exclusive mode each signal brings one buffer (GetNextPacketSize is for shared mode only)
        let (mut data, mut frames, mut flags) = (std::ptr::null_mut(), 0, 0);
        client.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
        if frames > 0 {
            let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
            let bytes = std::slice::from_raw_parts(data, frames as usize * frame);
            for one in bytes.chunks_exact(frame) {
                capture.push(if silent { 0.0 } else { sample.read(&one[channel * sample.bytes()..]) });
            }
        }
        client.ReleaseBuffer(frames)?;
        SetEvent(arrived.0)
    }))
}

fn playing(open: &Open, mut playback: Playback, arrived: Arc<Arrived>) -> Result<Period, String> {
    let (sample, channels, frames) = (open.sample, open.channels, open.frames);
    let client: IAudioRenderClient = unsafe { open.client.GetService() }.map_err(refusal)?;
    // The first period is silence: the device reads it before the first signal
    unsafe {
        client.GetBuffer(frames).map_err(refusal)?;
        client.ReleaseBuffer(frames, AUDCLNT_BUFFERFLAGS_SILENT.0 as u32).map_err(refusal)?;
    }
    let mut stereo = vec![0.0; 2 * (frames as usize).max(MAX_BLOCK)].into_boxed_slice();
    let width = sample.bytes();
    // Half a period: what is left is still enough to make the sound
    let patience = (frames * 500 / SAMPLE_RATE).max(1);
    Ok(Box::new(move || unsafe {
        // In exclusive mode each signal asks for one whole buffer
        let data = client.GetBuffer(frames)?;
        let bytes = std::slice::from_raw_parts_mut(data, frames as usize * channels * width);
        let stereo = &mut stereo[..2 * frames as usize];
        // Both devices signal at almost the same moment, in either order. When the output is first, the input it is
        // about to play is a few microseconds off
        while playback.waiting() < frames as usize {
            if WaitForSingleObject(arrived.0, patience) != WAIT_OBJECT_0 {
                break;
            }
        }
        playback.fill(stereo);
        bytes.fill(0);
        for (out, pair) in bytes.chunks_exact_mut(channels * width).zip(stereo.chunks_exact(2)) {
            if channels == 1 {
                sample.write((pair[0] + pair[1]) / 2.0, out);
            } else {
                for (slot, &s) in out.chunks_exact_mut(width).zip(pair) {
                    sample.write(s, slot);
                }
            }
        }
        client.ReleaseBuffer(frames, 0)
    }))
}

pub(super) fn start(capture: Capture, playback: Playback, options: &Options) -> Result<(Streams, String, String), String> {
    let control = capture.control.clone();
    let channel = options.channel;
    let arrived = Arc::new(Arrived::new()?);
    let signal = arrived.clone();
    let (input, input_name) = run(options.input.clone(), eCapture, options.buffer, control.clone(), move |open| {
        recording(open, capture, channel, signal)
    })
    .map_err(|e| format!("input: {e}"))?;
    let (output, output_name) = run(options.output.clone(), eRender, options.buffer, control, move |open| {
        playing(open, playback, arrived)
    })
    .map_err(|e| format!("output: {e}"))?;
    Ok((Box::new((input, output)), input_name, output_name))
}
