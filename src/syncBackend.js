// syncBackend.js
// Shared, DOM-free helpers for resolving the configured sync target and opening its store.
// Used by both the interactive Sync task (syncUi.js) and background auto-sync (autoSync.js).
import { createProviderStore } from './storageProviders.js';
import { getPreferredStorage, setPreferredStorage } from './fileProviders.js';
import { isIcloudDriveSupported } from './icloudDrive.js';

export const DRIVE = 'google-drive';
export const FOLDER = 'folder';
export const ICLOUD = 'icloud';
export const S3 = 's3';
export const WEBDAV = 'webdav';

export const LAST_LOCATION_KEY = 'majestictab_sync_location';

// "Keep all files on device" (Settings): off keeps large files in the sync location until they are opened (storage/onlineOnly.js). Device-local.
export const HYBRID_SYNC_KEY = 'majestictab_sync_hybrid';
export const isHybridSyncEnabled = () => { try { return localStorage.getItem(HYBRID_SYNC_KEY) !== '0'; } catch { return true; } };
export const setHybridSyncEnabled = (on) => { try { localStorage.setItem(HYBRID_SYNC_KEY, on ? '1' : '0'); } catch { /* storage unavailable */ } };

/** The cloud services this device can sync with, for text that lists them: no iCloud Drive off Apple devices, no Google Drive in a build without it. */
export function syncProviderNames() {
    return [
        // @googleDrive:begin
        'Google Drive',
        // @googleDrive:end
        ...(isIcloudDriveSupported() ? ['iCloud Drive'] : []),
        'S3',
        'WebDAV',
    ];
}

export const getTarget = getPreferredStorage;
export const setTarget = setPreferredStorage;
export const providerOf = (target) => (target === FOLDER ? 'local' : target);
export const locationOf = (target, store) => `${target}|${store.location}`;

export function rememberLocation(location) {
    try { localStorage.setItem(LAST_LOCATION_KEY, location); } catch (_) {}
}

const LAST_SYNCED_KEY = 'majestictab_last_synced';

/** A sync with `location` finished. */
export function noteSynced(location) {
    rememberLocation(location);
    try { localStorage.setItem(LAST_SYNCED_KEY, JSON.stringify({ location, at: Date.now() })); } catch (_) {}
}

export function lastSyncedAt() {
    try {
        const l = localStorage.getItem(LAST_LOCATION_KEY);
        if (!l) return 0;
        const noted = JSON.parse(localStorage.getItem(LAST_SYNCED_KEY) || 'null');
        return noted?.location === l ? noted.at : 0;
    } catch (_) {
        return 0;
    }
}

export async function appVersion() {
    try {
        const [{ default: info }, { formatBuildVersion }] = await Promise.all([import('./build-info.js'), import('./updater.js')]);
        return formatBuildVersion(info);
    } catch (_) {
        return '';
    }
}

export function targetLabel(target) {
    return target === DRIVE ? 'Google Drive'
        : target === ICLOUD ? 'iCloud Drive'
            : target === S3 ? 'your S3 bucket'
                : target === WEBDAV ? 'your WebDAV server'
                    : 'your backup folder';
}

/** Is the target ready to use? @returns {Promise<{status: 'ready'}|{status: string, folderName?: string}>} */
export async function checkTarget(target, { interactive = false } = {}) {
    // @googleDrive:begin
    if (target === DRIVE) {
        const { isTokenValid, ensureFreshToken } = await import('./googleDrive.js');
        await ensureFreshToken();
        return { status: isTokenValid() ? 'ready' : 'needs-auth' };
    }
    // @googleDrive:end
    if (target === ICLOUD) {
        const { getIcloudBackupFolder } = await import('./folderBackup.js');
        return { status: (await getIcloudBackupFolder()) ? 'ready' : 'needs-icloud' };
    }
    if (target === S3) {
        const { getS3Config } = await import('./s3Client.js');
        return { status: getS3Config() ? 'ready' : 'needs-s3' };
    }
    if (target === WEBDAV) {
        const { getWebDavConfig } = await import('./webdavClient.js');
        return { status: getWebDavConfig() ? 'ready' : 'needs-webdav' };
    }
    const folders = await import('./folderBackup.js');
    let handle = await folders.getSavedBackupFolder();
    if (!handle && interactive) handle = await folders.pickBackupFolder();
    if (!handle) return { status: 'needs-folder' };
    const granted = interactive
        ? await folders.ensureFolderPermission(handle)
        : (await folders.queryFolderPermission(handle)) === 'granted';
    return granted ? { status: 'ready' } : { status: 'needs-permission', folderName: handle.name };
}

/** Opens a configured target non-interactively for background sync. */
export async function openSyncStore(target, { interactive = false } = {}) {
    const resolved = await checkTarget(target, { interactive });
    if (resolved.status !== 'ready') return { status: resolved.status, folderName: resolved.folderName };
    const store = await createProviderStore(providerOf(target));
    if (!store) return { status: `needs-${target === FOLDER ? 'folder' : target}` };
    // `location` is the key of this location's sync records: the same one the sync screens use
    return { status: 'ready', store, location: locationOf(target, store) };
}

/** This device's sync location, opened without asking anything: { remote, location } or null (none set, offline, or not ready). */
export async function openSyncLocation() {
    if (globalThis.navigator?.onLine === false) return null;
    const target = getTarget();
    if (!target) return null;
    const opened = await openSyncStore(target, { interactive: false });
    if (opened?.status !== 'ready' || !opened.store) return null;
    return { remote: opened.store, location: `${target}|${opened.store.location}` };   // the same key as the sync screens (baseline of that location)
}
