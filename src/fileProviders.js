// fileProviders.js
// Abstracted file providers for importing tab files and persisting them into the app file store.

import { saveStoredFile } from './fileStore.js';
import { loadFile } from './main.js';
// @googleDrive:begin
import { openDrivePicker, redirectToGoogleAuth, isTokenValid, ensureFreshToken, usesNativeDrivePicker } from './googleDrive.js';
// @googleDrive:end
import { isIcloudDriveSupported } from './icloudDrive.js';
import { hasFeature } from './channel.js';
import { isIOSDevice } from './utils/iosAudioUnlock.js';
import { openWebSearch, isNative as isNativeApp } from './webSearch.js';
import { unwrapRedirectUrl } from './urlImport/openFromUrl.js';
import { addTabOptionToSong, addTabOptionToAlbum, getSongById } from './libraryStore.js';
import { detectFileMetadata } from './utils/tuningUtils.js';
import { isSupportedTabFile } from './utils/fileHandlingUtils.js';
import { isMpakFile, openMpak, unpackMpak, applyMpakExtras } from './mpak.js';
import { showToast } from './utils/toast.js';
import { songKeyFor, ownSongKey } from './songKey.js';
import { fileForPath, pathLibrary, getFolderLibrary } from './folderLibraryPath.js';
import { libraryHere } from './libraryHere.js';

const providers = new Map();

/**
 * Base Provider interface
 * @typedef {Object} FileProvider
 * @property {string} id - Unique identifier
 * @property {string} name - Display name
 * @property {string} [icon] - Bootstrap Icons class
 * @property {string} [saveDescription] - Shown instead of `description` where the provider is picked as a save target (Backup)
 * @property {function(Object=): Promise<File|void>} open - Handles user interaction and importing
 */

/**
 * Register a file provider
 * @param {FileProvider} provider
 */
export function registerFileProvider(provider) {
    if (!provider || !provider.id || typeof provider.open !== 'function') {
        throw new TypeError('Provider must have an id and open() function.');
    }
    providers.set(provider.id, provider);
}

/**
 * Get a provider by ID
 * @param {string} id
 * @returns {FileProvider|undefined}
 */
export function getFileProvider(id) {
    if (providers.has(id)) {
        return providers.get(id);
    }
    return undefined;
}

// A browser without its library flag (libraryHere.js) opens files from the device and the cloud drives only: no web search, S3, WebDAV or From URL
const LIBRARY_ONLY_PROVIDERS = new Set(['web-search', 's3', 'webdav', 'url']);

/**
 * Get all registered file providers (filtered for current environment)
 * @returns {Array<FileProvider>}
 */
export function getFileProviders() {
    const all = Array.from(providers.values());
    return libraryHere() ? all : all.filter(p => !LIBRARY_ONLY_PROVIDERS.has(p.id));
}

/**
 * Execute the open action for a specific provider
 * @param {string} id
 * @param {Object} [options]
 */
export async function openFromProvider(id, options = {}) {
    const provider = getFileProvider(id);
    if (!provider) {
        console.error(`File provider "${id}" not found.`);
        return;
    }
    return provider.open(options);
}

/**
 * Get all registered file providers that support saving (excludes web search)
 * @returns {Array<FileProvider>}
 */
export function getSaveProviders() {
    return getFileProviders().filter(p => !p.id.startsWith('web-search') && typeof p.save === 'function');
}

const SYNC_TARGET_KEY = 'majestictab_sync_target';

/** Where the user keeps their library: 'google-drive', 'icloud', 's3', 'webdav', 'folder', or null until they choose. Shared by Sync and Backup. */
export function getPreferredStorage() {
    try {
        const target = localStorage.getItem(SYNC_TARGET_KEY);
        return target === 'google-drive' && !hasFeature('googleDrive') ? null : target;
    } catch (_) { return null; }
}

export function setPreferredStorage(target) {
    try { localStorage.setItem(SYNC_TARGET_KEY, target); } catch (_) {}
}

/**
 * Save a file/blob to a specific provider
 * @param {string} id - Provider ID
 * @param {Blob|File} fileBlob
 * @param {string} filename
 * @param {Object} [options]
 */
export async function saveToProvider(id, fileBlob, filename, options = {}) {
    const provider = getFileProvider(id);
    if (!provider) {
        throw new Error(`File provider "${id}" not found.`);
    }
    if (provider.id.startsWith('web-search')) {
        throw new Error('Web Search does not support saving files.');
    }
    if (typeof provider.save !== 'function') {
        throw new Error(`Provider "${provider.name}" does not support saving files.`);
    }
    return provider.save(fileBlob, filename, options);
}

/**
 * Open a local File object directly (used by drag-and-drop)
 * @param {File} file
 */
export async function openLocalFile(file) {
    if (await (await import('./bulkFill/guideTarget.js')).claimForGuide(file)) return;
    if (isMpakFile(file)) return openMpakSafely(file);
    if (!(await isSupportedTabFile(file))) {
        showToast(`"${file.name}" is not a supported tab file (.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak)`, 'warning');
        return;
    }
    await loadFile(file);
}

/**
 * Opens a folder-library song by path (path id; the caller checks with pathLibrary). Reads only. `beforeLoad` runs once the file is in hand.
 * @returns {Promise<boolean>} false when the score cannot be read here (a pack, a missing file)
 */
export async function openLibraryPath(path, tabRef = null, context = {}, { beforeLoad, beforeOpen } = {}) {
    const file = await fileForPath(path, tabRef);
    if (!file) return false;
    await beforeOpen?.(file);
    file.setlistId = context.setlistId || null;
    file.setlistItemId = context.setlistItemId || null;
    beforeLoad?.();
    await loadFile(file);
    // the rest of the song (its other tabs, recordings, mappings) comes down now, in the background, so a song opened is never left partly here (folderLibrary.downloadSong)
    pathLibrary(path)?.downloadSong?.(path).catch((err) => console.warn('[library] the song was not downloaded whole', err));
    return true;
}

async function openMpakSafely(file) {
    try {
        await openMpak(file);
    } catch (err) {
        showToast(err?.message || 'Could not open that song file', 'error');
    }
}

/**
 * Adds a tab file to a library song, whatever its format (a song bundle brings its recordings too).
 * With `quiet` it shows no success toast and does not announce the change: the caller (a run over many songs) does that once.
 * @returns {Promise<boolean>} true when the file was added
 */
export async function attachTabToSong(file, song, { quiet = false } = {}) {
    return (await handlePickedFile(file, { songId: song.id, targetSong: song, quiet })) === true;
}

/** Attach or open a file the user picked, depending on what the caller asked for (song, album, callback or plain open). */
async function handlePickedFile(file, options = {}) {
    if (isMpakFile(file) && !options.onFileSelected && !options.songId && !options.targetSong?.id && !options.isAlbumTab) return openMpakSafely(file);
    let mpakBundle = null;
    if (isMpakFile(file)) {
        try {
            mpakBundle = await unpackMpak(file);
            file = mpakBundle.tabFile;
        } catch (err) {
            showToast(err?.message || 'Could not open that song file', 'error');
            return;
        }
    }
    if (typeof options.onFileSelected === 'function' || options.songId || options.targetSong?.id || options.isAlbumTab) {
        if (!(await isSupportedTabFile(file))) {
            showToast(`"${file.name}" is not a supported tab file (.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak)`, 'warning');
            return;
        }
    }

    if (typeof options.onFileSelected === 'function') {
        try {
            const meta = await detectFileMetadata(file, file.name);
            // noStore: the caller keeps the file itself (the folder library), so no copy goes into the old file store
            const stored = options.noStore ? { id: null } : await saveStoredFile(file, 'local', {
                sourceUrl: file.sourceUrl || null,
                sourceWebsite: file.sourceWebsite || null
            });
            options.onFileSelected({
                file,
                providerId: 'local',
                fileStoreId: stored.id,
                name: file.name,
                meta,
                sourceUrl: file.sourceUrl || null,
                sourceWebsite: file.sourceWebsite || null,
                mpakBundle
            });
        } catch (err) {
            console.warn('Could not persist file to store:', err);
            showToast('Error attaching tab file', 'error');
        }
        return;
    }

    const targetId = options.songId || options.targetSong?.id;
    const isAlbumTab = Boolean(options.isAlbumTab && options.albumTitle);

    // Folder library: a path song gets the score, or the whole .mpak as it is, in its folder; nothing goes to the old stores
    if (targetId && pathLibrary(targetId)) {
        try {
            const { folderLibraryOn } = await import('./folderLibraryAdd.js');
            const meta = mpakBundle ? null : await detectFileMetadata(file, file.name).catch(() => null);
            const req = mpakBundle?.packFile
                ? { path: targetId, pack: { name: mpakBundle.packFile.name, data: new Uint8Array(await mpakBundle.packFile.arrayBuffer()), scoreHashes: (mpakBundle.header?.scores || []).map((x) => x.sha256).filter(Boolean) } }
                : { path: targetId, scores: [{ name: file.name, data: new Uint8Array(await file.arrayBuffer()), label: file.name, tuning: file.tabTuning?.tuning || meta?.primaryTuning || null, stringCount: meta?.stringCount || null, sourceUrl: file.sourceUrl || null, sourceWebsite: file.sourceWebsite || null }] };
            const out = await folderLibraryOn()?.addMusic(req);
            if (!out?.ok) throw new Error(out?.reason || 'not added');
            const added = out.added.length > 0 || Boolean(out.pack?.added);
            if (!options.quiet) {
                showToast(added ? `Added "${file.name}" to song` : `The song already has "${file.name}"`, added ? 'success' : 'info');
                window.dispatchEvent(new CustomEvent('libraryDataChanged'));
            }
            return true;
        } catch (err) {
            console.warn('Could not add the file to the song folder:', err);
            showToast('Error attaching tab file', 'error');
            return false;
        }
    }

    if (targetId) {
        try {
            const meta = await detectFileMetadata(file, file.name);
            const stored = await saveStoredFile(file, 'local', {
                sourceUrl: file.sourceUrl || null,
                sourceWebsite: file.sourceWebsite || null
            });
            const addedOption = await addTabOptionToSong(targetId, {
                name: file.name,
                providerId: 'local',
                relativePath: file.name,
                fileStoreId: stored.id,
                tuning: file.tabTuning?.tuning || meta.primaryTuning,
                tunings: file.tabTuning?.tuning ? [file.tabTuning.tuning] : meta.tunings,
                tuningSource: file.tabTuning?.source || meta.tuningSource || null,
                stringCount: meta.stringCount,
                fileType: file.name.split('.').pop().toLowerCase(),
                sourceUrl: file.sourceUrl || null,
                sourceWebsite: file.sourceWebsite || null
            });
            if (mpakBundle) {
                const song = await getSongById(targetId).catch(() => null);
                const mainKey = (song?.artist && song?.title) ? songKeyFor(song) : (song?.title || file.name.replace(/\.[^/.]+$/, ''));
                const aliasKeys = [];
                if (mpakBundle.header?.song?.artist && mpakBundle.header?.song?.title) {
                    const hk = `${mpakBundle.header.song.artist} - ${mpakBundle.header.song.title}`;
                    if (hk.toLowerCase() !== mainKey.toLowerCase() && !(song && ownSongKey(song.id))) aliasKeys.push(hk);
                }
                const { rememberSongKey } = await import('./soundPlayer.js');
                rememberSongKey(targetId, mainKey, { filename: file.name, tabName: addedOption?.name || file.name });
                for (const ak of aliasKeys) rememberSongKey(targetId, ak, { filename: file.name, tabName: addedOption?.name || file.name });
                await applyMpakExtras(mpakBundle.header, mpakBundle.part, {
                    songKey: mainKey,
                    aliasKeys,
                    song: song || undefined,
                    songId: targetId,
                    applyToActiveReader: false
                });
            }
            if (!options.quiet) {
                showToast(`Added "${file.name}" to song`, 'success');
                window.dispatchEvent(new CustomEvent('libraryDataChanged'));
            }
            return true;
        } catch (err) {
            console.warn('Could not persist file to store:', err);
            showToast('Error attaching tab file', 'error');
            return false;
        }
    }

    if (isAlbumTab && getFolderLibrary()?.enabled) {   // folder library: a file added to an album is a book (a PDF), in the album's Books folder
        try {
            const { addBookFile, bookAddText } = await import('./folderLibraryAdd.js');
            const out = await addBookFile(file, { artistName: options.artistName, albumTitle: options.albumTitle });
            if (!out?.ok) { showToast(bookAddText(out), out?.reason === 'not-a-pdf' ? 'warning' : 'error'); return; }
            showToast(out.created ? `Added "${file.name}" to album` : `The album already has "${file.name}"`, out.created ? 'success' : 'info');
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        } catch (err) {
            console.warn('Could not add the book:', err);
            showToast('Error attaching album tab file', 'error');
        }
        return;
    }
    if (isAlbumTab) {
        try {
            const meta = await detectFileMetadata(file, file.name);
            const stored = await saveStoredFile(file, 'local', {
                sourceUrl: file.sourceUrl || null,
                sourceWebsite: file.sourceWebsite || null
            });
            await addTabOptionToAlbum(options.artistName, options.albumTitle, {
                name: file.name,
                providerId: 'local',
                relativePath: file.name,
                fileStoreId: stored.id,
                tuning: meta.primaryTuning,
                tunings: meta.tunings,
                stringCount: meta.stringCount,
                fileType: file.name.split('.').pop().toLowerCase(),
                sourceUrl: file.sourceUrl || null,
                sourceWebsite: file.sourceWebsite || null
            });
            showToast(`Added "${file.name}" to album`, 'success');
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        } catch (err) {
            console.warn('Could not persist album tab to store:', err);
            showToast('Error attaching album tab file', 'error');
        }
        return; // Do not auto-open when adding a tab to an album
    }

    await loadFile(file);
}

// --- Built-in Provider: Local Device ---
export const LocalFileProvider = {
    id: 'local',
    name: 'Local Device',
    icon: 'bi-folder2-open',
    iconColorClass: 'text-primary',
    description: 'Save or browse files on your local computer or device',
    badge: 'Device',
    actionLabel: 'Browse Files',
    open(options = {}) {
        // Desktop app: the system file dialog through Tauri; the WebView's own <input type=file> picker does not open in the macOS build
        const tauri = window.__TAURI__;
        if (tauri?.dialog?.open && tauri?.fs?.readFile && !/Android/i.test(navigator.userAgent) && !isIOSDevice()) {
            return (async () => {
                const picked = await tauri.dialog.open({
                    multiple: false,
                    title: 'Choose a tab file',
                    filters: [{ name: 'Tab files', extensions: ['pdf', 'gp', 'gp3', 'gp4', 'gp5', 'gpx', 'txt', 'mpak'] }]
                });
                const path = Array.isArray(picked) ? picked[0] : picked;
                if (!path) return;
                try {
                    const bytes = await tauri.fs.readFile(path);
                    await handlePickedFile(new File([bytes], path.split(/[\\/]/).pop()), options);
                } catch (err) {
                    console.warn('Could not read the chosen file:', err);
                    showToast('Could not read that file', 'error');
                }
            })();
        }
        const input = document.createElement('input');
        input.type = 'file';
        // Android's and iOS's pickers turn accept into MIME types/UTIs; Guitar Pro extensions have none, so they grey those files out.
        // Leave the filter off there: the picked file is checked by its name and content afterwards.
        if (!/Android/i.test(navigator.userAgent) && !isIOSDevice()) input.accept = '.pdf,.gp,.gp3,.gp4,.gp5,.gpx,.txt,.mpak';
        input.style.position = 'fixed';
        input.style.top = '-9999px';
        input.style.left = '-9999px';
        input.style.opacity = '0';
        document.body.appendChild(input);

        input.addEventListener('change', async () => {
            const file = input.files?.[0];
            input.remove();
            if (file) await handlePickedFile(file, options);
        });

        // Synchronously trigger file picker in user event
        input.click();
    },
    async save(fileBlob, filename = 'MajesticTab-backup.mtbackup') {
        const url = URL.createObjectURL(fileBlob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.position = 'fixed';
        a.style.top = '-9999px';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        return { success: true, name: filename, providerId: 'local' };
    }
};

// @googleDrive:begin
// --- Built-in Provider: Google Drive ---
export const GoogleDriveFileProvider = {
    id: 'google-drive',
    name: 'Google Drive',
    icon: 'icon-gdrive',
    iconColorClass: 'text-danger',
    description: 'Save or load tab files and backups directly to your Google Drive account',
    badge: 'Cloud',
    actionLabel: 'Connect and Open',
    async open(options = {}) {
        if (!usesNativeDrivePicker()) await ensureFreshToken();
        if (usesNativeDrivePicker() || isTokenValid()) {
            openDrivePicker(options);
        } else {
            redirectToGoogleAuth('open_drive_browser', options);
        }
    },
    async save(fileBlob, filename = 'MajesticTab-backup.mtbackup', options = {}) {
        const { saveFileToDrive, isTokenValid: checkToken, ensureFreshToken: refreshToken, redirectToGoogleAuth: authDrive } = await import('./googleDrive.js');
        await refreshToken();
        if (!checkToken()) {
            authDrive();
            throw new Error('Please authorize Google Drive to save the file.');
        }
        const result = await saveFileToDrive(fileBlob, filename, options.folderId, options.onProgress);
        return { success: true, name: filename, id: result.id, providerId: 'google-drive' };
    }
};
// @googleDrive:end

// --- Built-in Provider: iCloud Drive (macOS and iOS app only) ---
// Uses the system's own pickers and file access, so nothing goes over the network from MajesticTab.
export const ICloudDriveFileProvider = {
    id: 'icloud-drive',
    name: 'iCloud Drive',
    icon: 'bi-cloud',
    iconColorClass: 'text-info',
    description: 'Open tab files from iCloud Drive, and save backups there',
    badge: 'Cloud',
    actionLabel: 'Open from iCloud',
    async save(fileBlob, filename = 'MajesticTab-backup.mtbackup') {
        const { saveToIcloudDrive } = await import('./icloudDrive.js');
        await saveToIcloudDrive(fileBlob, filename);
        return { success: true, name: filename, providerId: 'icloud-drive' };
    },
    async open(options = {}) {
        const dialog = window.__TAURI__?.dialog;
        if (isIOSDevice() || !dialog?.open) {
            // iOS: the system picker can't start in iCloud Drive, so browse the folder in the app instead
            const { openIcloudBrowser } = await import('./icloudUi.js');
            return openIcloudBrowser((file) => handlePickedFile(file, options));
        }
        const { getIcloudDriveRoot } = await import('./icloudDrive.js');
        // Ubiquity container (Documents) is the user-visible MajesticTab folder; in com~apple~CloudDocs/MajesticTab its parent is the top of iCloud Drive
        const root = await getIcloudDriveRoot().catch(() => null);
        const defaultPath = root ? (root.endsWith('/Documents') ? root : root.replace(/\/[^/]+$/, '')) : null;
        const picked = await dialog.open({
            multiple: false,
            title: 'Open from iCloud Drive',
            filters: [{ name: 'Tab files', extensions: ['gp', 'gp3', 'gp4', 'gp5', 'gpx', 'pdf', 'txt', 'mpak'] }],
            ...(defaultPath ? { defaultPath } : {})
        });
        const path = Array.isArray(picked) ? picked[0] : picked;
        if (!path) return;
        try {
            const bytes = await window.__TAURI__.fs.readFile(path);
            const name = path.split(/[\\/]/).pop();
            await handlePickedFile(new File([bytes], name), options);
        } catch (err) {
            console.warn('Could not read iCloud Drive file:', err);
            showToast('Could not read that file from iCloud Drive', 'error');
        }
    }
};

// --- Built-in Provider: S3-compatible bucket ---
// Talks to the bucket directly from the browser with the user's own access key (see s3Client.js).
export const S3FileProvider = {
    id: 's3',
    name: 'S3 Bucket',
    icon: 'bi-hdd-network',
    iconColorClass: 'text-warning',
    description: 'Open tab files from Amazon S3, Cloudflare R2, Backblaze B2, MinIO or any S3-compatible bucket',
    saveDescription: 'Save backups to Amazon S3, Cloudflare R2, Backblaze B2, MinIO or any S3 bucket',
    badge: 'Cloud',
    actionLabel: 'Open from Bucket',
    async open(options = {}) {
        const { openS3Browser } = await import('./s3Ui.js');
        openS3Browser((file) => handlePickedFile(file, options));
    },
    async save(fileBlob, filename = 'MajesticTab-backup.mtbackup', options = {}) {
        const { getS3Config, s3PutBlob, s3BasePrefix } = await import('./s3Client.js');
        const config = getS3Config();
        if (!config) throw new Error('Connect an S3 bucket first (Sync or Open File > S3 Bucket).');
        await s3PutBlob(config, `${s3BasePrefix(config)}${filename}`, fileBlob, { onProgress: options.onProgress });
        return { success: true, name: filename, providerId: 's3' };
    }
};

// --- Built-in Provider: WebDAV ---
// Talks to the server directly with the user's own login (see webdavClient.js).
export const WebDavFileProvider = {
    id: 'webdav',
    name: 'WebDAV',
    icon: 'bi-hdd-rack',
    iconColorClass: 'text-info',
    description: 'Open tab files from Nextcloud, ownCloud, Synology or any WebDAV server',
    saveDescription: 'Save backups to Nextcloud, ownCloud, Synology or any WebDAV server',
    badge: 'Cloud',
    actionLabel: 'Open from WebDAV',
    async open(options = {}) {
        const { openWebDavBrowser } = await import('./webdavUi.js');
        openWebDavBrowser((file) => handlePickedFile(file, options));
    },
    async save(fileBlob, filename = 'MajesticTab-backup.mtbackup') {
        const { getWebDavConfig, davPut, davEnsureDir } = await import('./webdavClient.js');
        const config = getWebDavConfig();
        if (!config) throw new Error('Connect a WebDAV server first (Sync or Open File > WebDAV).');
        await davEnsureDir(config, '');
        await davPut(config, filename, fileBlob);
        return { success: true, name: filename, providerId: 'webdav' };
    }
};

// --- Built-in Provider: Web Address ---
// A direct link to a tab file. An extension's URL importer can claim other sites (see urlImport/openFromUrl.js).
export const UrlFileProvider = {
    id: 'url',
    name: 'From URL',
    icon: 'bi-link-45deg',
    iconColorClass: 'text-info',
    description: 'Open a tab file from a web address',
    badge: 'Online',
    actionLabel: 'Open from URL',
    async open(options = {}) {
        const { openThemedInputModal } = await import('./libraryModal.js');
        openThemedInputModal({
            title: 'Open from URL',
            subtitle: 'A link to a Guitar Pro, PDF, text or Music Pack (.mpak) file',
            icon: 'bi-link-45deg',
            inputLabel: 'Web address',
            placeholder: 'Address of a tab file',
            confirmText: 'Open',
            onConfirm: (text) => openTabFromUrl(text, options)
        });
    }
};

/** True when the address path ends in a tab file extension, so it can be fetched as a file. */
function looksLikeTabFileUrl(url) {
    try { return /\.(gp[345x]?|pdf|txt|mpak)$/i.test(new URL(url).pathname); } catch { return false; }
}

export async function openTabFromUrl(text, options = {}) {
    try {
        const pageUrl = unwrapRedirectUrl((text || '').trim());
        showToast('Fetching...', 'info', 1500);
        // An address that is not itself a tab file may still serve one (a download endpoint) or start a job (a service
        // that describes itself), so ask it first. An address that is neither is a page: the native apps open it in the
        // system browser, unless the caller wants a file only (a search source that fetches).
        let probed = null;
        if (/^https?:\/\//i.test(pageUrl) && !looksLikeTabFileUrl(pageUrl)) {
            const { probeAddress } = await import('./urlImport/openFromUrl.js');
            probed = await probeAddress(pageUrl);
            if (probed?.choose) {
                // The service found several matches and starts nothing until one is picked: ask again with the choice.
                const { chooseMatch } = await import('./urlImport/chooseMatch.js');
                const value = await chooseMatch(probed.choose);
                if (value !== null) await openTabFromUrl(probed.choose.addressFor(value), options);
                return;
            }
            if (!probed && options.fetchOnly) {
                throw new Error(isNativeApp()
                    ? 'That service did not answer with a file.'
                    : 'Could not get a file from that service. In the browser it must be served over https and allow cross-origin requests.');
            }
            if (!probed && isNativeApp()) {
                await openWebSearch({ ...options, startUrl: pageUrl });
                return;
            }
        }
        let file;
        let sourceUrl = (text || '').trim();
        if (probed?.job) {
            const { downloadFromJob } = await import('./urlImport/jobImport.js');
            file = await downloadFromJob(probed.job);
            const { stripParams } = await import('./urlImport/asyncJob.js');
            sourceUrl = stripParams(sourceUrl, probed.job.strip);
        } else if (probed?.file) {
            file = probed.file;
        } else {
            const { openFromUrl } = await import('./urlImport/openFromUrl.js');
            ({ file } = await openFromUrl(text));
        }
        file.sourceUrl = sourceUrl;
        const { extractSourceWebsite } = await import('./webSearch.js');
        file.sourceWebsite = extractSourceWebsite(file.sourceUrl);
        if (!(await isSupportedTabFile(file))) {
            showToast(`"${file.name}" is not a supported tab file (.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak)`, 'warning');
            return;
        }
        await handlePickedFile(file, options);
    } catch (error) {
        if (error?.message !== 'Cancelled.') showToast(error?.message || 'Could not open that address.', 'error');
    }
}

// --- Built-in Provider: Web Search (Native Only) ---
export const WebSearchProvider = {
    id: 'web-search',
    name: 'Web Search',
    icon: 'bi-search',
    iconColorClass: 'text-info',
    description: 'Search the web and open the tab files you find',
    badge: 'Online',
    actionLabel: 'Search the Web',
    async open(options = {}) {
        return openWebSearch(options);
    }
};

// Register built-in providers
registerFileProvider(LocalFileProvider);
// @googleDrive:begin
registerFileProvider(GoogleDriveFileProvider);
// @googleDrive:end
registerFileProvider(S3FileProvider);
registerFileProvider(WebDavFileProvider);
registerFileProvider(UrlFileProvider);

if (isIcloudDriveSupported()) {
    registerFileProvider(ICloudDriveFileProvider);
}

// Native apps hand the search to the system browser; the web build opens a tab, or fetches the file when the default
// search provider is a service.
registerFileProvider(WebSearchProvider);



