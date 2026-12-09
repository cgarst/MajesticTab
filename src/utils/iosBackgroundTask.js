// iosBackgroundTask.js
// The iPhone app's side of a long task that goes on when the app is left (iOS 26 and newer): the native continued processing task and its progress
// display (src-tauri/src/library_task_ios.rs). The same handle as androidBackgroundTask.js, a no-op anywhere else. It keeps the app running and shows
// progress; the work itself stays in the page.
import { isIOSDevice } from './iosAudioUnlock.js';

const NOOP_HANDLE = Object.freeze({ update() {}, end() {} });

/**
 * @param {object} options
 * @param {string} [options.detail] - what is shown under the title
 * @returns {{ update: (opts: { percent?: number }) => void, end: (outcome?: 'done'|'error'|'cancelled', message?: string) => void }}
 */
export function startIosBackgroundTask({ detail = '' } = {}) {
    const invoke = globalThis.window?.__TAURI__?.core?.invoke;
    if (typeof invoke !== 'function' || !isIOSDevice()) return NOOP_HANDLE;
    let ended = false;
    const call = (command, args) => { try { Promise.resolve(invoke(command, args)).catch(() => {}); } catch { /* optional */ } };
    call('library_task_begin', { subtitle: String(detail || '') });
    return {
        update({ percent = 0 } = {}) {
            if (ended || !Number.isFinite(percent)) return;
            call('library_task_progress', { done: Math.round(Math.max(0, Math.min(100, percent)) * 10), total: 1000 });
        },
        end(outcome = 'done') {
            if (ended) return;
            ended = true;
            call('library_task_end', { succeeded: outcome === 'done' });
        },
    };
}
