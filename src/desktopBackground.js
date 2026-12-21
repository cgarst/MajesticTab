// desktopBackground.js
// Windows and macOS: keeping the app running in the tray or menu bar once its window is closed, and opening it there at
// login (build/tauri/src-tauri/src/background.rs). A setting of this computer only.

// Named like the web access keys so that webSeed.js keeps it from browsers
export const KEEP_RUNNING_KEY = 'majestictab_web_host_background';

const tauri = () => globalThis.window?.__TAURI__ || null;
const invoke = (command, args) => tauri().core.invoke(command, args);

/** True in the Windows and macOS apps. */
export function backgroundAvailable() {
    const nav = globalThis.navigator;
    return Boolean(tauri()?.core?.invoke) && /^(win|mac)/i.test(nav?.platform || '') && !(nav.maxTouchPoints > 1);
}

/** True on a Mac, where the icon is in the menu bar. */
export const inMenuBar = () => /^mac/i.test(globalThis.navigator?.platform || '');

export const keepRunningOn = () => { try { return localStorage.getItem(KEEP_RUNNING_KEY) === '1'; } catch { return false; } };

/** Whether the app opens at login, as the system has it; null where this build cannot set it. */
export const openAtLogin = () => invoke('background_open_at_login');
export const setOpenAtLogin = (on) => invoke('background_set_open_at_login', { on });

export async function setKeepRunning(on) {
    await invoke('background_set', { keep: on });
    if (on) {
        localStorage.setItem(KEEP_RUNNING_KEY, '1');
        return;
    }
    localStorage.removeItem(KEEP_RUNNING_KEY);
    // Opening at login starts hidden, which needs the icon this switch brings
    if (await openAtLogin()) await setOpenAtLogin(false);
}

// A hidden window must make no sound and hold no microphone
async function quiet() {
    const [synth, recording, file, metro, tuner] = await Promise.all([
        import('./gpProcessor/gpPlayer.js'),
        import('./audioSync/realAudioController.js'),
        import('./audioSync/audioFilePlayer.js'),
        import('./metronome/metronome.js'),
        import('./tuner/tuner.js'),
    ]);
    synth.pauseSynthPlayer();
    recording.pauseRealAudio();
    file.pauseAudioFile();
    metro.metronome.stop();
    tuner.pitchCraftTuner.stopListening();
    tuner.pitchCraftTuner.stopTone();
}

/** At launch: tells the app what was chosen, and listens for the window being hidden. */
export function initDesktopBackground() {
    if (!backgroundAvailable()) return;
    const failed = (err) => console.warn('[Background]', err);
    tauri().event?.listen('window-hidden', () => { quiet().catch(failed); });
    invoke('background_set', { keep: keepRunningOn() }).catch(failed);
}
