// backgroundTask.js
// Unified mobile background-task bridge for long-running JS tasks (bulk mapping, stem splitting, backup/restore).
// On Android, drives BackgroundTaskService via window.AndroidBackgroundTasks.
// On iOS (26+), drives a BGContinuedProcessingTaskRequest via library_task_* commands. No-op elsewhere.

import { isIOSDevice } from './iosAudioUnlock.js';
import { maybePromptNotificationPermission } from './notificationPermission.js';

const cancelHandlers = new Map();
let sequence = 0;

function androidBridge() {
    return globalThis.window?.AndroidBackgroundTasks || null;
}

function iosInvoke() {
    const invoke = globalThis.window?.__TAURI__?.core?.invoke;
    return typeof invoke === 'function' && isIOSDevice() ? invoke : null;
}

function ensureCancelListener() {
    const win = globalThis.window;
    if (!win || win.__onBackgroundTaskCancel) return;
    win.__onBackgroundTaskCancel = (id) => {
        const handler = cancelHandlers.get(String(id));
        if (typeof handler === 'function') {
            try { handler(); } catch { /* ignore */ }
        }
    };
}

const NOOP_HANDLE = Object.freeze({
    update() {},
    end() {},
});

/**
 * Android shows a task's notification only with permission: explains that and asks, once per device (notificationPermission.js).
 * For work whose task does not ask by itself (the first library read, whose task is mostly the native side's, and a slow song load, once it is in). No-op elsewhere.
 */
export function askToShowBackgroundTasks() {
    maybePromptNotificationPermission(androidBridge());
}

/**
 * Starts a platform background task / progress notification for a long-running operation.
 * @param {object} options
 * @param {string} [options.id] - Stable task id (Android); auto-generated if omitted.
 * @param {'sync'|'backup'|'split'|'library'|'song'} [options.kind='sync']
 * @param {string} options.title
 * @param {string} [options.detail='']
 * @param {boolean} [options.indeterminate=true]
 * @param {() => void} [options.onCancel]
 * @returns {{ update: (opts: { title?: string, detail?: string, percent?: number, indeterminate?: boolean }) => void, end: (outcome?: 'done'|'error'|'cancelled', message?: string) => void }}
 */
export function startBackgroundTask({
    id,
    kind = 'sync',
    title,
    detail = '',
    indeterminate = true,
    onCancel = null,
} = {}) {
    const api = androidBridge();
    if (api) {
        const taskId = String(id || `${kind}-${++sequence}`);
        const cancellable = typeof onCancel === 'function';
        if (cancellable) {
            ensureCancelListener();
            cancelHandlers.set(taskId, onCancel);
        }

        let ended = false;
        try {
            api.begin(taskId, String(kind), String(title || 'Working'), String(detail || ''), Boolean(indeterminate), cancellable);
        } catch {
            cancelHandlers.delete(taskId);
            return NOOP_HANDLE;
        }
        if (kind !== 'library' && kind !== 'song') {   // opening a song asks no question: songLoadHold.js asks after a slow one
            maybePromptNotificationPermission(api);
        }

        return {
            update({ title: nextTitle = '', detail: nextDetail = '', percent = 0, indeterminate: nextIndeterminate = false } = {}) {
                if (ended) return;
                const clamped = Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : 0;
                try {
                    api.update(taskId, String(nextTitle || ''), String(nextDetail || ''), clamped, Boolean(nextIndeterminate));
                } catch { /* ignore */ }
            },
            end(outcome = 'done', message = '') {
                if (ended) return;
                ended = true;
                cancelHandlers.delete(taskId);
                try {
                    api.end(taskId, String(outcome || 'done'), String(message || ''));
                } catch { /* ignore */ }
            },
        };
    }

    const invoke = iosInvoke();
    if (invoke && kind !== 'song') {   // on iOS a song's download runs natively, under a task of its own (song_fetch_ios.rs)
        let ended = false;
        let unlisten = null;
        const call = (command, args) => {
            try { Promise.resolve(invoke(command, args)).catch(() => {}); } catch { /* optional */ }
        };
        if (typeof onCancel === 'function') {
            const listen = globalThis.window?.__TAURI__?.event?.listen;
            if (typeof listen === 'function') {
                Promise.resolve(listen('background-task-expired', () => {
                    if (!ended) {
                        try { onCancel(); } catch { /* ignore */ }
                    }
                })).then((fn) => {
                    if (ended) { try { fn?.(); } catch { /* ignore */ } }
                    else unlisten = fn;
                }).catch(() => {});
            }
        }
        call('library_task_begin', {
            kind: String(kind || 'library'),
            title: String(title || ''),
            subtitle: String(detail || ''),
        });
        return {
            update({ percent = 0 } = {}) {
                if (ended || !Number.isFinite(percent)) return;
                call('library_task_progress', { done: Math.round(Math.max(0, Math.min(100, percent)) * 10), total: 1000 });
            },
            end(outcome = 'done') {
                if (ended) return;
                ended = true;
                if (typeof unlisten === 'function') {
                    try { unlisten(); } catch { /* ignore */ }
                    unlisten = null;
                }
                call('library_task_end', { succeeded: outcome === 'done' });
            },
        };
    }

    return NOOP_HANDLE;
}
