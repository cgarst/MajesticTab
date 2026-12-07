// backupRestore.js
// Settings → Data management: back up to one .mtbackup file, restore one, reload metadata, clear the cache and
// delete everything. The file itself is built and read by mtbackup.js. Also the list of settings a backup carries.

import { collectAudioSync, mergeAudioSync, clearAudioSync } from './audioSync/syncStore.js';
import { clearAllAudioFiles } from './audioSync/audioFileStore.js';
import { isAudioChoiceKey } from './audioSync/libraryAudio.js';
import { isRecordingMetaKey } from './audioSync/recordingMeta.js';
import { clearAllStoredFiles } from './fileStore.js';
import { clearAllLibraryData, reloadAllLibraryMetadata, songsMissingTrackNumber } from './libraryStore.js';
import { getSaveProviders, saveToProvider } from './fileProviders.js';
import { showToast } from './utils/toast.js';
import { startBackgroundTask } from './utils/androidBackgroundTask.js';
import { clearDeviceLocalEntry } from './folderLibraryPlayer.js';
import { folderLibrarySongs } from './folderLibrarySongs.js';
import { backupTreeNote, restoreInspectNote, restoreTreeParts } from './folderLibraryText.js';
import { holdSync } from './autoSync.js';
import { refreshAppearance } from './themeEngine.js';
import { setGpDisplayScale } from './gpProcessor/gpProcessor.js';
import { fileDropSupported } from './utils/fileHandlingUtils.js';
import {
    STORAGE_KEY_SOUNDFONT_SELECTION, STORAGE_KEY_SOUNDFONT_ORDER, STORAGE_KEY_SOUNDFONT_STRICT, STORAGE_KEY_SOUNDFONT_FORCED, clearAllSoundFonts
} from './soundFontStore.js';
import { deleteClasstab } from './classtab/backup.js';

let modalElement = null;
let currentBackupFile = null;
let activeGoogleAuthHandler = null;
let activeDriveAccountHandler = null;

let activeReloadState = {
    running: false,
    abortController: null,
    progress: {
        current: 0,
        total: 0,
        percent: 0,
        phase: '',
        name: '',
        stats: { addedDurations: 0, addedCovers: 0, updatedTunings: 0 }
    },
    listeners: new Set(),
    completionListeners: new Set()
};

const EXCLUDED_SETTINGS_KEYS = [
    'majestictab_theme',
    'majestictab_sheet_mode',
    'gpSheetScale',
    'gpNoteDensity',
    'theme',
    'majestictab_theme_sheet',
    'pageAdvancePages',
    'advanceOnePage',
    'landscapePageLayout',
    'gpDefaultView',
    'pdfDefaultView',
    'txtDefaultView',
    'condensePdfMode',
    'gpNotationMode',
    'majestictab_gp_notation_mode'
];

const BACKUP_SETTINGS_KEYS = [
    'debugMode',
    'majestictab_update_channel',
    'youtubeApiKey',
    'tab_downloader_sources', // legacy name, kept so older backups still restore
    'majestictab_tab_sources',
    'majestictab_tab_sources_deleted',
    'majestictab_classtab_pins', // pinned Classical tab composers and pieces, by name
    'majestictab_pinned_artists', // artists pinned in the library, by name (a pinned song is on its song record)
    'majestictab_custom_tuning_names',
    'gpDefaultStringsGuitar',
    'gpDefaultStringsBass',
    'instrumentMode',
    'majestictab_instrument_mode',
    STORAGE_KEY_SOUNDFONT_SELECTION,
    STORAGE_KEY_SOUNDFONT_ORDER,
    STORAGE_KEY_SOUNDFONT_STRICT,
    STORAGE_KEY_SOUNDFONT_FORCED
];

/**
 * Format bytes to readable string (e.g. 1.2 MB)
 */
export function formatBytes(bytes, decimals = 1) {
    if (!+bytes) return '0 B';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

/**
 * Escape HTML for safe rendering
 */
export function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * Collect all application settings from localStorage
 */
export function collectAllSettings() {
    const settings = {};
    for (const key of BACKUP_SETTINGS_KEYS) {
        const val = localStorage.getItem(key);
        if (val !== null) {
            if (val.startsWith('{') || val.startsWith('[')) {
                try {
                    settings[key] = JSON.parse(val);
                } catch {
                    settings[key] = val;
                }
            } else {
                settings[key] = val;
            }
        }
    }

    // Collect any YouTube cached video IDs or custom user preferences
    const ytCache = {};
    const gpTabStrings = {};
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('yt_track_') || k.startsWith('yt_videos_') || isRecordingMetaKey(k) || isAudioChoiceKey(k))) {
            ytCache[k] = localStorage.getItem(k);
        } else if (k && k.startsWith('gp_tab_strings_')) {
            gpTabStrings[k] = localStorage.getItem(k);
        }
    }
    if (Object.keys(ytCache).length > 0) {
        settings.ytCache = ytCache;
    }
    if (Object.keys(gpTabStrings).length > 0) {
        settings.gpTabStrings = gpTabStrings;
    }
    const audioSync = collectAudioSync();
    if (Object.keys(audioSync).length > 0) {
        settings.audioSync = audioSync;
    }

    return settings;
}

export function applyRestoredSettings(settings, { wipe = false } = {}) {
    let settingsApplied = 0;
    if (settings && typeof settings === 'object') {
        for (const [key, val] of Object.entries(settings)) {
            if (EXCLUDED_SETTINGS_KEYS.includes(key)) {
                continue;
            }

            if (key === 'ytCache' && typeof val === 'object') {
                for (const [ytKey, ytVal] of Object.entries(val)) {
                    if (wipe || localStorage.getItem(ytKey) === null) {
                        localStorage.setItem(ytKey, String(ytVal));
                    }
                }
                continue;
            }

            if (key === 'audioSync' && val && typeof val === 'object') {
                mergeAudioSync(val, { wipe });
                continue;
            }

            if (key === 'gpTabStrings' && typeof val === 'object') {
                for (const [tabKey, tabVal] of Object.entries(val)) {
                    if (wipe || localStorage.getItem(tabKey) === null) {
                        localStorage.setItem(tabKey, String(tabVal));
                    }
                }
                continue;
            }

            if (BACKUP_SETTINGS_KEYS.includes(key)) {
                const serialized = typeof val === 'object' ? JSON.stringify(val) : String(val);
                localStorage.setItem(key, serialized);
                settingsApplied++;
            }
        }
    }
    return settingsApplied;
}

/**
 * Completely delete all local application data, tabs, library, custom extensions, and settings.
 */
export function deleteAllAppData() {
    return holdSync(deleteAllAppDataHeld);
}

async function deleteAllAppDataHeld() {
    // 1. Wipe IndexedDB stored files and library
    await clearAllStoredFiles();
    await clearAllSoundFonts();
    await deleteClasstab();
    await clearAllAudioFiles();
    await clearAllLibraryData();
    try { await globalThis.majesticFolderLibrary?.eraseAll?.(); } catch (err) { throw new Error(`The folder library could not be erased. ${err.message || err}`); }   // the folder library's own store and cache database; where this device keeps no library: nothing

    // 2. Wipe settings and extensions from localStorage (keeping theme and viewing preferences intact)
    for (const key of BACKUP_SETTINGS_KEYS) {
        localStorage.removeItem(key);
    }
    localStorage.removeItem('customExtensions');

    // 3. Wipe caches
    const keysToRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && ((k.startsWith('yt_track_') || k.startsWith('yt_videos_') || isRecordingMetaKey(k)) || k.startsWith('tab_downloader_') || isAudioChoiceKey(k))) {
            keysToRemove.push(k);
        }
    }
    for (const k of keysToRemove) localStorage.removeItem(k);
    clearDeviceLocalEntry();   // the folder library's per-song entry on this device (stem mutes and levels, recording meta, video history of a path song)
    clearAudioSync();

    // 4. Reset UI preferences to defaults
    applyRestoredPreferences();
}

/**
 * Clear cached data including persistent album artwork, MusicBrainz queries,
 * YouTube caches, and older web search caches.
 * @returns {Promise<number>} Number of cache items removed
 */
export async function clearAppCache() {
    const { clearArtCache, clearMusicBrainzAnswers } = await import('./musicbrainz.js');
    let totalCleared = await clearArtCache();
    await clearMusicBrainzAnswers();
    await (await import('./bulkFill/fillStore.js')).clearFillState();

    // Clear YouTube caches from localStorage
    try {
        const ytKeys = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && (k.startsWith('yt_track_') || k.startsWith('yt_videos_'))) ytKeys.push(k);
        }
        totalCleared += ytKeys.length;
        ytKeys.forEach(k => localStorage.removeItem(k));
    } catch (_) {}

    // Clear older web search caches from localStorage
    try {
        const tdKeys = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith('tab_downloader_')) tdKeys.push(k);
        }
        totalCleared += tdKeys.length;
        tdKeys.forEach(k => localStorage.removeItem(k));
    } catch (_) {}

    return totalCleared;
}

/**
 * Apply restored preferences to active DOM and modules
 */
export function applyRestoredPreferences() {
    // Theme
    // The restored values are already saved; this applies whichever the current entitlement allows.
    refreshAppearance();

    // GP Scale
    const scaleStr = localStorage.getItem('gpSheetScale');
    if (scaleStr) {
        const scaleVal = parseInt(scaleStr, 10) || 100;
        setGpDisplayScale(scaleVal);
        const scaleInput = document.getElementById('gpSheetScale');
        const scaleValue = document.getElementById('gpSheetScaleValue');
        if (scaleInput) scaleInput.value = String(scaleVal);
        if (scaleValue) scaleValue.textContent = `${scaleVal}%`;
    }

    // View modes
    const gpDefault = localStorage.getItem('gpDefaultView');
    if (gpDefault) {
        const radio = document.querySelector(`input[name="gpDefaultViewRadio"][value="${gpDefault}"]`);
        if (radio) radio.checked = true;
    }

    const pdfDefault = localStorage.getItem('pdfDefaultView');
    if (pdfDefault) {
        const radio = document.querySelector(`input[name="pdfDefaultViewRadio"][value="${pdfDefault}"]`);
        if (radio) radio.checked = true;
    }

    const txtDefault = localStorage.getItem('txtDefaultView');
    if (txtDefault) {
        const radio = document.querySelector(`input[name="txtDefaultViewRadio"][value="${txtDefault}"]`);
        if (radio) radio.checked = true;
    }

    const pageAdvance = localStorage.getItem('pageAdvancePages');
    if (pageAdvance) {
        const radio = document.querySelector(`input[name="pageAdvanceRadio"][value="${pageAdvance}"]`);
        if (radio) radio.checked = true;
    }

    const landscapeLayout = localStorage.getItem('landscapePageLayout');
    if (landscapeLayout) {
        const radio = document.querySelector(`input[name="landscapePageLayoutRadio"][value="${landscapeLayout}"]`);
        if (radio) radio.checked = true;
    }

    const debugMode = document.getElementById('debugMode');
    if (debugMode) {
        import('./utils/debugBuild.js').then((m) => m.applyDebugOverlaySetting());
    }

    const condensePdfMode = document.getElementById('condensePdfMode');
    if (condensePdfMode) {
        condensePdfMode.checked = localStorage.getItem('condensePdfMode') === 'true';
    }

    // Update channel
    const updateChannel = localStorage.getItem('majestictab_update_channel');
    if (updateChannel) {
        const radio = document.querySelector(`input[name="updateChannelRadio"][value="${updateChannel}"]`);
        if (radio) radio.checked = true;
    }

    // Instrument mode
    const instMode = localStorage.getItem('instrumentMode') || localStorage.getItem('majestictab_instrument_mode') || 'guitar';
    const instRadio = document.querySelector(`input[name="instrumentModeRadio"][value="${instMode}"]`);
    if (instRadio) instRadio.checked = true;

    // String count defaults
    const guitarDefault = localStorage.getItem('gpDefaultStringsGuitar');
    if (guitarDefault) {
        const radio = document.querySelector(`input[name="gpDefaultStringsGuitarRadio"][value="${guitarDefault}"]`);
        if (radio) radio.checked = true;
    }
    const bassDefault = localStorage.getItem('gpDefaultStringsBass');
    if (bassDefault) {
        const radio = document.querySelector(`input[name="gpDefaultStringsBassRadio"][value="${bassDefault}"]`);
        if (radio) radio.checked = true;
    }
}

/**
 * Creates or gets the Backup Modal DOM element
 */
function getOrCreateModal() {
    if (modalElement && document.body.contains(modalElement)) {
        return modalElement;
    }

    let modal = document.getElementById('backupModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'backupModal';
        modal.className = 'theme-modal-backdrop';
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.setAttribute('aria-label', 'Data management');
        document.body.appendChild(modal);
    }
    modalElement = modal;
    return modal;
}


/** The slot under a data task's row on the Settings page. Opens the library first when its navigation is not on screen.
 *  'sync' has no slot: it only brings up the Cloud sync section. */
export async function getSettingsDataHost(tab) {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    if (!document.getElementById('libraryNavSettingsBtn')) {
        const { openLibraryModal } = await import('./libraryModal.js');
        await openLibraryModal();
        for (let i = 0; i < 30 && !document.getElementById('libraryNavSettingsBtn'); i++) await wait(100);
    }
    const navBtn = document.getElementById('libraryNavSettingsBtn');
    if (!navBtn) return null;
    if (!document.querySelector('#libraryModalContent .setshell.settings-page')) {
        navBtn.click();
        await wait(450);
    }
    // Sync is in Cloud sync; every data task is in Data management
    const sectionId = tab === 'sync' ? 'cloud' : 'library';
    for (let i = 0; i < 30 && !document.querySelector(`.setnav [data-section="${sectionId}"]`); i++) await wait(100);
    const section = document.querySelector(`.setnav [data-section="${sectionId}"]`);
    if (section && section.getAttribute('aria-current') !== 'true') section.click();
    return document.querySelector(`.data-task-slot[data-task="${tab}"]`);
}

export function setTaskOpenState(openTab) {
    // One task is open at a time
    document.querySelectorAll('.data-task-slot').forEach((slot) => {
        const open = slot.dataset.task === openTab;
        slot.hidden = !open;
        slot.previousElementSibling?.querySelector('button[aria-expanded]')?.setAttribute('aria-expanded', String(open));
        const btn = slot.previousElementSibling?.querySelector('button[aria-expanded]');
        if (btn) btn.textContent = open ? 'Close' : (btn.dataset.label || 'Open');
    });
}

async function mountBackupInSettings(host, tab, options) {
    const modal = getOrCreateModal();
    modal.classList.add('is-embedded', 'tool-embedded');
    modal.style.display = 'block';
    setTaskOpenState(tab);
    // Open at once; the screen's counts take a moment to read, so say so instead of showing an empty row
    modal.innerHTML = `<div class="task-status">${waitingHtml('Loading…')}</div>`;
    host.appendChild(modal);
    await renderModal(modal, tab, options);
}

/** Collapses the open data task in Settings and puts the modal element back out of the way. */
function leaveEmbeddedBackup() {
    const modal = modalElement;
    if (!modal?.classList.contains('is-embedded')) return false;
    modal.classList.remove('is-embedded', 'tool-embedded');
    modal.style.display = 'none';
    document.body.appendChild(modal);
    setTaskOpenState(null);
    return true;
}

/**
 * Open the Data Management modal
 * @param {'backup'|'restore'|'reload'|'cache'|'delete'} initialTab
 */
export async function openBackupModal(initialTab = 'backup', options = {}) {
    // Data management lives in Settings, on the Data management page. There is no popup.
    const host = await getSettingsDataHost(initialTab);
    if (host) return mountBackupInSettings(host, initialTab, options);
    console.warn('[Data] Settings is not available; cannot open', initialTab);
}

/**
 * Close the Data Management modal
 */
export function closeBackupModal() {
    leaveEmbeddedBackup();
    currentBackupFile = null;
    if (activeGoogleAuthHandler) {
        window.removeEventListener('googleAuthSuccess', activeGoogleAuthHandler);
        activeGoogleAuthHandler = null;
    }
    if (activeDriveAccountHandler) {
        window.removeEventListener('googleAuthChanged', activeDriveAccountHandler);
        activeDriveAccountHandler = null;
    }
    activeReloadState.listeners.clear();
    activeReloadState.completionListeners.clear();
}

/** The flat progress component with no known amount, for places that fill in later by innerHTML. */
function waitingHtml(label) {
    const text = escapeHtml(label);
    return `<div class="task-progress"><div class="task-progress-text"><span class="task-progress-label">${text}</span></div>`
        + `<div class="task-progress-track is-indeterminate" role="progressbar" aria-label="${text}"><div class="task-progress-fill"></div></div></div>`;
}

/**
 * Flat progress inside a status element (styled by .task-progress in design.css). `value` is 0 to 100, or null
 * while the amount is unknown, which shows a moving segment instead of a fill. The element is the one place a
 * task reports on itself, so a result replaces the progress where it was.
 */
const taskBgHandles = new WeakMap();

function endTaskBg(el, outcome = 'done', message = '') {
    const handle = taskBgHandles.get(el);
    if (!handle) return;
    taskBgHandles.delete(el);
    handle.end(outcome, message);
}

function showTaskProgress(el, { label, detail = '', value = null, onCancel = null }) {
    if (!el) return;
    if (!el.querySelector(':scope > .task-progress')) {
        el.innerHTML = '<div class="task-progress"><div class="task-progress-text"><span class="task-progress-label"></span><span class="task-progress-detail"></span></div>'
            + '<div class="task-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100"><div class="task-progress-fill"></div></div></div>';
    }
    // a step that can stop (the folder library's files downloading for a backup): one Cancel under the bar
    if (onCancel && !el.querySelector(':scope > .task-progress-cancel')) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'btn btn-sm btn-theme-outline px-3 mt-2 task-progress-cancel'; b.textContent = 'Cancel';
        b.addEventListener('click', () => { b.disabled = true; b.textContent = 'Stopping…'; onCancel(); });
        el.appendChild(b);
    }
    el.style.display = 'block';
    el.className = 'task-status';
    el.setAttribute('role', 'status');
    const box = el.querySelector('.task-progress');
    const track = box.querySelector('.task-progress-track');
    box.querySelector('.task-progress-label').textContent = label;
    box.querySelector('.task-progress-detail').textContent = detail;
    const known = typeof value === 'number';
    const pct = known ? Math.max(0, Math.min(100, value)) : 0;
    track.classList.toggle('is-indeterminate', !known);
    track.setAttribute('aria-label', label);
    if (known) track.setAttribute('aria-valuenow', String(Math.round(pct)));
    else track.removeAttribute('aria-valuenow');
    box.querySelector('.task-progress-fill').style.transform = known ? `scaleX(${pct / 100})` : '';

    let handle = taskBgHandles.get(el);
    if (!handle) {
        handle = startBackgroundTask({
            kind: 'backup',
            title: label,
            detail,
            indeterminate: !known,
            onCancel,
        });
        taskBgHandles.set(el, handle);
    } else {
        handle.update({ title: label, detail, percent: pct, indeterminate: !known });
    }
}

/** A finished task's outcome, in the same place the progress was. kind: 'done' | 'warn' | 'error'. */
function showTaskResult(el, kind, content, { html = false } = {}) {
    if (!el) return;
    endTaskBg(el, kind === 'error' ? 'error' : 'done', kind === 'error' ? (typeof content === 'string' ? content : 'Task failed') : '');
    el.style.display = 'block';
    el.className = `task-status task-status-${kind}`;
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    if (html) el.innerHTML = content;
    else el.textContent = content;
}

/** Hides a status element and clears what it showed. */
function clearTaskStatus(el) {
    if (!el) return;
    endTaskBg(el, 'done', '');
    el.style.display = 'none';
    el.className = 'task-status';
    el.textContent = '';
}

/**
 * Renders the Data Management Modal content
 */
async function renderModal(modal, activeTab = 'backup', options = {}) {
    const providers = getSaveProviders();
    const today = new Date().toISOString().split('T')[0];
    const defaultFilename = `MajesticTab-backup-${today}.mtbackup`;

    // Live counts for the backup, reload and delete summaries
    const folderStats = await (await import('./utils/storageUsage.js')).folderLibraryStats();   // null where this device keeps no library
    const counts = folderStats?.counts || { songs: 0, tabs: 0, files: 0, bytes: 0 };
    const songs = (await folderLibrarySongs()) || [];
    const songsMissingDuration = songs.filter(s => !s.length || s.length <= 0).length;
    const songsMissingCover = songs.filter(s => !s.coverUrl || s.coverUrl.includes('data:image/svg+xml')).length;
    const songsMissingTracks = songsMissingTrackNumber(songs).length;
    const uniqueAlbumsCount = new Set(songs.map(s => `${(s.artist || '').toLowerCase().trim()}:::${(s.album || '').toLowerCase().trim()}`)).size;

    // A backup is a file the user keeps; it defaults to this device and is independent of the location chosen for Sync
    const wanted = options.provider || 'local';
    const preferredProviderId = providers.some(p => p.id === wanted) ? wanted : providers[0]?.id;

    modal.innerHTML = `
    <div class="theme-modal-card backup-modal-card">
      <!-- Linked Google account (shown only while connected) -->
      <!-- @googleDrive:begin -->
      <div id="driveAccountRow" class="px-3 pt-2 d-none align-items-center justify-content-between gap-2">
        <span class="small text-white-50 text-truncate"><i class="icon-gdrive me-1"></i> Google Drive is connected on this device</span>
        <button type="button" class="btn btn-sm btn-theme-outline px-2 py-1 flex-shrink-0" id="driveDisconnectBtn" style="font-size:0.72rem;">
          <i class="bi-box-arrow-right me-1"></i> Disconnect
        </button>
      </div>
      <!-- @googleDrive:end -->

      <!-- Modal Body -->
      <div class="theme-modal-body p-3">
        <!-- TAB 1: CREATE BACKUP -->
        <div id="backupTabContent" style="display: ${activeTab === 'backup' ? 'block' : 'none'};">
          <!-- Bundle Contents Overview -->
          <div class="backup-summary-box p-3 rounded-3 mb-3">
            <div class="small fw-semibold text-white mb-2">In this backup</div>
            <div class="text-white-50 small">
              <span class="text-white fw-medium">${counts.songs}</span> songs · <span class="text-white fw-medium">${counts.tabs}</span> tabs · <span class="text-white fw-medium">${counts.files}</span> files (${formatBytes(counts.bytes)}) · setlists and app settings
            </div>
            <div class="text-white-50 small mt-1" style="font-size: 0.75rem;">One .mtbackup file with your library folders, SoundFonts and settings.</div>
            <div class="text-white-50 small mt-2" id="backupLastLine" style="font-size: 0.75rem;"></div>
          </div>

          <!-- Filename -->
          <div class="mb-3" id="backupFilenameGroup">
            <label class="form-label small fw-semibold text-white-50 mb-1" for="backupFilenameInput">Filename</label>
            <input type="text" class="form-control form-control-sm" id="backupFilenameInput" value="${escapeHtml(defaultFilename)}">
          </div>

          <!-- Where the file goes: one button per save destination, matching Restore -->
          <div class="mb-3">
            <div class="small fw-semibold text-white-50 mb-2">Save backup</div>
            <div class="d-flex align-items-center gap-2 flex-wrap" id="backupProviderButtons">
              ${providers.map((p) => {
                  const label = p.id === 'local' ? 'To file…'
                      : p.id === 's3' ? 'To S3 bucket'
                      : p.id === 'webdav' ? 'To WebDAV'
                      : p.id === 'google-drive' ? 'To Google Drive'
                      : p.id === 'icloud-drive' ? 'To iCloud Drive'
                      : `To ${p.name}`;
                  return `<button type="button" class="btn btn-sm btn-theme-outline px-3" data-backup-provider="${escapeHtml(p.id)}" data-provider-name="${escapeHtml(p.name)}">${escapeHtml(label)}</button>`;
              }).join('')}
            </div>
          </div>

          <!-- Status / Action -->
          <div id="backupStatusAlert" class="small mb-2" style="display:none;" role="status"></div>

          <div class="d-flex justify-content-end gap-2 pt-1">
            <button type="button" class="btn btn-sm btn-theme-outline px-3" id="backupCancelBtn">Cancel</button>
          </div>
        </div>
        <!-- TAB 2: RESTORE BACKUP -->
        <div id="restoreTabContent" style="display: ${activeTab === 'restore' ? 'block' : 'none'};">
          <!-- Step 1: File Picker / Dropzone -->
          <div class="backup-dropzone p-4 rounded-3 text-center mb-3" id="restoreDropzone">
            <input type="file" id="restoreFileInput" accept=".mtbackup" class="d-none">
            <div class="fw-semibold text-white small mb-1">Restore from a backup file</div>
            <div class="text-white-50 mb-3" style="font-size: 0.74rem;">Open a .mtbackup file${fileDropSupported() ? ' (you can also drop one here)' : ''}. It adds what is missing and keeps what you have.</div>
            <div class="d-flex justify-content-center align-items-center gap-2 flex-wrap">
              <button type="button" class="btn btn-sm btn-theme-outline px-3" id="restoreBrowseBtn">
                <span>From file…</span>
              </button>
              <!-- @googleDrive:begin -->
              <button type="button" class="btn btn-sm btn-theme-outline px-3" id="restoreDriveBtn">
                <span>From Google Drive</span>
              </button>
              <!-- @googleDrive:end -->
            </div>

            <!-- @googleDrive:begin -->
            <div id="restoreDriveContainer" class="mt-3 pt-3 text-start" style="display: none;">
              <div class="d-flex align-items-center justify-content-between mb-2">
                <span class="small fw-semibold text-white">Backups in Google Drive</span>
                <button type="button" class="btn btn-sm btn-link p-0 text-white-50 text-decoration-none" id="restoreDriveCloseBtn" title="Close" aria-label="Close backups">
                  <i class="bi-x-lg"></i>
                </button>
              </div>
              <div class="d-flex justify-content-end mb-2">
                <button type="button" class="btn btn-sm btn-theme-outline px-2 py-1" id="restoreDrivePickBtn" style="font-size: 0.72rem;">Pick a different file…</button>
              </div>
              <div id="restoreDriveLoading" class="py-3" style="display: none;">
                <div class="task-progress"><div class="task-progress-text"><span class="task-progress-label">Looking for backups…</span></div><div class="task-progress-track is-indeterminate" role="progressbar" aria-label="Looking for backups"><div class="task-progress-fill"></div></div></div>
              </div>
              <div id="restoreDriveEmpty" class="py-3 text-center text-white-50 small" style="display: none;">No backups found in this Google Drive folder.</div>
              <div id="restoreDriveError" class="py-2 text-danger small" style="display: none;"></div>
              <div id="restoreDriveList" class="d-flex flex-column gap-2" style="max-height: 220px; overflow-y: auto;"></div>

              <!-- Download progress -->
              <div id="restoreDriveDownloadProgress" class="task-status mt-2" style="display:none;" role="status"></div>
            </div>
            <!-- @googleDrive:end -->
          </div>

          <!-- Step 2: Inspection Card (Hidden until file selected) -->
          <div id="restoreInspectionCard" class="p-3 rounded-3 mb-3" style="display:none;">
            <div class="restore-inspect-head d-flex align-items-center justify-content-between flex-wrap gap-1 mb-2">
              <div class="d-flex align-items-center gap-2 min-w-0 flex-wrap">
                <span class="small fw-semibold text-white">Valid backup</span>
                <span class="small text-white-50 text-break" id="restoreFilenameLabel" style="font-size: 0.75rem;"></span>
              </div>
              <div class="d-flex align-items-center gap-2 flex-wrap">
                <span class="small text-white-50" id="restoreExportedDate" style="font-size: 0.75rem;"></span>
                <button type="button" class="btn btn-sm btn-link p-0 text-white-50 text-decoration-none" id="restoreChangeFileBtn" style="font-size: 0.75rem;">Change</button>
              </div>
            </div>
            <div class="text-white-50 small" id="restoreCounts"></div>
          </div>

          <!-- Status / Action -->
          <div id="restoreStatusAlert" class="small mb-2" style="display:none;" role="status"></div>

          <div class="d-flex justify-content-end gap-2 pt-1">
            <button type="button" class="btn btn-sm btn-theme-outline px-3" id="restoreCancelBtn">Cancel</button>
            <button type="button" class="btn btn-sm btn-theme-primary px-4 d-flex align-items-center gap-2" id="restoreExecuteBtn" disabled>
              Restore backup
            </button>
          </div>
        </div>


        <!-- TAB 3: RELOAD METADATA -->
        <div id="reloadTabContent" style="display: ${activeTab === 'reload' ? 'block' : 'none'};">
          <!-- Library status Overview -->
          <div class="backup-summary-box p-3 rounded-3 mb-3">
            <div class="small fw-semibold text-white mb-2 d-flex align-items-center gap-2">
              <i class="bi-music-note-list text-info"></i> Library status
            </div>
            <div class="row g-2 text-white-50 small">
              <div class="col-6 col-md">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6" id="reloadStatTotalSongs">${songs.length}</div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">Songs</div>
                </div>
              </div>
              <div class="col-6 col-md">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6" id="reloadStatAlbums">${uniqueAlbumsCount}</div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">Albums</div>
                </div>
              </div>
              <div class="col-6 col-md">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6 ${songsMissingDuration > 0 ? 'text-warning' : 'text-success'}" id="reloadStatMissingDuration">${songsMissingDuration}</div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">Missing track times</div>
                </div>
              </div>
              <div class="col-6 col-md">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6 ${songsMissingCover > 0 ? 'text-warning' : 'text-success'}" id="reloadStatMissingCovers">${songsMissingCover}</div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">Missing cover art</div>
                </div>
              </div>
              <div class="col-6 col-md">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6 ${songsMissingTracks > 0 ? 'text-warning' : 'text-success'}" id="reloadStatMissingTracks">${songsMissingTracks}</div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">Missing track numbers</div>
                </div>
              </div>
            </div>
          </div>

          <!-- Informational Card -->
          <div class="p-3 rounded-3 mb-3" style="background: var(--bg-card); border: 1px solid var(--border-subtle);">
            <div class="d-flex align-items-start gap-3">
              <i class="bi-info-circle-fill text-info fs-5 flex-shrink-0 mt-1"></i>
              <div>
                <div class="fw-bold text-white small mb-1">Refresh metadata from MusicBrainz and your Guitar Pro files</div>
                <div class="text-white-50 small" style="font-size: 0.78rem; line-height: 1.45;">
                  Performs a comprehensive refresh of all library metadata: queries MusicBrainz for canonical <strong>track durations</strong>, official track numbers, release years, and cover artwork, while re-analyzing all stored Guitar Pro tab files to extract accurate guitar and bass tunings and string counts.
                </div>
                <div class="text-white-50 small mt-2" style="font-size: 0.78rem; line-height: 1.45;">
                  <strong>Fill in missing only</strong> fills what is blank, such as track numbers, times and covers, and changes nothing that is already set. It removes no songs and does not read your tab files again.
                </div>
                <div class="text-white-50 small mt-2 pt-2 border-top border-secondary border-opacity-25" style="font-size: 0.74rem;">
                  <i class="bi-shield-check text-success me-1"></i> Your attached tabs, and custom tab assignments will remain completely intact.
                </div>
              </div>
            </div>
          </div>

          <!-- Status / Results Alert -->
          <div id="reloadStatusAlert" class="small mb-2" style="display:none;" role="status"></div>

          <div class="d-flex justify-content-end gap-2 pt-1">
            <button type="button" class="btn btn-sm btn-theme-outline px-3" id="reloadCancelBtn">${activeReloadState.running ? 'Stop' : 'Cancel'}</button>
            <button type="button" class="btn btn-sm btn-theme-outline px-3" id="reloadFillBtn" title="Fill in what is blank and change nothing else" ${(activeReloadState.running || songs.length === 0) ? 'disabled' : ''}>
              Fill in missing only
            </button>
            <button type="button" class="btn btn-sm btn-theme-primary px-4 d-flex align-items-center gap-2" id="reloadExecuteBtn" ${(activeReloadState.running || songs.length === 0) ? 'disabled' : ''}>
              ${activeReloadState.running ? 'Reloading…' : 'Reload metadata'}
            </button>
          </div>
        </div>

        <!-- TAB: CLEAR CACHE -->
        <div id="cacheTabContent" style="display: ${activeTab === 'cache' ? 'block' : 'none'};">
          <!-- Cache Summary Overview -->
          <div class="backup-summary-box p-3 rounded-3 mb-3">
            <div class="small fw-semibold text-white mb-2 d-flex align-items-center gap-2">
              Temporary cached data
            </div>
            <div class="text-white-50 small mb-3" style="font-size: 0.78rem; line-height: 1.45;">
              Clearing cached data frees local storage without affecting your stored tab files, songs, playlists, or settings.
            </div>
            <div class="row g-2 text-white-50 small">
              <div class="col-6 col-md-3">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6"><i class="bi-image text-info"></i></div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">Album art</div>
                </div>
              </div>
              <div class="col-6 col-md-3">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6"><i class="bi-disc text-primary"></i></div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">MusicBrainz</div>
                </div>
              </div>
              <div class="col-6 col-md-3">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6"><i class="bi-youtube text-danger"></i></div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">YouTube video</div>
                </div>
              </div>
              <div class="col-6 col-md-3">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6"><i class="bi-cloud-download text-success"></i></div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">Search queries</div>
                </div>
              </div>
            </div>
          </div>

          <!-- Status / Results Alert -->
          <div id="cacheStatusAlert" class="small mb-2" style="display:none;" role="status"></div>

          <div class="d-flex justify-content-end gap-2 pt-1">
            <button type="button" class="btn btn-sm btn-theme-outline px-3" id="cacheCancelBtn">Cancel</button>
            <button type="button" class="btn btn-sm btn-theme-primary px-4 d-flex align-items-center gap-2" id="cacheExecuteBtn">
              Clear cache
            </button>
          </div>
        </div>

        <!-- TAB 4: DELETE ALL DATA -->
        <div id="deleteTabContent" style="display: ${activeTab === 'delete' ? 'block' : 'none'};">
          <!-- Data Summary Overview -->
          <div class="backup-summary-box p-3 rounded-3 mb-3">
            <div class="small fw-semibold text-white mb-2 d-flex align-items-center gap-2">
              <i class="bi-exclamation-octagon text-danger"></i> What will be erased
            </div>
            <div class="row g-2 text-white-50 small">
              <div class="col-4">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6" id="deleteStatTabs">${counts.files}</div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">Library files (${formatBytes(counts.bytes)})</div>
                </div>
              </div>
              <div class="col-4">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6" id="deleteStatSongs">${counts.songs}</div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">Library songs</div>
                </div>
              </div>
              <div class="col-4">
                <div class="p-2 rounded-2 backup-stat-card">
                  <div class="text-white fw-bold fs-6"><i class="bi-gear text-warning"></i></div>
                  <div class="text-truncate text-white-50" style="font-size:0.72rem;">Settings and cache</div>
                </div>
              </div>
            </div>
          </div>

          <!-- Danger Warning Card -->
          <div class="p-3 rounded-3 mb-3" style="background: rgba(239, 68, 68, 0.08); border: 1px solid rgba(239, 68, 68, 0.35);">
            <div class="d-flex align-items-start gap-3 mb-2">
              <i class="bi-exclamation-triangle-fill text-danger fs-5 flex-shrink-0 mt-1"></i>
              <div>
                <div class="fw-bold text-white small mb-1">This cannot be undone</div>
                <div class="text-white-50 small" style="font-size: 0.78rem; line-height: 1.45;">
                  This action permanently removes all locally stored tab files, library tracks, playlists, and resets all application settings to factory defaults.
                </div>
              </div>
            </div>
            <div class="text-white-50 small p-2 rounded-2 mt-2" style="background: rgba(0,0,0,0.25); font-size: 0.74rem;">
              <i class="bi-info-circle text-info me-1"></i> Tip: If you want to keep a copy of your current files and settings, create a backup using <strong>Create a backup</strong> first.
            </div>
          </div>

          <!-- Confirmation Checkbox -->
          <div class="confirm-check mb-3">
            <input class="form-check-input" type="checkbox" id="deleteAllConfirmCheckbox">
            <label for="deleteAllConfirmCheckbox">I understand this action is permanent and cannot be undone. Delete all my data.</label>
          </div>

          <!-- Status / Action -->
          <div id="deleteStatusAlert" class="small mb-2" style="display:none;" role="status"></div>

          <div class="d-flex justify-content-end gap-2 pt-1">
            <button type="button" class="btn btn-sm btn-theme-outline px-3" id="deleteCancelBtn">Cancel</button>
            <button type="button" class="btn btn-sm btn-theme-danger px-4 d-flex align-items-center gap-2" id="deleteExecuteBtn" disabled>
              Delete all data
            </button>
          </div>
        </div>
      </div>
    </div>
    `;

    // Attach Event Handlers
    attachModalHandlers(modal, options);
}

/**
 * Attach interactive handlers to the Data Management modal
 */
function attachModalHandlers(modal, options = {}) {
    // Cancel buttons
    modal.querySelector('#backupCancelBtn')?.addEventListener('click', closeBackupModal);
    modal.querySelector('#restoreCancelBtn')?.addEventListener('click', closeBackupModal);
    modal.querySelector('#cacheCancelBtn')?.addEventListener('click', closeBackupModal);
    modal.querySelector('#deleteCancelBtn')?.addEventListener('click', closeBackupModal);

    // --- CLEAR CACHE ACTION ---
    const cacheExecuteBtn = modal.querySelector('#cacheExecuteBtn');
    const cacheStatusAlert = modal.querySelector('#cacheStatusAlert');
    cacheExecuteBtn?.addEventListener('click', async () => {
        cacheExecuteBtn.disabled = true;
        cacheExecuteBtn.textContent = 'Clearing…';
        showTaskProgress(cacheStatusAlert, { label: 'Clearing cached data…' });
        try {
            const count = await clearAppCache();
            showTaskResult(cacheStatusAlert, 'done', `Cache cleared · ${count} cached ${count === 1 ? 'item' : 'items'} removed`);
            cacheExecuteBtn.textContent = 'Cleared';
            setTimeout(() => {
                cacheExecuteBtn.disabled = false;
                cacheExecuteBtn.textContent = 'Clear cache';
            }, 3000);
        } catch (err) {
            console.error('Failed to clear cache:', err);
            showTaskResult(cacheStatusAlert, 'error', `Could not clear the cache. ${err.message}`);
            cacheExecuteBtn.disabled = false;
            cacheExecuteBtn.textContent = 'Try again';
        }
    });

    // --- CREATE BACKUP ACTION ---
    const backupProviderBtns = Array.from(modal.querySelectorAll('[data-backup-provider]'));
    const backupStatusAlert = modal.querySelector('#backupStatusAlert');
    const backupFilenameInput = modal.querySelector('#backupFilenameInput');
    const LAST_BACKUP_KEY = 'majestictab_last_backup_at';
    const lastBackupLine = modal.querySelector('#backupLastLine');
    const showLastBackup = () => {
        if (!lastBackupLine) return;
        let at = 0;
        try { at = Number(localStorage.getItem(LAST_BACKUP_KEY)) || 0; } catch { /* storage unavailable */ }
        lastBackupLine.textContent = at
            ? `Last backup ${new Date(at).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
            : 'No backup made on this device yet';
    };
    showLastBackup();

    const runBackupToProvider = async (btn, providerId, providerLabel) => {
        let filename = (backupFilenameInput?.value || '').trim();
        if (!filename) filename = `MajesticTab-backup-${new Date().toISOString().split('T')[0]}.mtbackup`;
        if (filename.toLowerCase().endsWith('.json')) {
            filename = filename.slice(0, -5) + '.mtbackup';
        }
        if (!filename.toLowerCase().endsWith('.mtbackup')) {
            filename += '.mtbackup';
        }

        const origText = btn.textContent;
        backupProviderBtns.forEach((b) => { b.disabled = true; });
        btn.textContent = 'Backing up…';
        showTaskProgress(backupStatusAlert, { label: 'Reading your library…' });

        let stop = false;
        try {
            const { createMtBackup } = await import('./mtbackup.js');
            const made = await createMtBackup({
                shouldStop: () => stop,
                onProgress: ({ phase, current, total, name }) => {
                    if (phase === 'tree' && total > 0) {
                        showTaskProgress(backupStatusAlert, { label: 'Reading your library…', detail: `${current} of ${total}`, value: Math.round((current / total) * 80) });
                    } else if (phase === 'cloud' && total > 0) {
                        showTaskProgress(backupStatusAlert, { label: 'Downloading files kept in the cloud…', detail: `${current} of ${total}${name ? ` · ${name}` : ''}`, value: Math.round((current / total) * 80), onCancel: () => { stop = true; } });
                    } else if (phase === 'writing') {
                        showTaskProgress(backupStatusAlert, { label: 'Writing the backup file…', value: 90 });
                    }
                }
            });
            const savedBytes = made.blob.size;

            showTaskProgress(backupStatusAlert, { label: `Saving to ${providerLabel}…`, detail: formatBytes(savedBytes) });
            // A browser download keeps reading the file after saveToProvider returns, so its temporary files go later
            try { await saveToProvider(providerId, made.blob, filename); } finally { if (providerId === 'local') setTimeout(() => made.release?.(), 30 * 60 * 1000); else await made.release?.(); }

            try { localStorage.setItem(LAST_BACKUP_KEY, String(Date.now())); } catch { /* storage unavailable */ }
            showLastBackup();
            const treeNote = backupTreeNote(made);
            showTaskResult(backupStatusAlert, treeNote.warn ? 'warn' : 'done', `Backup saved (${formatBytes(savedBytes)})${treeNote.text}`);
            btn.textContent = 'Saved';
            setTimeout(() => {
                backupProviderBtns.forEach((b) => { b.disabled = false; });
                btn.textContent = origText;
            }, 3000);
        } catch (err) {
            console.error('Backup creation failed:', err);
            showTaskResult(backupStatusAlert, err?.cancelled ? 'warn' : 'error', err?.cancelled ? err.message : `Could not save the backup. ${err.message}`);   // cancelled: nothing was saved
            backupProviderBtns.forEach((b) => { b.disabled = false; });
            btn.textContent = origText;
        }
    };

    backupProviderBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            const providerId = btn.dataset.backupProvider || 'local';
            const providerLabel = btn.dataset.providerName || providerId;
            runBackupToProvider(btn, providerId, providerLabel);
        });
    });
    // --- RESTORE FILE PICKING & INSPECTION ---
    const restoreFileInput = modal.querySelector('#restoreFileInput');
    const restoreDropzone = modal.querySelector('#restoreDropzone');
    const restoreInspectionCard = modal.querySelector('#restoreInspectionCard');
    const restoreExecuteBtn = modal.querySelector('#restoreExecuteBtn');
    const restoreStatusAlert = modal.querySelector('#restoreStatusAlert');

    modal.querySelector('#restoreBrowseBtn')?.addEventListener('click', () => restoreFileInput?.click());

    // Drag and drop handlers (not where dropped files can't be opened, see fileDropSupported)
    ['dragenter', 'dragover'].forEach(eventName => {
        if (fileDropSupported()) restoreDropzone?.addEventListener(eventName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            restoreDropzone.classList.add('drag-over');
        });
    });

    ['dragleave', 'drop'].forEach(eventName => {
        if (fileDropSupported()) restoreDropzone?.addEventListener(eventName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            restoreDropzone.classList.remove('drag-over');
        });
    });

    if (fileDropSupported()) restoreDropzone?.addEventListener('drop', (e) => {
        const file = e.dataTransfer?.files?.[0];
        if (file) handleSelectedBackupFile(file, 'Local Device');
    });

    restoreFileInput?.addEventListener('change', () => {
        const file = restoreFileInput.files?.[0];
        if (file) handleSelectedBackupFile(file, 'Local Device');
    });

    const refuseBackup = (message) => {
        restoreStatusAlert.style.display = 'block';
        restoreStatusAlert.className = 'small mb-2 text-danger fw-semibold';
        restoreStatusAlert.textContent = message;
        restoreInspectionCard.style.display = 'none';
        restoreDropzone.style.display = 'block';
        restoreExecuteBtn.disabled = true;
    };

    const handleSelectedBackupFile = async (file, source = 'Local Device') => {
        try {
            const fileName = file?.name || 'backup.mtbackup';
            if (!fileName.toLowerCase().endsWith('.mtbackup')) return refuseBackup('Only .mtbackup backup files are supported.');

            showTaskProgress(restoreStatusAlert, { label: 'Reading and verifying the backup…', detail: formatBytes(file.size) });
            restoreInspectionCard.style.display = 'none';
            restoreExecuteBtn.disabled = true;

            // Let the progress bar render before the file is read
            await new Promise(resolve => setTimeout(resolve, 50));

            const { inspectMtBackup } = await import('./mtbackup.js');
            let info;
            try {
                info = await inspectMtBackup(file);
            } catch (err) {
                clearTaskStatus(restoreStatusAlert);
                refuseBackup(err.message);
                showToast(`Backup verification failed: ${err.message}`, 'error');
                return;
            }

            currentBackupFile = file;
            const parts = [restoreInspectNote(info)];
            if (info.soundFonts) parts.push(`<span class="text-white fw-medium">${info.soundFonts}</span> SoundFont${info.soundFonts === 1 ? '' : 's'}`);
            parts.push(formatBytes(info.bytes || 0));
            modal.querySelector('#restoreCounts').innerHTML = parts.filter(Boolean).join(' · ')
                + (info.missing?.length ? `<div class="text-warning mt-1">${info.missing.length} file${info.missing.length === 1 ? ' is' : 's are'} missing from this backup. The rest can be restored.</div>` : '');
            modal.querySelector('#restoreFilenameLabel').textContent = `${source !== 'Local Device' ? `${source}: ` : ''}${fileName}`;
            modal.querySelector('#restoreExportedDate').textContent = info.exportedAt ? new Date(info.exportedAt).toLocaleString() : 'Unknown date';

            requestAnimationFrame(() => {
                restoreDropzone.style.display = 'none';
                clearTaskStatus(restoreStatusAlert);
                restoreInspectionCard.style.display = 'block';
                restoreExecuteBtn.disabled = false;
            });
        } catch (err) {
            console.error('Failed to read or verify backup file:', err);
            refuseBackup(`Could not read backup file: ${err.message}`);
            showToast(`Could not read backup file: ${err.message}`, 'error');
        }
    };
    modal._handleSelectedBackupFile = handleSelectedBackupFile;

    // Change File Button
    modal.querySelector('#restoreChangeFileBtn')?.addEventListener('click', () => {
        currentBackupFile = null;
        restoreInspectionCard.style.display = 'none';
        restoreDropzone.style.display = 'block';
        restoreExecuteBtn.disabled = true;
        restoreExecuteBtn.textContent = 'Restore backup';
        restoreFileInput.value = '';
    });

    // --- RESTORE ACTION ---
    restoreExecuteBtn?.addEventListener('click', async () => {
        if (!currentBackupFile) return;
        restoreExecuteBtn.disabled = true;
        restoreExecuteBtn.textContent = 'Restoring…';
        showTaskProgress(restoreStatusAlert, { label: 'Restoring from the backup…' });

        try {
            const { restoreMtBackup } = await import('./mtbackup.js');
            // Auto-sync must not run against a half-restored library
            const r = await holdSync(() => restoreMtBackup(currentBackupFile, {
                onProgress: ({ current, total }) => {
                    if (total > 0) showTaskProgress(restoreStatusAlert, { label: 'Restoring your library…', detail: `${current} of ${total}`, value: (current / total) * 100 });
                }
            }));
            const treeParts = restoreTreeParts(r);
            const parts = [...treeParts.parts];
            if (r.soundFonts) parts.push(`${r.soundFonts} SoundFont${r.soundFonts === 1 ? '' : 's'}`);
            if (r.missing.length) parts.push(`${r.missing.length} missing from the file`);
            showTaskResult(restoreStatusAlert, r.missing.length || treeParts.warn ? 'warn' : 'done',
                `<strong>Restored</strong><span class="task-status-detail">${escapeHtml(parts.join(' · ') || 'Everything was already up to date')}</span>`,
                { html: true });
            try { const { renderLibraryModal } = await import('./libraryModal.js'); await renderLibraryModal(); } catch (e) { console.warn('Could not refresh library view:', e); }
            restoreExecuteBtn.textContent = 'Restored';
            setTimeout(() => { restoreExecuteBtn.disabled = false; restoreExecuteBtn.textContent = 'Restore backup'; }, 3000);
        } catch (err) {
            console.error('Restore failed:', err);
            showTaskResult(restoreStatusAlert, 'error', `Could not restore the backup. ${err.message}`);
            restoreExecuteBtn.disabled = false;
            restoreExecuteBtn.textContent = 'Try again';
        }
    });

    // @googleDrive:begin
    const restoreDriveBtn = modal.querySelector('#restoreDriveBtn');
    const restoreDriveContainer = modal.querySelector('#restoreDriveContainer');
    const restoreDriveLoading = modal.querySelector('#restoreDriveLoading');
    const restoreDriveEmpty = modal.querySelector('#restoreDriveEmpty');
    const restoreDriveError = modal.querySelector('#restoreDriveError');
    const restoreDriveList = modal.querySelector('#restoreDriveList');

    const renderDriveBackupsList = (backups) => {
        restoreDriveList.innerHTML = '';
        backups.forEach(b => {
            const dateStr = b.modifiedTime
                ? new Date(b.modifiedTime).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                : 'Unknown date';
            const item = document.createElement('div');
            item.className = 'drive-backup-item d-flex align-items-center justify-content-between p-2 rounded-2';
            item.style.cursor = 'pointer';
            item.innerHTML = `
                <div class="d-flex align-items-center gap-2 min-w-0 me-2 text-start">
                    <div class="text-truncate">
                        <div class="fw-semibold text-white small text-truncate" title="${escapeHtml(b.name)}">${escapeHtml(b.name)}</div>
                        <div class="text-white-50" style="font-size: 0.7rem;">${escapeHtml(`${dateStr} • ${formatBytes(b.size)}`)}</div>
                    </div>
                </div>
                <div class="d-flex align-items-center gap-2 flex-shrink-0 ms-2">
                    <button type="button" class="btn btn-sm btn-theme-outline px-2 py-1 select-drive-backup-btn" style="font-size: 0.72rem;">Select</button>
                </div>
            `;
            const btn = item.querySelector('.select-drive-backup-btn');
            const setBusy = (busy) => {
                restoreDriveList.querySelectorAll('.drive-backup-item').forEach(el => {
                    el.style.pointerEvents = busy ? 'none' : '';
                    el.style.opacity = busy ? '0.6' : '';
                });
                btn.disabled = busy;
                btn.textContent = busy ? 'Loading…' : 'Select';
            };
            const onSelect = async (e) => {
                e.stopPropagation();
                setBusy(true);
                const dlProgress = modal.querySelector('#restoreDriveDownloadProgress');
                showTaskProgress(dlProgress, { label: `Downloading ${b.name}…`, detail: `0 B of ${formatBytes(b.size || 0)}`, value: 0 });
                try {
                    const { downloadDriveBackupFile } = await import('./googleDrive.js');
                    const fileObj = await downloadDriveBackupFile(b.id, b.name, ({ loaded, total, percent }) => {
                        showTaskProgress(dlProgress, { label: `Downloading ${b.name}…`, detail: `${formatBytes(loaded)} of ${formatBytes(total || b.size || loaded)}`, value: percent });
                        btn.textContent = `${percent}%`;
                    });
                    clearTaskStatus(dlProgress);
                    setBusy(false);
                    await handleSelectedBackupFile(fileObj, 'Google Drive');
                } catch (err) {
                    console.error('Failed to download Drive backup:', err);
                    showTaskResult(dlProgress, 'error', `Could not download the backup. ${err.message}`);
                    setBusy(false);
                }
            };
            item.addEventListener('click', onSelect);
            btn.addEventListener('click', onSelect);
            restoreDriveList.appendChild(item);
        });
    };

    const loadGoogleDriveBackups = async () => {
        const { isTokenValid, ensureFreshToken, redirectToGoogleAuth, fetchDriveBackups } = await import('./googleDrive.js');

        await ensureFreshToken();
        if (!isTokenValid()) {
            redirectToGoogleAuth('restore_backup');
            return;
        }

        restoreDriveContainer.style.display = 'block';
        restoreDriveLoading.style.display = 'block';
        restoreDriveEmpty.style.display = 'none';
        restoreDriveError.style.display = 'none';
        restoreDriveList.innerHTML = '';
        restoreDriveBtn.disabled = true;
        try {
            const backups = await fetchDriveBackups();
            if (!backups.length) restoreDriveEmpty.style.display = 'block';
            else renderDriveBackupsList(backups);
        } catch (err) {
            console.error('Failed to fetch Drive backups:', err);
            restoreDriveError.style.display = 'block';
            restoreDriveError.textContent = `Could not load backups from Google Drive: ${err.message}`;
        } finally {
            restoreDriveLoading.style.display = 'none';
            restoreDriveBtn.disabled = false;
        }
    };

    restoreDriveBtn?.addEventListener('click', loadGoogleDriveBackups);
    modal.querySelector('#restoreDriveCloseBtn')?.addEventListener('click', () => { restoreDriveContainer.style.display = 'none'; });

    // A .mtbackup file the app didn't save itself: the user hands it over through the Google Picker
    modal.querySelector('#restoreDrivePickBtn')?.addEventListener('click', async () => {
        const { isTokenValid, ensureFreshToken, redirectToGoogleAuth, pickDriveFile, downloadDriveBackupFile, usesNativeDrivePicker } = await import('./googleDrive.js');
        try {
            if (!usesNativeDrivePicker()) await ensureFreshToken();
            if (!usesNativeDrivePicker() && !isTokenValid()) {
                redirectToGoogleAuth('restore_backup');
                return;
            }
            const doc = await pickDriveFile({ title: 'Select a .mtbackup file from Google Drive' });
            if (!doc) return;
            if (!doc.name.toLowerCase().endsWith('.mtbackup')) {
                showToast(`"${doc.name}" is not a .mtbackup file.`, 'warning');
                return;
            }
            await handleSelectedBackupFile(await downloadDriveBackupFile(doc.id, doc.name), 'Google Drive');
        } catch (err) {
            console.error('Failed to pick Drive backup:', err);
            showToast(err.message, 'error');
        }
    });
    if (options.autoLoadDrive) {
        loadGoogleDriveBackups();
    }
    if (activeGoogleAuthHandler) {
        window.removeEventListener('googleAuthSuccess', activeGoogleAuthHandler);
    }
    const driveAccountRow = modal.querySelector('#driveAccountRow');
    const refreshDriveAccountRow = async () => {
        const { isGoogleDriveConnected } = await import('./googleDrive.js');
        const connected = await isGoogleDriveConnected();
        driveAccountRow?.classList.toggle('d-none', !connected);
        driveAccountRow?.classList.toggle('d-flex', connected);
    };
    refreshDriveAccountRow();
    if (activeDriveAccountHandler) window.removeEventListener('googleAuthChanged', activeDriveAccountHandler);
    activeDriveAccountHandler = () => {
        refreshDriveAccountRow();
    };
    window.addEventListener('googleAuthChanged', activeDriveAccountHandler);
    modal.querySelector('#driveDisconnectBtn')?.addEventListener('click', async () => {
        const { disconnectGoogleDrive } = await import('./googleDrive.js');
        disconnectGoogleDrive();
        showToast('Disconnected Google Drive on this device.', 'info');
    });

    activeGoogleAuthHandler = (e) => {
        refreshDriveAccountRow();
        if (e.detail?.state === 'restore_backup') {
            if (currentBackupFile) return;
            loadGoogleDriveBackups();
        }
    };
    window.addEventListener('googleAuthSuccess', activeGoogleAuthHandler);
    // @googleDrive:end

    // --- DELETE ALL DATA ACTION ---
    const deleteAllConfirmCheckbox = modal.querySelector('#deleteAllConfirmCheckbox');
    const deleteExecuteBtn = modal.querySelector('#deleteExecuteBtn');
    const deleteStatusAlert = modal.querySelector('#deleteStatusAlert');

    deleteAllConfirmCheckbox?.addEventListener('change', () => {
        if (deleteExecuteBtn) {
            deleteExecuteBtn.disabled = !deleteAllConfirmCheckbox.checked;
        }
    });

    deleteExecuteBtn?.addEventListener('click', async () => {
        if (!deleteAllConfirmCheckbox?.checked) return;

        deleteExecuteBtn.disabled = true;
        deleteExecuteBtn.textContent = 'Deleting…';
        showTaskProgress(deleteStatusAlert, { label: 'Clearing tabs, library, and settings…' });

        try {
            await deleteAllAppData();

            showTaskResult(deleteStatusAlert, 'done', 'All data and settings were deleted');
            deleteExecuteBtn.textContent = 'Deleted';

            // Refresh live stat numbers to 0
            const statTabs = modal.querySelector('#deleteStatTabs');
            const statSongs = modal.querySelector('#deleteStatSongs');
            if (statTabs) statTabs.textContent = '0';
            if (statSongs) statSongs.textContent = '0';

            setTimeout(() => {
                closeBackupModal();
                window.location.reload();
            }, 1200);
        } catch (err) {
            console.error('Delete all data failed:', err);
            showTaskResult(deleteStatusAlert, 'error', `Could not delete the data. ${err.message}`);
            deleteExecuteBtn.disabled = false;
            deleteExecuteBtn.textContent = 'Delete all data';
        }
    });

    // --- RELOAD METADATA ACTION ---
    const reloadExecuteBtn = modal.querySelector('#reloadExecuteBtn');
    const reloadFillBtn = modal.querySelector('#reloadFillBtn');
    const reloadCancelBtn = modal.querySelector('#reloadCancelBtn');
    const reloadStatusAlert = modal.querySelector('#reloadStatusAlert');

    const updateReloadProgressUI = (progress) => {
        if (!progress) return;
        const { current = 0, total = 0, percent = 0, phase = '', name = '' } = progress;
        const unit = phase === 'album' ? 'albums' : (phase === 'tuning' ? 'tab files' : 'songs');
        showTaskProgress(reloadStatusAlert, {
            label: phase === 'start' ? 'Connecting to MusicBrainz and reading tab files…' : 'Refreshing library metadata…',
            detail: total > 0 ? `${current} of ${total} ${unit}${name ? ` · ${name}` : ''}` : '',
            value: total > 0 ? percent : null
        });
    };

    // Check if reload is already running when opening/rendering modal
    if (activeReloadState.running) {
        if (reloadExecuteBtn) {
            reloadExecuteBtn.disabled = true;
            reloadExecuteBtn.textContent = 'Reloading…';
        }
        if (reloadFillBtn) reloadFillBtn.disabled = true;
        if (reloadCancelBtn) reloadCancelBtn.textContent = 'Stop';
        updateReloadProgressUI(activeReloadState.progress);
    }

    const progressListener = (p) => {
        updateReloadProgressUI(p);
    };
    activeReloadState.listeners.add(progressListener);

    const completionListener = async ({ stats, error, aborted }) => {
        if (reloadCancelBtn) reloadCancelBtn.textContent = 'Cancel';

        if (aborted) {
            showTaskResult(reloadStatusAlert, 'warn', 'Stopped. Nothing more was changed');
            if (reloadExecuteBtn) {
                reloadExecuteBtn.disabled = false;
                reloadExecuteBtn.textContent = 'Reload metadata';
            }
            if (reloadFillBtn) reloadFillBtn.disabled = false;
        } else if (error) {
            showTaskResult(reloadStatusAlert, 'error', `Could not reload metadata. ${error.message}`);
            if (reloadExecuteBtn) {
                reloadExecuteBtn.disabled = false;
                reloadExecuteBtn.textContent = 'Try again';
            }
            if (reloadFillBtn) reloadFillBtn.disabled = false;
        } else if (stats) {
            if (reloadStatusAlert) {
                const details = [];
                if (stats.updatedAlbums > 0) details.push(`${stats.updatedAlbums} albums refreshed`);
                if (stats.updatedSongs > 0) details.push(`${stats.updatedSongs} songs updated`);
                const scrubbedCount = stats.scrubbedNonCdTracks || stats.scrubbedDvdTracks || 0;
                if (scrubbedCount > 0) details.push(`${scrubbedCount} non-CD (DVD/Vinyl) tracks removed`);
                if (stats.addedTrackNumbers > 0) details.push(`${stats.addedTrackNumbers} track numbers filled in`);
                if (stats.updatedTunings > 0) details.push(`${stats.updatedTunings} song tunings detected from tab files`);
                if (stats.addedDurations > 0) details.push(`${stats.addedDurations} track durations added`);
                if (stats.addedCovers > 0) details.push(`${stats.addedCovers} album covers added`);
                // folder library: songs filed under Unknown Album that MusicBrainz placed on their album were moved there; each is named
                if (stats.moved?.length) {
                    const names = stats.moved.map((m) => `${m.title} to ${m.to.split('/').slice(-2, -1)[0]}`);
                    details.push(`${stats.moved.length} ${stats.moved.length === 1 ? 'song' : 'songs'} moved to ${stats.moved.length === 1 ? 'its album' : 'their albums'}: ${names.slice(0, 10).join(', ')}${names.length > 10 ? ` and ${names.length - 10} more` : ''}`);
                }
                const summaryText = details.length > 0 ? details.join(' · ') : 'Everything was already up to date';

                showTaskResult(reloadStatusAlert, 'done',
                    `<strong>${activeReloadState.fillOnly ? 'Missing data filled in' : 'Metadata reloaded'}</strong><span class="task-status-detail">${escapeHtml(summaryText)}</span>`,
                    { html: true });
            }

            try {
                const updated = (await folderLibrarySongs()) || [];
                const updatedMissingDur = updated.filter(s => !s.length || s.length <= 0).length;
                const updatedMissingCov = updated.filter(s => !s.coverUrl || s.coverUrl.includes('data:image/svg+xml')).length;

                const statMissingDur = modal.querySelector('#reloadStatMissingDuration');
                const statMissingCov = modal.querySelector('#reloadStatMissingCovers');
                const statMissingTracks = modal.querySelector('#reloadStatMissingTracks');
                if (statMissingTracks) {
                    statMissingTracks.textContent = songsMissingTrackNumber(updated).length;
                    statMissingTracks.className = 'text-white fw-bold fs-6';
                }
                if (statMissingDur) {
                    statMissingDur.textContent = updatedMissingDur;
                    statMissingDur.className = 'text-white fw-bold fs-6';
                }
                if (statMissingCov) {
                    statMissingCov.textContent = updatedMissingCov;
                    statMissingCov.className = 'text-white fw-bold fs-6';
                }
            } catch {}

            if (reloadExecuteBtn) {
                reloadExecuteBtn.textContent = 'Finished';
                setTimeout(() => {
                    if (reloadExecuteBtn) {
                        reloadExecuteBtn.disabled = false;
                        reloadExecuteBtn.textContent = 'Reload metadata';
                    }
                    if (reloadFillBtn) reloadFillBtn.disabled = false;
                }, 3000);
            }
        }
    };
    activeReloadState.completionListeners.add(completionListener);

    reloadCancelBtn?.addEventListener('click', () => {
        if (activeReloadState.running && activeReloadState.abortController) {
            activeReloadState.abortController.abort();
            if (reloadCancelBtn) reloadCancelBtn.textContent = 'Cancel';
        } else {
            closeBackupModal();
        }
    });

    const runReload = async (fillOnly) => {
        if (activeReloadState.running) return;

        activeReloadState.running = true;
        activeReloadState.fillOnly = fillOnly;
        activeReloadState.abortController = new AbortController();
        activeReloadState.progress = {
            current: 0,
            total: 0,
            percent: 0,
            phase: 'start',
            name: '',
            stats: { addedDurations: 0, addedCovers: 0, updatedTunings: 0 }
        };

        reloadExecuteBtn.disabled = true;
        reloadExecuteBtn.textContent = 'Reloading…';
        if (reloadFillBtn) reloadFillBtn.disabled = true;
        if (reloadCancelBtn) reloadCancelBtn.textContent = 'Stop';
        updateReloadProgressUI(activeReloadState.progress);

        try {
            const stats = await reloadAllLibraryMetadata({
                onProgress: (p) => {
                    activeReloadState.progress = p;
                    for (const l of activeReloadState.listeners) {
                        try { l(p); } catch {}
                    }
                },
                signal: activeReloadState.abortController.signal,
                forceRefresh: true,
                fillOnly
            });

            const aborted = Boolean(activeReloadState.abortController?.signal?.aborted);
            for (const cl of activeReloadState.completionListeners) {
                try { cl({ stats, aborted }); } catch {}
            }
        } catch (err) {
            console.error('Metadata reload failed:', err);
            const aborted = Boolean(activeReloadState.abortController?.signal?.aborted);
            for (const cl of activeReloadState.completionListeners) {
                try { cl({ error: err, aborted }); } catch {}
            }
        } finally {
            activeReloadState.running = false;
            activeReloadState.abortController = null;
        }
    };
    reloadExecuteBtn?.addEventListener('click', () => runReload(false));
    reloadFillBtn?.addEventListener('click', () => runReload(true));
}

/**
 * Initialize Data Management triggers in UI
 */
export function initBackupRestore() {
    document.getElementById('backupDataBtn')?.addEventListener('click', () => openBackupModal('backup'));
    document.getElementById('restoreDataBtn')?.addEventListener('click', () => openBackupModal('restore'));
    document.getElementById('reloadLibraryMetadataBtn')?.addEventListener('click', () => openBackupModal('reload'));
    document.getElementById('clearCacheBtn')?.addEventListener('click', () => openBackupModal('cache'));
    document.getElementById('deleteAllDataBtn')?.addEventListener('click', () => openBackupModal('delete'));
}
