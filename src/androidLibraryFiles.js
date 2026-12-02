// androidLibraryFiles.js
// The Android app shows the library folder in the Files app, read-only (build/tauri/android-LibraryDocumentsProvider.kt). On by default; the switch in
// Settings turns it off. Device-local like every setting: never backed up or synced. The native side learns where the folder is (and whether the switch
// is on) through the AndroidLibraryFiles bridge, so it is told again whenever the library folder opens and whenever the switch changes.
const KEY = 'majestictab_android_library_files';   // '0' when off; anything else is on

const bridge = () => globalThis.window?.AndroidLibraryFiles || null;

/** True where the bridge exists (the Android app). */
export const androidLibraryFilesAvailable = () => Boolean(bridge()?.configure);

export const isAndroidLibraryFilesOn = () => { try { return globalThis.localStorage?.getItem(KEY) !== '0'; } catch { return true; } };

/** Tells the native side where the library folder is and whether to show it. Never throws; false when it could not be done. */
export function shareLibraryFolder(root, on = isAndroidLibraryFilesOn()) {
    try { return Boolean(androidLibraryFilesAvailable() && root && bridge().configure(String(root), Boolean(on))); } catch { return false; }
}

export function setAndroidLibraryFilesOn(on, root) {
    try { globalThis.localStorage?.setItem(KEY, on ? '1' : '0'); } catch { /* storage unavailable */ }
    return shareLibraryFolder(root, on);
}
