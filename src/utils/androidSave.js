// androidSave.js
// Saving files in the Android app, through its native bridge (window.AndroidSave): the system's save screen for one file, its folder
// picker for several.

/** True when running inside the Android native app with its save bridge. */
export function hasAndroidSave() {
    return typeof window !== 'undefined' && typeof window.AndroidSave?.save === 'function';
}

/** Copies the files into the app's cache through the bridge, in chunks. */
async function sendToAndroid(bridge, list) {
    const chunk = 384 * 1024; // a multiple of 3, so each piece is valid base64 on its own
    for (const [i, file] of list.entries()) {
        if (!(i ? bridge.add(file.name) : bridge.begin(file.name))) return false;
        for (let at = 0; at < file.size; at += chunk) {
            const bytes = new Uint8Array(await file.slice(at, at + chunk).arrayBuffer());
            let bin = '';
            for (let j = 0; j < bytes.length; j += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(j, j + 0x8000));
            if (!bridge.append(btoa(bin))) return false;
        }
    }
    return true;
}

/** Opens the share sheet for a File. False where the app cannot, so the caller saves it instead. */
export async function shareViaAndroid(file) {
    const bridge = globalThis.window?.AndroidSave;
    if (typeof bridge?.share !== 'function' || window.__onAndroidSave) return false;
    return (await sendToAndroid(bridge, [file])) && bridge.share();
}

/**
 * Saves a File, or several, where the person chooses. Resolves 'saved' once everything is written, or 'cancelled' when they closed
 * the screen. Throws when it could not be saved.
 */
export async function saveViaAndroid(files) {
    const bridge = window.AndroidSave;
    if (window.__onAndroidSave) throw new Error('Another file is still being saved.');
    if (!(await sendToAndroid(bridge, [files].flat()))) throw new Error('The file could not be prepared.');
    const outcome = await new Promise((resolve) => {
        window.__onAndroidSave = resolve;
        if (!bridge.save()) resolve('error');
    });
    delete window.__onAndroidSave;
    if (outcome === 'error') throw new Error('The file could not be written there.');
    return outcome;
}
