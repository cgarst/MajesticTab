// androidShare.js
// Bridges file saving and sharing to the Android native share sheet (window.AndroidShare)
// or Web Share API on Android browsers.

/** True when running inside the Android native app with its share-sheet bridge. */
export function hasAndroidShare() {
    return typeof window !== 'undefined' && typeof window.AndroidShare?.finish === 'function';
}

export function isAndroidDevice() {
    return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '');
}

/** Sends a File, or several, to the Android native share sheet in chunks. Returns true on success. */
export async function shareViaAndroid(files) {
    const list = Array.isArray(files) ? files : [files];
    const bridge = window.AndroidShare;
    if (!bridge) return false;
    if (!(await sendToAndroid(bridge, list))) return false;
    return Boolean(bridge.finish(list[0].type || 'application/octet-stream', list.length > 1 ? `${list.length} files` : list[0].name));
}

/** Copies the files into the app's cache through the bridge, in chunks. */
async function sendToAndroid(bridge, list) {
    const chunk = 384 * 1024; // a multiple of 3, so each piece is valid base64 on its own
    for (const [i, file] of list.entries()) {
        if (!(i ? bridge.add?.(file.name) : bridge.begin?.(file.name))) return false;
        for (let at = 0; at < file.size; at += chunk) {
            const bytes = new Uint8Array(await file.slice(at, at + chunk).arrayBuffer());
            let bin = '';
            for (let j = 0; j < bytes.length; j += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(j, j + 0x8000));
            if (!bridge.append(btoa(bin))) return false;
        }
    }
    return true;
}

/**
 * Saves a File through Android's save dialog. Resolves 'saved' once the file is written where the person chose,
 * or 'cancelled' when they closed the dialog. Throws when it could not be saved.
 */
export async function saveViaAndroid(file) {
    const bridge = window.AndroidShare;
    if (window.__onAndroidSave) throw new Error('Another file is still being saved.');
    if (!(await sendToAndroid(bridge, [file]))) throw new Error('The file could not be prepared.');
    const outcome = await new Promise((resolve) => {
        window.__onAndroidSave = resolve;
        if (!bridge.save()) resolve('error');
    });
    delete window.__onAndroidSave;
    if (outcome === 'error') throw new Error('The file could not be written there.');
    return outcome;
}
