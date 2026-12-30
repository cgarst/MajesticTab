// fileProviders.js
// Abstracted file providers for importing tab files and persisting them into the app file store.

import { loadFile } from './main.js';
import { isIOSDevice } from './utils/iosAudioUnlock.js';
import { hasAndroidSave, saveViaAndroid } from './utils/androidSave.js';
import { hasIosSave, saveViaFiles } from './utils/iosSave.js';
import { openWebSearch, isNative as isNativeApp } from './webSearch.js';
import { isAudioName, readPendingSearch, clearPendingSearch } from './searchHandback.js';
import { unwrapRedirectUrl } from './urlImport/openFromUrl.js';
import { detectFileMetadata } from './utils/tuningUtils.js';
import { isSupportedTabFile } from './utils/fileHandlingUtils.js';
import { isMpakFile, openMpak, unpackMpak } from './mpak.js';
import { showToast, showBusyToast, dismissToast } from './utils/toast.js';
import { showLoadingCard, hideLoadingCard } from './utils/loadingCard.js';
import { holdForSongLoad, fetchSongFiles } from './utils/songLoadHold.js';
import { coverUrlOf } from './folderLibraryMusicBrainz.js';
import { fileForPath, pathLibrary, getFolderLibrary } from './folderLibraryPath.js';
import { libraryHere } from './libraryHere.js';
import { audioProvenance } from './provenance.js';
import { openFileInput } from './utils/iosPick.js';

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

// A browser without its library flag (libraryHere.js) opens files from the device only: no web search or From URL
const LIBRARY_ONLY_PROVIDERS = new Set(['web-search', 'url']);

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
    if (isAudioName(file.name)) { await (await import('./incomingAudio.js')).receiveAudio(file); return; }
    if (isMpakFile(file)) return openMpakSafely(file);
    if (!(await isSupportedTabFile(file))) {
        showToast(`"${file.name}" is not a supported tab file (.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak)`, 'warning');
        return;
    }
    await loadFile(file);
}

function showTopBarLoadingTitle(title) {
    if (typeof document === 'undefined' || !title) return null;
    const brandText = document.getElementById('brand-text');
    const songBreadcrumb = document.getElementById('songBreadcrumb');
    const songTitleEl = document.getElementById('topBarSongTitle');
    const songTitleBtn = document.getElementById('topBarSongTitleBtn');
    const prev = {
        brandDisplay: brandText?.style.display ?? '',
        breadcrumbDisplay: songBreadcrumb?.style.display ?? '',
        titleText: songTitleEl?.textContent ?? '',
        titleAttr: songTitleEl?.title ?? '',
        btnTitle: songTitleBtn?.title ?? '',
    };
    if (brandText) brandText.style.display = 'none';
    if (songBreadcrumb) songBreadcrumb.style.display = 'inline-flex';
    if (songTitleEl) {
        songTitleEl.textContent = title;
        songTitleEl.title = title;
    }
    if (songTitleBtn) songTitleBtn.title = title;
    return () => {
        if (brandText) brandText.style.display = prev.brandDisplay;
        if (songBreadcrumb) songBreadcrumb.style.display = prev.breadcrumbDisplay;
        if (songTitleEl) {
            songTitleEl.textContent = prev.titleText;
            songTitleEl.title = prev.titleAttr;
        }
        if (songTitleBtn) songTitleBtn.title = prev.btnTitle;
    };
}

/**
 * Opens a folder-library song by path (path id; the caller checks with pathLibrary). Reads only. `beforeLoad` runs once the file is in hand.
 * @returns {Promise<boolean>} false when the score cannot be read here (a pack, a missing file)
 */
export async function openLibraryPath(path, tabRef = null, context = {}, { beforeLoad, beforeOpen, onFail } = {}) {
    const output = typeof document !== 'undefined' ? document.getElementById('output') : null;
    const view = getFolderLibrary()?.getSong?.(path);
    const isBook = view?.kind === 'book';
    const title = (isBook ? (view.bookInfo?.title || view.title) : view?.title) || '';
    const subtitle = view?.artist || '';
    const coverUrl = isBook ? '' : (coverUrlOf(view?.ids) || '');
    const loadingToken = output ? showLoadingCard(output, {
        title,
        subtitle,
        coverUrl,
        stage: 'Opening…',
    }) : null;
    beforeLoad?.();
    const restoreTopBar = showTopBarLoadingTitle(title);
    let file;
    try {
        fetchSongFiles(getFolderLibrary(), path, title);
        file = await holdForSongLoad(title, () => fileForPath(path, tabRef));
        if (!file) {
            if (loadingToken !== null) hideLoadingCard(loadingToken, output);
            restoreTopBar?.();
            onFail?.();
            return false;
        }
        await beforeOpen?.(file);
    } catch (err) {
        if (loadingToken !== null) hideLoadingCard(loadingToken, output);
        restoreTopBar?.();
        onFail?.();
        throw err;
    }
    file.setlistId = context.setlistId || null;
    file.setlistItemId = context.setlistItemId || null;
    await loadFile(file);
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
export async function attachTabToSong(file, song, { quiet = false, onDeclined } = {}) {
    return (await handlePickedFile(file, { songId: song.id, targetSong: song, quiet, onDeclined })) === true;
}

/**
 * Adds an audio file to a library song as its Original recording and selects it.
 * With `quiet` it shows no toast and does not announce the change: the caller (a run over many songs) does that once.
 * @returns {Promise<boolean>} true when the file was added
 */
export async function attachAudioToSong(file, song, { quiet = false, role = 'original' } = {}) {
    if (!file || !song?.id) return false;
    const busyId = quiet ? null : 'add-audio';
    if (!quiet) await showBusyToast(`Adding "${file.name}"...`, busyId);
    try {
        const [{ MAX_AUDIO_BYTES }, { readAudioDuration }, { asAudio }, { getFolderLibrary }] = await Promise.all([
            import('./audioSync/audioFileStore.js'),
            import('./audioSync/audioDuration.js'),
            import('./audioSync/serviceAudio.js'),
            import('./folderLibraryPath.js')
        ]);
        const audio = asAudio(file);
        if (!/^audio\//i.test(audio.type)) {
            if (!quiet) showToast(`"${file.name}" is not a supported audio file`, 'warning', 3500, busyId);
            return false;
        }
        if (audio.size > MAX_AUDIO_BYTES) {
            if (!quiet) showToast(`"${file.name}" is too large`, 'warning', 3500, busyId);
            return false;
        }
        const data = await audio.arrayBuffer();
        if (!(await readAudioDuration(data, audio.type))) {
            if (!quiet) showToast('This device cannot play that format', 'warning', 3500, busyId);
            return false;
        }
        const lib = getFolderLibrary();
        if (!lib?.enabled || !pathLibrary(song.id, lib)) {
            if (!quiet) dismissToast(busyId);
            return false;
        }
        const out = await lib.addAudio(song.id, { name: audio.name, data, role, provenance: audioProvenance(file) }, { reread: false });
        if (!out?.ok) throw new Error(out?.reason || 'not added');
        const chosen = await lib.setSelected(song.id, { role, recordingId: out.recordingId }, { reread: true });
        if (!chosen?.ok) throw new Error(chosen?.reason || 'not chosen');
        forgetSearchFor(song.id, 'audio');
        if (!quiet) {
            showToast(`Added "${audio.name}" to song`, 'success', 3500, busyId);
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        }
        return true;
    } catch (err) {
        console.warn('Could not add the audio file to the song folder:', err);
        if (!quiet) {
            dismissToast(busyId);
            showToast('Error attaching audio file', 'error');
        }
        return false;
    }
}

/** A file has landed on the song a web search was started for: that search is done, so the next file is not offered to it. */
function forgetSearchFor(songId, kind = 'tab') {
    const pending = readPendingSearch();
    if (pending?.songId === songId && (pending.kind || 'tab') === kind) clearPendingSearch();
}

/** False when the file names another song than the one it is going into and the person said no (wrongSongCheck.js). */
async function agreedToAdd(fileSong, targetId) {
    const song = getFolderLibrary()?.getSong?.(targetId);
    // A book holds many songs, and a custom song's name is the person's own
    if (!song || song.kind === 'book' || targetId.startsWith('Custom Music/')) return true;
    const { isOtherSong, confirmOtherSong } = await import('./wrongSongCheck.js');
    if (!isOtherSong(fileSong?.title, song.title)) return true;
    dismissToast('add-tab');
    return confirmOtherSong({ file: fileSong, song });
}

/** Attach or open a file the user picked, depending on what the caller asked for (song, album, callback or plain open). */
async function handlePickedFile(file, options = {}) {
    if (isMpakFile(file) && !options.onFileSelected && !options.songId && !options.targetSong?.id && !options.isAlbumTab) {
        if (!options.quiet) dismissToast('add-tab');
        return openMpakSafely(file);
    }
    // Reading, unpacking and saving into the library can take a while: say so before any of it
    const adding = !options.quiet && !options.onFileSelected && Boolean(options.songId || options.targetSong?.id || options.isAlbumTab);
    if (adding) await showBusyToast(`Adding "${file.name}"...`, 'add-tab');
    else if (!options.quiet && typeof options.onFileSelected === 'function' && !document.querySelector('#themeToastContainer [data-toast-id="add-tab"]')) {
        await showBusyToast(`Loading "${file.name}"...`, 'add-tab');
    }
    let mpakBundle = null;
    if (isMpakFile(file)) {
        try {
            mpakBundle = await unpackMpak(file);
            file = mpakBundle.tabFile;
        } catch (err) {
            dismissToast('add-tab');
            showToast(err?.message || 'Could not open that song file', 'error');
            return;
        }
    }
    if (typeof options.onFileSelected === 'function' || options.songId || options.targetSong?.id || options.isAlbumTab) {
        if (!(await isSupportedTabFile(file))) {
            dismissToast('add-tab');
            showToast(`"${file.name}" is not a supported tab file (.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak)`, 'warning');
            return;
        }
    }

    if (typeof options.onFileSelected === 'function') {
        try {
            const meta = await detectFileMetadata(file, file.name);
            await options.onFileSelected({
                file,
                providerId: 'local',
                name: file.name,
                meta,
                sourceUrl: file.sourceUrl || null,
                sourceWebsite: file.sourceWebsite || null,
                mpakBundle
            });
        } catch (err) {
            console.warn('Could not hand the picked file over:', err);
            showToast('Error attaching tab file', 'error');
        } finally {
            if (!options.quiet) dismissToast('add-tab');
        }
        return;
    }

    const targetId = options.songId || options.targetSong?.id;
    const isAlbumTab = Boolean(options.isAlbumTab && options.albumTitle);

    // A song gets the score, or the whole .mpak as it is, in its folder
    if (targetId) {
        const busyId = options.quiet ? null : 'add-tab';
        try {
            const { folderLibraryOn } = await import('./folderLibraryAdd.js');
            const meta = mpakBundle ? null : await detectFileMetadata(file, file.name).catch(() => null);
            // A run over many songs (`quiet`) matched the file to its song itself
            if (!options.quiet && !(await agreedToAdd(mpakBundle ? mpakBundle.header?.song : meta, targetId))) {
                options.onDeclined?.();
                return false;
            }
            const req = mpakBundle?.packFile
                ? { path: targetId, pack: { name: mpakBundle.packFile.name, data: new Uint8Array(await mpakBundle.packFile.arrayBuffer()), scoreHashes: (mpakBundle.header?.scores || []).map((x) => x.sha256).filter(Boolean) } }
                : { path: targetId, scores: [{ name: file.name, data: new Uint8Array(await file.arrayBuffer()), label: file.name, tuning: file.tabTuning?.tuning || meta?.primaryTuning || null, stringCount: meta?.stringCount || null, hasEmbeddedAudio: Boolean(meta?.hasEmbeddedAudio), sourceUrl: file.sourceUrl || null, sourceWebsite: file.sourceWebsite || null, ...(file.provenance ? { provenance: file.provenance } : {}) }] };
            const out = pathLibrary(targetId) ? await folderLibraryOn()?.addMusic(req) : null;
            if (!out?.ok) throw new Error(out?.reason || 'not added');
            const added = out.added.length > 0 || Boolean(out.pack?.added);
            if (added) forgetSearchFor(targetId);
            if (!options.quiet) {
                showToast(added ? `Added "${file.name}" to song` : `The song already has "${file.name}"`, added ? 'success' : 'info', 3500, busyId);
                window.dispatchEvent(new CustomEvent('libraryDataChanged'));
            }
            return true;
        } catch (err) {
            console.warn('Could not add the file to the song folder:', err);
            dismissToast(busyId);
            showToast('Error attaching tab file', 'error');
            return false;
        }
    }

    if (isAlbumTab) {   // a file added to an album is a book (a PDF), in the album's Books folder
        try {
            const { addBookFile, bookAddText } = await import('./folderLibraryAdd.js');
            const out = await addBookFile(file, { artistName: options.artistName, albumTitle: options.albumTitle });
            if (!out?.ok) { showToast(bookAddText(out), out?.reason === 'not-a-pdf' ? 'warning' : 'error', 3500, 'add-tab'); return; }
            showToast(out.created ? `Added "${file.name}" to album` : `The album already has "${file.name}"`, out.created ? 'success' : 'info', 3500, 'add-tab');
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        } catch (err) {
            console.warn('Could not add the book:', err);
            dismissToast('add-tab');
            showToast('Error attaching album tab file', 'error');
        }
        return; // Do not auto-open when adding a tab to an album
    }

    if (!options.quiet) dismissToast('add-tab');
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
                const name = path.split(/[\\/]/).pop() || 'file';
                // A cloud-backed file (iCloud, OneDrive, etc.) may need to sync before readFile resolves
                if (!options.quiet) await showBusyToast(`Loading "${name}"...`, 'add-tab');
                try {
                    const bytes = await tauri.fs.readFile(path);
                    await handlePickedFile(new File([bytes], name), options);
                } catch (err) {
                    console.warn('Could not read the chosen file:', err);
                    if (!options.quiet) showToast('Could not read that file', 'error', 3500, 'add-tab');
                    else showToast('Could not read that file', 'error');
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
        openFileInput(input);
    },
    async save(fileBlob, filename = 'MajesticTab-backup.mtbackup') {
        const cancelledError = () => Object.assign(new Error('Save cancelled.'), { cancelled: true });

        // 1. The Android, iPhone and iPad apps: the system's save screen, which says whether the file was written
        if (hasAndroidSave() || (isIOSDevice() && hasIosSave())) {
            const file = new File([fileBlob], filename, { type: fileBlob.type || 'application/octet-stream' });
            const outcome = await (hasAndroidSave() ? saveViaAndroid(file) : saveViaFiles(file));
            if (outcome === 'cancelled') throw cancelledError();
            return { success: true, name: filename, providerId: 'local' };
        }

        // 2. Desktop Tauri: native Save dialog so the user chooses the destination
        const tauri = window.__TAURI__;
        if (tauri?.dialog?.save && tauri?.fs?.writeFile && !/Android/i.test(navigator.userAgent)) {
            const path = await tauri.dialog.save({
                defaultPath: filename,
                filters: [{ name: 'MajesticTab backup', extensions: ['mtbackup'] }]
            });
            if (!path) throw cancelledError();
            await tauri.fs.writeFile(path, new Uint8Array(await fileBlob.arrayBuffer()));
            return { success: true, name: path.split(/[\\/]/).pop() || filename, path, providerId: 'local' };
        }

        // 3. Modern desktop browsers: File System Access save picker (falls back if user gesture expired)
        if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
            try {
                const handle = await window.showSaveFilePicker({
                    suggestedName: filename,
                    types: [{ description: 'MajesticTab backup', accept: { 'application/octet-stream': ['.mtbackup'] } }]
                });
                const writable = await handle.createWritable();
                await fileBlob.stream().pipeTo(writable);
                return { success: true, name: handle.name || filename, providerId: 'local' };
            } catch (err) {
                if (err?.name === 'AbortError') throw cancelledError();
                if (err?.name !== 'SecurityError') throw err;
            }
        }

        // 4. Fallback: browser download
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

// --- Built-in Provider: Web Address ---
// A direct link to a tab file. An extension's URL importer can claim other sites (see urlImport/openFromUrl.js).
export const UrlFileProvider = {
    id: 'url',
    name: 'From URL',
    icon: 'bi-link-45deg',
    iconColorClass: '',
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

/** Adds a fetched tab, noting where it came from. */
async function addFetchedTab(file, sourceUrl, options) {
    file.sourceUrl = sourceUrl;
    const { extractSourceWebsite } = await import('./webSearch.js');
    file.sourceWebsite = extractSourceWebsite(sourceUrl);
    if (!(await isSupportedTabFile(file))) {
        dismissToast('fetch-tab');
        showToast(`"${file.name}" is not a supported tab file (.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak)`, 'warning');
        return;
    }
    dismissToast('fetch-tab');
    await handlePickedFile(file, options);
}

export async function openTabFromUrl(text, options = {}) {
    try {
        const pageUrl = unwrapRedirectUrl((text || '').trim());
        await showBusyToast('Fetching...', 'fetch-tab');
        // An address that is not itself a tab file may still serve one (a download link). One that serves a page
        // opens in the system browser in the native apps.
        let probed = null;
        if (/^https?:\/\//i.test(pageUrl) && !looksLikeTabFileUrl(pageUrl)) {
            const { probeAddress } = await import('./urlImport/openFromUrl.js');
            probed = await probeAddress(pageUrl);
            if (!probed && isNativeApp()) {
                dismissToast('fetch-tab');
                await openWebSearch({ ...options, startUrl: pageUrl });
                return;
            }
        }
        let file = probed?.file;
        if (!file) {
            const { openFromUrl } = await import('./urlImport/openFromUrl.js');
            ({ file } = await openFromUrl(text));
        }
        await addFetchedTab(file, (text || '').trim(), options);
    } catch (error) {
        dismissToast('fetch-tab');
        if (error?.message !== 'Cancelled.') showToast(error?.message || 'Could not open that address.', 'error');
    }
}

/** A search with an API provider: the person picks among the matches, the server makes the file, and it is added. */
export async function openTabFromProvider(source, input, options = {}) {
    const { askProvider } = await import('./urlImport/providerApi.js');
    const controller = new AbortController();
    let progress = null;
    try {
        const { showJobProgress } = await import('./urlImport/jobProgress.js');
        progress = showJobProgress({ title: source.name || 'Fetching a tab', onCancel: () => controller.abort() });
        const found = await askProvider(source, input, { signal: controller.signal, onProgress: progress.update });
        progress.close();
        progress = null;
        if (found?.choose) {
            const { chooseMatch } = await import('./urlImport/chooseMatch.js');
            const value = await chooseMatch(found.choose);
            if (value !== null) await openTabFromProvider(source, found.choose.addressFor(value), options);
            return;
        }
        if (!found) { showToast('No tab found.', 'warning'); return; }
        await addFetchedTab(found.file, found.sourceUrl, options);
    } catch (error) {
        if (error?.message !== 'Cancelled.') showToast(error?.message || 'Could not get that tab.', 'error');
    } finally {
        progress?.close();
    }
}

// --- Built-in Provider: Web Search (Native Only) ---
export const WebSearchProvider = {
    id: 'web-search',
    name: 'Web Search',
    icon: 'bi-search',
    iconColorClass: '',
    description: 'Search the web and open the tab files you find',
    badge: 'Online',
    actionLabel: 'Search the Web',
    async open(options = {}) {
        return openWebSearch(options);
    }
};

// Register built-in providers
// --- Built-in Provider: Scan pages ---
// Photographs or pictures of a printed tab, made into a PDF (pageScan/), which then goes the way a chosen file does
export const ScanFileProvider = {
    id: 'scan',
    name: 'Scan pages',
    icon: 'bi-camera',
    iconColorClass: '',
    description: 'Photograph a printed tab, or use pictures of one',
    async open(options = {}) {
        const [{ openPageScan }, { makeProvenance }] = await Promise.all([import('./pageScan/pageScanDialog.js'), import('./provenance.js')]);
        openPageScan({
            title: options.title || options.targetSong?.title || '',
            onSave: (file) => {
                file.provenance = makeProvenance({ method: 'supplied' });
                return handlePickedFile(file, options);
            }
        });
    }
};

registerFileProvider(LocalFileProvider);
registerFileProvider(ScanFileProvider);
registerFileProvider(UrlFileProvider);

// Native apps hand the search to the system browser; the web build opens a tab, or fetches the file when the default
// search provider is a service.
registerFileProvider(WebSearchProvider);



