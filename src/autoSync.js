// autoSync.js
// Background two-way data sync scheduler and single-flight coordinator.
// Syncs the folder library (folderLibrary.syncTree) non-interactively and pauses quietly whenever user action is required (auth, folder
// permission, or a sync that would change many songs).
import { treePausedDetail } from './syncTreeView.js';
import { startBackgroundTask } from './utils/androidBackgroundTask.js';

export const AUTO_SYNC_KEY = 'majestictab_auto_sync';
export const DATA_CHANGED_EVENT = 'majestictab:data-changed';
export const STATE_CHANGED_EVENT = 'autoSyncStateChanged';

const STARTUP_DELAY_MS = 4000;
const DIRTY_DEBOUNCE_MS = 20000;
const VISIBILITY_COOLDOWN_MS = 120000;
const PERIODIC_INTERVAL_MS = 600000;

export function isAutoSyncEnabled() {
    try { return localStorage.getItem(AUTO_SYNC_KEY) === '1'; } catch (_) { return false; }
}

export function setAutoSyncEnabled(enabled) {
    try { localStorage.setItem(AUTO_SYNC_KEY, enabled ? '1' : '0'); } catch (_) {}
    if (!enabled && defaultController) defaultController.cancelPending();
}

/** Dispatches a lightweight signal when local library, tab, setlist, or sync-point data changes. */
export function notifyDataChanged() {
    try {
        if (typeof globalThis.window?.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            globalThis.window.dispatchEvent(new CustomEvent(DATA_CHANGED_EVENT));
        }
    } catch (_) {}
}

/**
 * Creates an auto-sync controller with injectable dependencies for unit testing.
 */
export function createAutoSyncController(deps) {
    const {
        isEnabled,
        getTarget: readTarget,
        openStore,
        treeSync,   // async ({ store, location }) -> a syncTree result; null on a device that keeps no library (which never syncs)
        onRememberLocation,
        onPulledChanges,
        onReport,
        onStateChange,
        isOnline = () => true,
        isBusy = () => false,
        now = () => Date.now(),
        setTimeoutFn = setTimeout,
        clearTimeoutFn = clearTimeout,
        dirtyDebounceMs = DIRTY_DEBOUNCE_MS,
        visibilityCooldownMs = VISIBILITY_COOLDOWN_MS,
    } = deps;

    let state = { status: 'idle', reason: null, detail: null, progress: null, lastAttemptAt: 0 };
    let inFlight = null;
    let pending = false;
    let dirtyTimer = null;
    let holds = 0;
    let manual = false;   // the run in flight was asked for with "Sync now"

    const setState = (next) => {
        state = { ...state, ...next };
        onStateChange?.(state);
    };

    const getState = () => ({ ...state });

    const cancelPending = () => {
        pending = false;
        if (dirtyTimer !== null) {
            clearTimeoutFn(dirtyTimer);
            dirtyTimer = null;
        }
        if (state.status !== 'syncing') {
            setState({ status: 'idle', reason: null, detail: null, progress: null });
        }
    };

    const runWithLock = async (fn) => {
        if (inFlight) return inFlight;
        const p = (async () => {
            try { return await fn(); } finally { inFlight = null; }
        })();
        inFlight = p;
        return p;
    };

    const executeSync = async () => {
        const target = readTarget();
        if (!target) {
            setState({ status: 'paused', reason: 'needs-setup', detail: null, progress: null });
            return { status: 'paused', reason: 'needs-setup' };
        }
        const lastAttemptAt = now();
        setState({ status: 'syncing', reason: null, detail: null, progress: null, lastAttemptAt });

        try {
            const opened = await openStore(target);
            if (opened.status !== 'ready') {
                setState({ status: 'paused', reason: opened.status, detail: opened.folderName || null, progress: null });
                return { status: 'paused', reason: opened.status };
            }
            const { store } = opened;
            const loc = opened.location || `${target}|${store.location}`;

            const tree = await treeSync({ store, location: loc });
            if (!tree) {
                setState({ status: 'idle', reason: null, detail: null, progress: null });
                return { status: 'skipped', reason: 'no-library' };
            }
            if (tree.status !== 'done') {
                // more than 20 songs would change: nothing was applied; the person runs it by hand
                setState({ status: 'paused', reason: 'needs-review', detail: tree.gate ? treePausedDetail(tree.gate) : null, progress: null });
                return { status: 'paused', reason: 'needs-review' };
            }
            onRememberLocation?.(loc);
            setState({ status: 'idle', reason: null, detail: null, progress: null });
            if (tree.report?.entries?.length) onReport?.(tree.report, { manual });
            if (tree.plan.items.some((i) => i.ok !== false && i.direction !== 'toCloud' && i.action !== 'forget' && i.action !== 'note' && i.action !== 'skip')) onPulledChanges?.(tree);
            return { status: 'ok', result: tree };
        } catch (err) {
            setState({ status: 'error', reason: 'error', detail: err?.message || 'Sync failed', progress: null });
            return { status: 'error', error: err };
        }
    };

    const run = async ({ force = false, reason = 'auto' } = {}) => {
        // "Sync now" runs with auto-sync off too; everything else waits for the switch
        if (!isEnabled() && reason !== 'manual') return { status: 'skipped', reason: 'disabled' };
        if (holds > 0) {
            // A restore or bulk import is changing the library: no run starts, forced ones included
            pending = true;
            return { status: 'deferred', reason: 'held' };
        }
        if (inFlight) {
            pending = true;
            return inFlight;
        }
        if (!force && isBusy()) {
            pending = true;
            return { status: 'deferred', reason: 'busy' };
        }
        if (!isOnline()) {
            setState({ status: 'paused', reason: 'offline', detail: null, progress: null });
            return { status: 'paused', reason: 'offline' };
        }
        if (!force && reason === 'visibility' && state.lastAttemptAt && (now() - state.lastAttemptAt) < visibilityCooldownMs) {
            return { status: 'skipped', reason: 'cooldown' };
        }

        pending = false;
        manual = reason === 'manual';
        const res = await runWithLock(executeSync);
        if (pending && isEnabled() && state.status === 'idle') {
            pending = false;
            return run({ force: false, reason: 'pending' });
        }
        return res;
    };

    const markDirty = () => {
        if (!isEnabled()) return;
        if (dirtyTimer !== null) clearTimeoutFn(dirtyTimer);
        dirtyTimer = setTimeoutFn(() => {
            dirtyTimer = null;
            return run({ reason: 'dirty' });
        }, dirtyDebounceMs);
    };

    // Keeps auto-sync from starting while fn runs, and waits for a sync already in flight. A run that was
    // asked for meanwhile is rescheduled through the dirty debounce once the last hold ends.
    const hold = async (fn) => {
        holds++;
        try {
            if (inFlight) await inFlight.catch(() => {});
            return await fn();
        } finally {
            holds--;
            if (holds === 0 && pending) {
                pending = false;
                markDirty();
            }
        }
    };

    const clearPause = () => {
        if (state.status === 'paused' || state.status === 'error') {
            setState({ status: 'idle', reason: null, detail: null, progress: null });
        }
    };

    return {
        run,
        markDirty,
        cancelPending,
        clearPause,
        getState,
        isRunning: () => Boolean(inFlight),
        runExclusive: runWithLock,
        hold,
    };
}

let defaultController = null;
let initialized = false;
let autoSyncBg = null;
let autoSyncBgTimer = null;

function clearAutoSyncBgTimer() {
    if (autoSyncBgTimer !== null) {
        clearTimeout(autoSyncBgTimer);
        autoSyncBgTimer = null;
    }
}

function updateAutoSyncBg(state) {
    if (state?.status === 'syncing') {
        const p = state.progress;
        if (!autoSyncBg && p?.total >= 5) {
            clearAutoSyncBgTimer();
            autoSyncBg = startBackgroundTask({
                id: 'auto-sync',
                kind: 'sync',
                title: 'Syncing library',
                detail: p.name || '',
                indeterminate: false,
            });
        } else if (!autoSyncBg && autoSyncBgTimer === null) {
            autoSyncBgTimer = setTimeout(() => {
                autoSyncBgTimer = null;
                const cur = defaultController?.getState();
                if (cur?.status === 'syncing' && !autoSyncBg) {
                    autoSyncBg = startBackgroundTask({
                        id: 'auto-sync',
                        kind: 'sync',
                        title: 'Syncing library',
                        detail: cur.progress?.name || 'Checking for changes…',
                        indeterminate: !(cur.progress?.total > 0),
                    });
                }
            }, 2500);
        }
        if (autoSyncBg && p?.total > 0) {
            autoSyncBg.update({
                detail: p.name || `${p.current} of ${p.total}`,
                percent: Math.round((p.current / p.total) * 100),
                indeterminate: false,
            });
        }
        return;
    }
    clearAutoSyncBgTimer();
    if (autoSyncBg) {
        autoSyncBg.end(state?.status === 'error' ? 'error' : 'done', '');
        autoSyncBg = null;
    }
}

function isBrowserBusy() {
    try {
        const sync = document.getElementById('syncModal');
        if (sync && sync.style.display !== 'none') return true;
        if (document.getElementById('audioSyncModal')?.style.display === 'block') return true;
        if (document.body?.classList.contains('is-playing')) return true;
    } catch (_) {}
    return false;
}

function getController() {
    if (defaultController) return defaultController;
    // Lazy-load browser-coupled storage/provider modules so autoSync.js stays Node-safe and light at startup.
    const load = () => import('./syncBackend.js');
    defaultController = createAutoSyncController({
        isEnabled: isAutoSyncEnabled,
        getTarget: () => true,   // the chosen target is read in openStore, which also names the location
        openStore: async () => {
            const backend = await load();
            const target = backend.getTarget();
            if (!target) return { status: 'needs-setup' };
            return backend.openSyncStore(target, { interactive: false });
        },
        treeSync: async ({ store, location }) => {
            const { getFolderLibrary } = await import('./folderLibraryPath.js');
            const lib = getFolderLibrary();
            if (!lib?.enabled) return null;
            await lib.refresh();
            return lib.syncTree(store, { location, auto: true, history: null });
        },
        onRememberLocation: async (loc) => (await load()).noteSynced(loc),
        isOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
        isBusy: isBrowserBusy,
        onStateChange: (state) => {
            try {
                window.dispatchEvent(new CustomEvent(STATE_CHANGED_EVENT, { detail: state }));
            } catch (_) {}
            updateAutoSyncBg(state);
        },
        // The same report a manual sync keeps: stored on this device (the last 20), announced for a quiet line in the UI
        onReport: async (treeReport, { manual = false } = {}) => {
            try {
                const { recordReport } = await import('./syncReport.js');
                const report = { ...treeReport, source: manual ? 'manual' : 'auto' };
                recordReport(localStorage, report);
                window.dispatchEvent(new CustomEvent('majestictab:sync-report', { detail: report }));
            } catch (_) {}
        },
        onPulledChanges: () => {
            try {
                window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                window.dispatchEvent(new CustomEvent('library:refresh'));
            } catch (_) {}
        },
    });
    return defaultController;
}

export function getAutoSyncState() {
    return getController().getState();
}

export function isSyncRunning() {
    return getController().isRunning();
}

export function runWithSyncLock(fn) {
    return getController().runExclusive(fn);
}

/** Runs fn with auto-sync held off: for restores, wipes and bulk imports that rewrite the library. */
export function holdSync(fn) {
    return getController().hold(fn);
}

export function onManualSyncComplete() {
    getController().clearPause();
}

export function triggerAutoSync(opts = {}) {
    return getController().run(opts);
}

export function markSyncDirty() {
    return getController().markDirty();
}

export function initAutoSync() {
    const ctrl = getController();
    if (initialized) return ctrl;
    initialized = true;

    const onLocalChange = () => {
        if (!ctrl.isRunning()) ctrl.markDirty();
    };
    window.addEventListener(DATA_CHANGED_EVENT, onLocalChange);
    window.addEventListener('libraryDataChanged', onLocalChange);

    window.addEventListener('online', () => {
        const s = ctrl.getState();
        if (s.status === 'paused' && (s.reason === 'offline' || s.reason === 'error')) {
            ctrl.clearPause();
            ctrl.run({ force: true, reason: 'online' });
        } else if (s.status === 'error') {
            ctrl.clearPause();
            ctrl.run({ force: true, reason: 'online' });
        }
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            ctrl.run({ reason: 'visibility' });
        }
    });

    window.addEventListener('googleAuthSuccess', () => {
        const s = ctrl.getState();
        if (s.status === 'paused' && s.reason === 'needs-auth') {
            ctrl.clearPause();
            ctrl.run({ force: true, reason: 'auth' });
        }
    });

    setTimeout(() => {
        if (document.visibilityState !== 'hidden') ctrl.run({ reason: 'startup' });
    }, STARTUP_DELAY_MS);

    setInterval(() => {
        if (document.visibilityState === 'visible') ctrl.run({ reason: 'periodic' });
    }, PERIODIC_INTERVAL_MS);

    return ctrl;
}
