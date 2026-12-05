// audioDuration.js
// The length of an audio file as its header gives it, read by an audio element. Nothing is decoded.

const TIMEOUT_MS = 10000;

/**
 * Resolves with `{ durationMs }` (null when the webview does not say in time), or with null when it cannot play the file.
 */
export function readAudioDuration(data, type = 'audio/mpeg') {
    if (typeof Audio !== 'function') return Promise.resolve({ durationMs: null });
    return new Promise((resolve) => {
        const url = URL.createObjectURL(new Blob([data], { type: type || 'audio/mpeg' }));
        const audio = new Audio();
        let timer = null;
        const done = (result) => {
            clearTimeout(timer);
            audio.onloadedmetadata = audio.onerror = null;
            audio.removeAttribute('src');
            URL.revokeObjectURL(url);
            resolve(result);
        };
        audio.preload = 'metadata';
        audio.onloadedmetadata = () => done({ durationMs: Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : null });
        audio.onerror = () => done(null);
        timer = setTimeout(() => done({ durationMs: null }), TIMEOUT_MS);
        audio.src = url;
    });
}
