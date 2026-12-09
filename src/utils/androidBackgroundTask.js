// androidBackgroundTask.js
// Bridges long-running JS tasks (sync, backup/restore, stem splitting, the first read of a library) to Android's BackgroundTaskService
// so Android keeps the app alive in the background and shows a progress notification. No-op elsewhere.

const cancelHandlers = new Map();
let sequence = 0;

function bridge() {
    return globalThis.window?.AndroidBackgroundTasks || null;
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
 * Starts an Android foreground-service progress notification for a long-running task.
 * @param {object} options
 * @param {string} [options.id] - Stable task id; auto-generated if omitted.
 * @param {'sync'|'backup'|'split'|'library'} [options.kind='sync']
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
    const api = bridge();
    if (!api) return NOOP_HANDLE;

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
