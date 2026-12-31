//! NAM Rig's audio session on iOS. cpal opens RemoteIO units but never sets the category, so this does: play and
//! record, measurement mode (no processing on the input), the buffer the person chose, and mixed with the webview's
//! own sound, which stays in the page's session.

use std::sync::mpsc;
use std::time::Duration;

use block2::RcBlock;
use objc2::runtime::Bool;
use objc2_avf_audio::{
    AVAudioSession, AVAudioSessionCategoryOptions, AVAudioSessionCategoryPlayAndRecord,
    AVAudioSessionCategorySoloAmbient, AVAudioSessionModeDefault, AVAudioSessionModeMeasurement,
    AVAudioSessionPortBluetoothHFP, AVAudioSessionPortBuiltInMic, AVAudioSessionSetActiveOptions,
};

use rig::SAMPLE_RATE;

/// Appends a line to `tmp/majestictab-ios.log`, which the shared log includes and a computer can read.
pub fn log(line: &str) {
    use std::io::Write;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() % 100_000);
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(std::env::temp_dir().join("majestictab-ios.log")) {
        let _ = writeln!(file, "{now} rig: {line}");
    }
}

/// Asks for the microphone, which an audio interface's input counts as. Blocks until the person answers.
#[allow(deprecated)] // AVAudioApplication's replacement is iOS 17 and newer; the app runs on 15
pub fn permission() -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    let answer = RcBlock::new(move |granted: Bool| {
        let _ = tx.send(granted.as_bool());
    });
    unsafe { AVAudioSession::sharedInstance().requestRecordPermission(&answer) };
    match rx.recv_timeout(Duration::from_secs(120)) {
        Ok(true) => Ok(()),
        _ => Err("Allow MajesticTab to use the microphone in the Settings app".into()),
    }
}

/// The input the session is on: its id and what kind of port it is.
fn input() -> Option<(String, bool)> {
    let port = unsafe { AVAudioSession::sharedInstance().currentRoute().inputs() }.firstObject()?;
    let kind = unsafe { port.portType() };
    // The phone's own microphone, or a Bluetooth headset's, would howl or lag too far to play through
    let unfit = [unsafe { AVAudioSessionPortBuiltInMic }, unsafe { AVAudioSessionPortBluetoothHFP }]
        .into_iter()
        .flatten()
        .any(|bad| *kind == *bad);
    Some((unsafe { port.UID() }.to_string(), unfit))
}

/// The session in words, for the app's log: what the system made of the settings, which anything else may change.
pub fn describe() -> String {
    let session = unsafe { AVAudioSession::sharedInstance() };
    let route = unsafe { session.currentRoute() };
    let ports = |ports: objc2::rc::Retained<objc2_foundation::NSArray<objc2_avf_audio::AVAudioSessionPortDescription>>| {
        ports.iter().map(|p| unsafe { p.portType() }.to_string()).collect::<Vec<_>>().join("+")
    };
    unsafe {
        format!(
            "{} {} {} Hz, {:.1} ms, in {}, out {}",
            session.category(),
            session.mode(),
            session.sampleRate(),
            session.IOBufferDuration() * 1000.0,
            ports(route.inputs()),
            ports(route.outputs()),
        )
    }
}

/// The active session, given back when dropped.
pub struct Session {
    port: String,
}

impl Session {
    pub fn open(buffer: u32) -> Result<Session, String> {
        let session = unsafe { AVAudioSession::sharedInstance() };
        let (Some(category), Some(mode)) =
            (unsafe { AVAudioSessionCategoryPlayAndRecord }, unsafe { AVAudioSessionModeMeasurement })
        else {
            return Err("This device cannot play and record at once".into());
        };
        // No HFP: a Bluetooth headset then only listens, and the guitar stays on the cable
        let options = AVAudioSessionCategoryOptions::MixWithOthers
            | AVAudioSessionCategoryOptions::DefaultToSpeaker
            | AVAudioSessionCategoryOptions::AllowBluetoothA2DP;
        log("setting the session's category");
        unsafe {
            session.setCategory_mode_options_error(category, mode, options).map_err(|e| e.to_string())?;
            // Preferences: the system may give other values, and the streams take what it gives
            let _ = session.setPreferredSampleRate_error(f64::from(SAMPLE_RATE));
            let _ = session.setPreferredIOBufferDuration_error(f64::from(buffer) / f64::from(SAMPLE_RATE));
            log("activating the session");
            session.setActive_error(true).map_err(|e| e.to_string())?;
            log("session active");
        }
        // Made before the input is checked, so that a refusal gives the session back
        let mut open = Session { port: String::new() };
        match input() {
            Some((port, false)) => open.port = port,
            _ => return Err("Plug your guitar's audio interface into this device".into()),
        }
        Ok(open)
    }

    /// Whether the input is still the one the rig was started on. Plugging or unplugging moves it.
    pub fn current(&self) -> bool {
        input().is_some_and(|(port, _)| port == self.port)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let session = unsafe { AVAudioSession::sharedInstance() };
        log("deactivating the session");
        unsafe {
            let _ = session.setActive_withOptions_error(false, AVAudioSessionSetActiveOptions::NotifyOthersOnDeactivation);
            log("restoring the session's category");
            if let (Some(category), Some(mode)) = (AVAudioSessionCategorySoloAmbient, AVAudioSessionModeDefault) {
                let _ = session.setCategory_mode_options_error(category, mode, AVAudioSessionCategoryOptions::empty());
            }
        }
    }
}
