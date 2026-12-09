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

/** Sends a File to the Android native share sheet in chunks. Returns true on success. */
export async function shareViaAndroid(file) {
    const bridge = window.AndroidShare;
    if (!bridge?.begin?.(file.name)) return false;
    const chunk = 384 * 1024; // a multiple of 3, so each piece is valid base64 on its own
    for (let at = 0; at < file.size; at += chunk) {
        const bytes = new Uint8Array(await file.slice(at, at + chunk).arrayBuffer());
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        if (!bridge.append(btoa(bin))) return false;
    }
    return Boolean(bridge.finish(file.type || 'application/octet-stream', file.name));
}
