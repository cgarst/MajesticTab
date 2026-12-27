// libraryModal.js
// Artwork-rich MusicBrainz-powered Tab Library Page aligned to themes.

import { matchKey, foldForMatching } from './matchText.js';
import { markRepeatedTitles, assignRepeatedTracks } from './repeatedTitles.js';
import { releaseMediaEntry } from './utils/mediaControls.js';
import { initNativeTabBar, setNativeTabActive, syncNativeSearch, focusNativeSearch } from './nativeTabBar.js';
import { mountSettingsPage, parkSettingsPage } from './utils/settingsPage.js';
import { setDropdownViewportInsets } from './utils/floating.js';
import { makeProvenance } from './provenance.js';
import {
    addAlbumToLibrary, togglePinSongChecked, toggleArtistPinnedChecked, isArtistPinned, getAlbumTabOptions,
    getLibraryHierarchy, getLibraryTuningsHierarchy, cleanTitle, updateRecentPosition,
} from './libraryStore.js';
import {
    searchMusicBrainz, getArtistAlbums, getAlbumTracks, lookupMusicBrainzByIds,
    getPlaceholderCoverSvg, isDvdOrBlurayMedium, isVinylOrTapeMedium,
    filterInstrumentalBonusDiscs, hydrateCachedImages, getSynchronousCachedArtUrl,
    cleanTrackTitleForMatching
} from './musicbrainz.js';
import { rankCatalogArtists, rankCatalogAlbums, rankCatalogSongs, splitCatalogArtists, splitArtistFromQuery, confirmArtistIntent } from './catalogRank.js';
import { getCurrentFile } from './main.js';
import { openFromProvider, getFileProviders, openLibraryPath } from './fileProviders.js';
import { pathLibrary, getFolderLibrary } from './folderLibraryPath.js';
import { folderRecents, removeFolderRecent, clearFolderRecents, restoreFolderRecents } from './folderLibraryRecents.js';
import { updateFolderAlbumMetadata } from './folderLibraryMusicBrainz.js';
import { folderLibrarySong, markFolderLibraryStale, folderLibraryReadError, BOOK_NOT_OPENED, BOOKS_NOT_CHANGED, folderLibrarySongs } from './folderLibrarySongs.js';
import { isIcloudDriveSupported } from './icloudDrive.js';
import { renderOpenFileView } from './openFileModal.js';
import { libraryHere, isWebRemote } from './libraryHere.js';
import { renderSetlistsView, openAddToSetlistModal } from './setlistUi.js';
import { detectFileMetadata, getTuningInfo, tuningMatchesQuery, setCustomTuningName, isTuningMatchingInstrument, visibleTuningsForSong, visibleTuningLabel } from './utils/tuningUtils.js';
import { renderTuningBarsSvg } from './utils/tuningVisual.js';
import { updateGlobalAudioControls } from './utils/navigationUtils.js';
import { isSupportedTabFile, canAcceptTabDrop } from './utils/fileHandlingUtils.js';
import { isMpakFile } from './mpak.js';
import { mediaTags } from './songLibraryTags.js';
import { showToast } from './utils/toast.js';
import { scoreOptionsState, pauseSynthPlayer } from './gpProcessor/gpPlayer.js';
import { pauseAudioFile } from './audioSync/audioFilePlayer.js';
import { pauseRealAudio } from './audioSync/realAudioController.js';
import { metronome } from './metronome/metronome.js';
import { pitchCraftTuner } from './tuner/tuner.js';
import { fretboardController } from './fretboard/fretboardController.js';
import { updateUrl, clearUrl } from './utils/urlRouter.js';
import { gamepadManager } from './utils/gamepadManager.js';
import { songHasSyncPoints } from './audioSync/syncStore.js';
import { songHasLocalSlot } from './audioSync/libraryAudio.js';
import { isNative, openWebSearch, defaultSourceFetches } from './webSearch.js';
import { openSongTabPicker, closeSongTabPicker, isSongTabPickerOpen } from './songTabPicker.js';
import { openSongTabFinder } from './songTabFinder.js';
import { visibleTabs } from './tabSets.js';

export const HIDE_NO_TAB_SONGS_KEY = 'majestictab_hide_no_tab_songs';

export function isHideNoTabSongsEnabled() {
    try {
        return localStorage.getItem(HIDE_NO_TAB_SONGS_KEY) === 'true';
    } catch (_) {
        return false;
    }
}

export function setHideNoTabSongsEnabled(val) {
    try {
        localStorage.setItem(HIDE_NO_TAB_SONGS_KEY, val ? 'true' : 'false');
    } catch (_) {}
    window.dispatchEvent(new CustomEvent('library:refresh'));
}

export function songHasTabs(song) {
    return Boolean(song && Array.isArray(song.tabOptions) && song.tabOptions.length > 0);
}

function songHasLocalAudio(song) {
    if (!song?.fromFolderLibrary) return false;
    const tags = mediaTags(song);
    return tags.hasAudioFile || tags.hasStems;
}

const songNeedsTabSearch = (song) => !songHasTabs(song);

/** A tab with no audio, or with audio it is not mapped to: what Bulk audio search lists. */
function songNeedsAudioSearch(song) {
    if (!songHasTabs(song)) return false;
    if (!songHasLocalAudio(song)) return true;
    return unmappedTabsForSong(getFolderLibrary()?.getSong(song.id), readEmbeddedSyncCache()).tabs.length > 0;
}

/** Whether "Delete all tabs" has anything to take from a song: a tab, or the audio, video or stems that go with one. */
function songHasTabContent(song) {
    if (songHasTabs(song)) return true;
    if (!song?.fromFolderLibrary) return false;
    const tags = mediaTags(song);
    return tags.hasAudioFile || tags.hasYouTube || tags.hasStems;
}

window.addEventListener('library:refresh', () => {
    if (isLibraryOpen()) {
        renderLibraryModal();
    }
});

// The phone's bottom tab bar is fixed over the bottom of the library, and the menu placement does not know it is there,
// so a menu opened near the bottom stayed below it. Keep every dropdown clear of the bar: it flips up instead.
setDropdownViewportInsets(() => {
    const nav = document.getElementById('libraryBottomNav');
    const rect = nav && nav.offsetParent !== null ? nav.getBoundingClientRect() : null;
    // A bar along the bottom edge (phone); the rail on wider screens sits at the side and needs nothing
    const bottom = rect && rect.top > window.innerHeight / 2 ? Math.ceil(window.innerHeight - rect.top) : 0;
    return bottom ? { bottom } : null;
});

/** The folder of an album in the folder library: the one folder all its songs are in (`Artist/Album`), or null (old library, or songs in several folders). */
function albumFolderOf(songs) {
    const dirs = new Set((songs || []).filter((x) => x?.fromFolderLibrary && typeof x.id === 'string').map((x) => x.id.split('/').slice(0, -1).join('/')));
    const [only] = dirs;
    return dirs.size === 1 && only ? only : null;
}

// A folder library song's or album's menu: Browse files is read when it opens (folderFilesMenu.js)
document.addEventListener('dropdown:shown', (e) => {
    const slot = e.target?.closest?.('.dropdown')?.querySelector('.folder-files-slot');
    if (slot) import('./folderFilesMenu.js').then((m) => m.fillFolderFilesMenu(slot)).catch(() => {});
});

// The library page scrolls and clips what hangs past it, so the last song's menu was cut off at the bottom edge.
// Once a menu opens inside it, scroll it into view.
document.addEventListener('dropdown:shown', (e) => {
    const menu = e.target?.closest?.('.library-page-body') ? e.target.querySelector('.dropdown-menu.show') : null;
    if (menu) menu.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
});

import { closeToolsMenu } from './utils/toolsMenu.js';
import { closeAllReaderPanels } from './utils/readerPanels.js';
import { renderToolsPage, releaseEmbeddedTools, forgetResume } from './utils/toolsPage.js';
import { bulkExportReadout } from './bulkExport/bulkExportTool.js';
import { missingTabsReadout, missingAudioReadout } from './bulkFill/missingTabsTool.js';
import { bulkStemsReadout, refreshBulkStemsCount, canSplit } from './bulkStems/bulkStemsTool.js';
import { unmappedTabsForSong } from './bulkMap/mapQueue.js';
import { bulkImportReadout } from './bulkImport/bulkImportTool.js';
import { readEmbeddedSyncCache, checkEmbeddedSyncTabs } from './storage/embeddedAudioCache.js';
import { CLASSTAB_HOME } from './classtab/download.js';

// Library covers load lazily, so on a cold start the rows first show empty tone squares and the art then pops in.
// A cover that finishes loading fades in over the tone square instead (`.cover-fade-in` in design.css).
if (typeof document !== 'undefined') {
  document.addEventListener('load', (event) => {
    const img = event.target;
    if (!(img instanceof HTMLImageElement) || !img.closest('#libraryPage')) return;
    img.classList.remove('cover-fade-in');
    void img.offsetWidth;
    img.classList.add('cover-fade-in');
  }, true);
}

let activeView = 'library'; // 'library', 'recents', 'openFile', 'setlists', 'tools', 'settings'
let libraryBrowseMode = 'artists'; // 'artists' | 'tunings'
let activeLibraryPane = 'list'; // 'list' | 'songs'
let selectedArtist = null;
// The Pinned songs group at the top of the artist list: true when picked, false when an artist was, null for the default
let pinnedGroupSelected = null; // 'recents' when the Recents group is picked
let selectedAlbum = null;
// Library search text, kept across the re-renders that picking an artist triggers
let libraryFilterQuery = '';
let selectedAlbumFilter = 'all';
let selectedFolderPath = []; // Array of folder path segments e.g. ['Exercises', 'Technique']
let customSelectMode = false;
let customSelectedIds = new Set();
let customLastCheckedId = null;
const CUSTOM_FOLDER_SORT_KEY = 'majestictab_custom_folder_sort';
const ARTIST_DETAIL_SORT_KEY = 'majestictab_artist_detail_sort';
const ARTISTS_LIST_SORT_KEY = 'majestictab_artists_list_sort';

function readSortPref(key, allowed, fallback) {
    try {
        const val = localStorage.getItem(key);
        return allowed.includes(val) ? val : fallback;
    } catch {
        return fallback;
    }
}

function writeSortPref(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch { /* ignore */ }
}

let customFolderFilter = '';
let customFolderSort = readSortPref(CUSTOM_FOLDER_SORT_KEY, ['title', 'length-desc', 'length-asc'], 'title');
const CUSTOM_PAGE_SIZE = 120;
let customVisibleLimit = CUSTOM_PAGE_SIZE;
let artistDetailFilter = '';
let artistDetailSort = readSortPref(ARTIST_DETAIL_SORT_KEY, ['album', 'title', 'length-desc', 'length-asc'], 'album');
let artistVisibleLimit = CUSTOM_PAGE_SIZE;
let lastRenderedArtistKey = '';
let artistsListFilter = '';
let artistsListSort = readSortPref(ARTISTS_LIST_SORT_KEY, ['name', 'songs', 'albums'], 'name');

function resetCustomFolderViewState() {
    customSelectMode = false;
    customSelectedIds = new Set();
    customLastCheckedId = null;
    customFolderFilter = '';
    customVisibleLimit = CUSTOM_PAGE_SIZE;
}

/** Shared filter + sort toolbar for Custom Music folders, Artists, and the Artists list. */
function renderFilterSortToolbarHtml({ inputId, clearId, selectId, filterValue, placeholder, filterAriaLabel, sortValue, sortAriaLabel, options }) {
    return `
    <div class="custom-folder-toolbar">
      <div class="custom-folder-filter-wrap">
        <input type="search" class="form-control form-control-sm custom-folder-filter-input" id="${inputId}" value="${escapeHtml(filterValue)}" placeholder="${escapeHtml(placeholder)}" aria-label="${escapeHtml(filterAriaLabel)}" autocomplete="off">
        ${filterValue ? `<button type="button" class="btn btn-sm btn-theme-icon custom-folder-filter-clear" id="${clearId}" aria-label="Clear filter"><i class="bi-x-lg" aria-hidden="true"></i></button>` : ''}
      </div>
      <select class="form-select form-select-sm custom-folder-sort-select" id="${selectId}" aria-label="${escapeHtml(sortAriaLabel)}">
        ${options.map(o => `<option value="${o.value}" ${sortValue === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
      </select>
    </div>
    `;
}

function songMatchesFilter(song, filterQ) {
    if (!filterQ) return true;
    const title = (song.title || '').toLowerCase();
    const tuning = songTuningSearchText(song);
    return title.includes(filterQ) || tuning.includes(filterQ);
}

function songLengthSeconds(song) {
    const raw = Number(song?.length);
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw > 10000 ? Math.round(raw / 1000) : raw;
}

function compareNullableLength(aLen, bLen, aName, bName, desc) {
    if (aLen === null && bLen === null) return (aName || '').localeCompare(bName || '', undefined, { sensitivity: 'base' });
    if (aLen === null) return 1;
    if (bLen === null) return -1;
    return (desc ? bLen - aLen : aLen - bLen) || (aName || '').localeCompare(bName || '', undefined, { sensitivity: 'base' });
}

function sortSongsList(songs, sortMode) {
    const out = [...songs];
    if (sortMode === 'title') {
        out.sort((a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' }));
    } else if (sortMode === 'length-desc' || sortMode === 'length-asc') {
        const desc = sortMode === 'length-desc';
        out.sort((a, b) => compareNullableLength(songLengthSeconds(a), songLengthSeconds(b), a.title, b.title, desc));
    }
    // Pinned songs stay on top in every sort mode (stable, so the chosen order holds within each group)
    out.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
    return out;
}

function bindFilterSortToolbar(container, { inputId, clearId, selectId, showMoreId, setFilter, setSort, onResetLimit, onShowMore, rerender }) {
    let timer = null;
    const inputEl = container.querySelector(`#${inputId}`);
    inputEl?.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace') e.stopPropagation();
    });
    inputEl?.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
            const pos = inputEl.selectionStart;
            setFilter(inputEl.value);
            onResetLimit?.();
            document.body.dataset.suspendKeynav = '1';
            try {
                await rerender();
                const nextInput = container.querySelector(`#${inputId}`);
                if (nextInput) {
                    nextInput.focus({ preventScroll: true });
                    if (typeof pos === 'number') nextInput.setSelectionRange(pos, pos);
                }
            } finally {
                delete document.body.dataset.suspendKeynav;
            }
        }, 160);
    });
    container.querySelector(`#${clearId}`)?.addEventListener('click', async () => {
        setFilter('');
        onResetLimit?.();
        await rerender();
        container.querySelector(`#${inputId}`)?.focus({ preventScroll: true });
    });
    container.querySelector(`#${selectId}`)?.addEventListener('change', (e) => {
        setSort(e.target.value);
        onResetLimit?.();
        rerender();
    });
    if (showMoreId && onShowMore) {
        container.querySelector(`#${showMoreId}`)?.addEventListener('click', onShowMore);
    }
}
let selectedTuning = null;
let tuningsArtistFilter = ''; // artist name limiting the Tunings view, '' for all
let isRecentsEditMode = false;
let searchSubView = null; // null | { type: 'tracks', releaseGroupMbid, fromView: 'library' }
let viewHistory = [];

function formatTrackDuration(duration) {
    if (!duration || duration <= 0) return '';
    let totalSecs = Number(duration);
    if (isNaN(totalSecs) || totalSecs <= 0) return '';
    if (totalSecs > 10000) {
        totalSecs = Math.round(totalSecs / 1000);
    }
    const mins = Math.floor(totalSecs / 60);
    const secs = Math.floor(totalSecs % 60);
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

let topBarInitialized = false;
let currentArtistAlbumsViewHandler = null;

function initLibraryTopBar() {
    if (topBarInitialized) return;
    topBarInitialized = true;

    window.addEventListener('libraryDataChanged', () => {
        // The Tools page shows no library data, and drawing it again would close the tool that caused the change
        // (an import, a tab saved from the web search walk). Settings is the same: redrawing it would close the open task
        // (Sync, after Done) back to the top level; the library view draws again when Settings is left
        if (isLibraryOpen() && activeView !== 'tools' && activeView !== 'settings') {
            // Draw the same view again where it was scrolled; a data change is not a navigation
            const body = document.getElementById('libraryModalContent');
            const scroll = body ? body.scrollTop : 0;
            Promise.resolve(renderLibraryModal()).finally(() => {
                const now = document.getElementById('libraryModalContent');
                if (now && scroll) now.scrollTop = scroll;
            });
        }
    });
}

let currentExploreTracklistToken = 0;
let currentExploreArtistToken = 0;

/**
 * Check if the library page can go back to a parent view
 */
let forwardHistory = [];

// Scroll offsets per library view, restored when navigating back or forward
const libraryScrollPositions = new Map();
let libraryScrollKey = null;
let restoreLibraryScroll = false;

function currentLibraryScrollKey() {
    return JSON.stringify([
        activeView, libraryBrowseMode, selectedArtist?.name || '', selectedAlbum?.title || selectedAlbum?.name || '',
        selectedFolderPath, selectedTuning?.key || ''
    ]);
}

export function captureCurrentLibraryState() {
    return {
        view: activeView,
        libraryBrowseMode,
        activeLibraryPane,
        selectedArtist,
        pinnedGroupSelected,
        selectedAlbum,
        selectedAlbumFilter,
        selectedFolderPath: [...selectedFolderPath],
        selectedTuning,
        searchSubView: searchSubView ? { ...searchSubView } : null
    };
}

export function pushLibraryNavigationState() {
    viewHistory.push(captureCurrentLibraryState());
    forwardHistory = [];
}

export function canGoBack() {
    if (searchSubView) return true;
    if (activeView === 'library') {
        if (libraryBrowseMode === 'tunings') return activeLibraryPane === 'songs';
        if (selectedFolderPath.length > 0) return true;
        if (selectedAlbum) return true;
        if (window.innerWidth < 1000) {
            if (activeLibraryPane === 'songs') return true;
        } else {
            if (selectedArtist) return true;
        }
    }
    return viewHistory.length > 0;
}

export function canGoForward() {
    return forwardHistory.length > 0;
}

export async function restoreLibraryState(state) {
    if (!state) return;
    activeView = state.view || 'library';
    libraryBrowseMode = state.libraryBrowseMode || 'artists';
    selectedArtist = state.selectedArtist || null;
    pinnedGroupSelected = state.pinnedGroupSelected !== undefined ? state.pinnedGroupSelected : (state.selectedArtist ? false : null);
    selectedAlbum = state.selectedAlbum || null;
    selectedAlbumFilter = state.selectedAlbumFilter || 'all';
    selectedFolderPath = state.selectedFolderPath ? [...state.selectedFolderPath] : [];
    selectedTuning = state.selectedTuning || null;
    searchSubView = state.searchSubView || null;
    await renderLibraryModal();
}

export async function handleForward() {
    if (forwardHistory.length === 0) return false;
    const currentState = captureCurrentLibraryState();
    const nextState = forwardHistory.pop();
    viewHistory.push(currentState);
    restoreLibraryScroll = true;
    await restoreLibraryState(nextState);
    return true;
}

/**
 * Unified back handler for library page (used by in-view back buttons & shortcuts)
 */
export async function handleBack() {
    if (!canGoBack()) return false;
    const currentState = captureCurrentLibraryState();
    const content = document.getElementById('libraryModalContent');
    restoreLibraryScroll = true;

    const executeBack = async () => {
        if (searchSubView && searchSubView.type === 'artist-albums') {
            if (searchSubView.fromLibrary && viewHistory.length > 0) {
                searchSubView = null;
                const prev = viewHistory.pop();
                activeView = prev.view || 'library';
                libraryBrowseMode = prev.libraryBrowseMode || 'artists';
                selectedArtist = prev.selectedArtist || null;
                pinnedGroupSelected = prev.selectedArtist ? false : null;
                selectedAlbum = prev.selectedAlbum || null;
                selectedAlbumFilter = prev.selectedAlbumFilter || 'all';
                selectedFolderPath = prev.selectedFolderPath || [];
                selectedTuning = prev.selectedTuning || null;
                await renderLibraryModal();
                return true;
            }
            searchSubView = null;
            const filterInput = document.querySelector('#libFilterInput');
            if (filterInput) filterInput.dispatchEvent(new Event('input'));
            else await renderLibraryModal();
            return true;
        }
        if (searchSubView && searchSubView.type === 'tracks' && searchSubView.parentArtistMbid) {
            const pMbid = searchSubView.parentArtistMbid;
            const pName = searchSubView.parentArtistName;
            const wasFromLibrary = searchSubView.parentFromLibrary;
            searchSubView = null;
            const filterResults = wasFromLibrary
                ? document.querySelector('#libraryModalContent')
                : (document.querySelector('#libFilteredSearchResults') || document.querySelector('#libraryModalContent'));
            if (filterResults && currentArtistAlbumsViewHandler) {
                await currentArtistAlbumsViewHandler(pMbid, pName, filterResults, libraryFilterQuery);
                return true;
            }
        }
        if (searchSubView && searchSubView.fromView === 'library') {
            searchSubView = null;
            if (viewHistory.length > 0) {
                const prev = viewHistory.pop();
                activeView = prev.view || 'library';
                libraryBrowseMode = prev.libraryBrowseMode || 'artists';
                selectedArtist = prev.selectedArtist || null;
                pinnedGroupSelected = prev.selectedArtist ? false : null;
                selectedAlbum = prev.selectedAlbum || null;
                selectedAlbumFilter = prev.selectedAlbumFilter || 'all';
                selectedFolderPath = prev.selectedFolderPath || [];
                selectedTuning = prev.selectedTuning || null;
                await renderLibraryModal();
                return true;
            } else {
                await renderLibraryModal();
                return true;
            }
        }
        if (activeView === 'library') {
            if (libraryBrowseMode === 'tunings') {
                if (activeLibraryPane === 'songs') {
                    activeLibraryPane = 'list';
                    await renderView();
                    return true;
                }
            }
            if (selectedFolderPath.length > 0) {
                const poppedFolder = selectedFolderPath.pop();
                resetCustomFolderViewState();
                selectedAlbum = (selectedFolderPath.length > 0 && selectedArtist?.albums)
                    ? (selectedArtist.albums.find(a => (a.folderPath || a.title) === selectedFolderPath.join('/')) || null)
                    : null;
                await renderView();
                if (poppedFolder) {
                    const card = Array.from(document.querySelectorAll('#libraryModalContent .album-card, #libraryModalContent .custom-folder-row')).find(el => el.dataset.albumTitle === poppedFolder || el.dataset.folderName === poppedFolder);
                    if (card) gamepadManager.restoreNavFocus(card);
                }
                return true;
            }
            if (selectedAlbum) {
                const prevAlbumTitle = currentState.selectedAlbum?.title || currentState.selectedAlbum?.name || '';
                selectedAlbum = null;
                selectedAlbumFilter = 'all';   // else Back leaves the carousel filtered and seems to do nothing
                await renderView();
                if (prevAlbumTitle) {
                    const card = Array.from(document.querySelectorAll('#libraryModalContent .album-card')).find(el => el.dataset.albumTitle === prevAlbumTitle);
                    if (card) gamepadManager.restoreNavFocus(card);
                }
                return true;
            }
            if (selectedArtist && (window.innerWidth >= 1000 || activeLibraryPane === 'songs')) {
                const prevArtistName = currentState.selectedArtist?.name || '';
                selectedArtist = null;
                selectedFolderPath = [];
                resetCustomFolderViewState();
                activeLibraryPane = 'list';
                await renderView();
                if (prevArtistName) {
                    const card = Array.from(document.querySelectorAll('#libraryModalContent .artist-card')).find(el => el.dataset.artistName === prevArtistName);
                    if (card) gamepadManager.restoreNavFocus(card);
                }
                return true;
            }
            if (viewHistory.length > 0) {
                const prev = viewHistory.pop();
                activeView = prev.view || 'library';
                libraryBrowseMode = prev.libraryBrowseMode || 'artists';
                activeLibraryPane = prev.activeLibraryPane || 'list';
                selectedArtist = prev.selectedArtist || null;
                pinnedGroupSelected = prev.selectedArtist ? false : null;
                selectedAlbum = prev.selectedAlbum || null;
                selectedAlbumFilter = prev.selectedAlbumFilter || 'all';
                selectedFolderPath = prev.selectedFolderPath || [];
                selectedTuning = prev.selectedTuning || null;
                searchSubView = prev.searchSubView || null;
                await renderLibraryModal();
                return true;
            }
            if (libraryBrowseMode === 'tunings') {
                libraryBrowseMode = 'artists';
                await renderView();
                return true;
            }
        } else if (activeView === 'recents' || activeView === 'openFile' || activeView === 'setlists' || activeView === 'tools' || activeView === 'settings') {
            if (viewHistory.length > 0) {
                const prev = viewHistory.pop();
                activeView = prev.view || 'library';
                selectedArtist = prev.selectedArtist || null;
                pinnedGroupSelected = prev.selectedArtist ? false : null;
                selectedAlbum = prev.selectedAlbum || null;
                searchSubView = prev.searchSubView || null;
                await renderLibraryModal();
                return true;
            } else {
                await switchView('library', false);
                return true;
            }
        }
        return false;
    };

    const didBack = await executeBack();
    restoreLibraryScroll = false;
    if (didBack) {
        forwardHistory.push(currentState);
        return true;
    }
    return false;
}

if (typeof window !== 'undefined') {
    window.__majesticLibraryBack = handleBack;
    window.__majesticLibraryForward = handleForward;
    window.__majesticLibraryCanGoBack = canGoBack;
    window.__majesticLibraryCanGoForward = canGoForward;
}

function updateBackBtnVisibility() {
    // Navigation is now handled by in-view back buttons and breadcrumbs
}

/**
 * Check if the library page is currently visible
 */
export function isLibraryOpen() {
    const page = document.getElementById('libraryPage');
    return page && page.style.display !== 'none';
}

export function getActiveLibraryView() {
    return activeView;
}

let libraryTouchBlurInitialized = false;

function blurActiveLibraryElement(page, onlyNonInputs = false) {
    const active = document.activeElement;
    if (!active || typeof active.blur !== 'function') return;
    if (page && (page.contains(active) || active.closest?.('.library-card, .library-row-card, .library-song-row, .library-track-row, .library-pinned-card, .tab-row, .library-page-view'))) {
        if (onlyNonInputs) {
            const isInput = active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT';
            if (isInput) return;
        }
        active.blur();
    }
}

function setupLibraryTouchListeners(page) {
    if (!page || libraryTouchBlurInitialized) return;
    libraryTouchBlurInitialized = true;

    let isTouchScrolling = false;

    page.addEventListener('touchstart', () => {
        isTouchScrolling = false;
    }, { passive: true });

    page.addEventListener('touchmove', () => {
        isTouchScrolling = true;
        blurActiveLibraryElement(page);
    }, { passive: true });

    page.addEventListener('touchend', () => {
        if (isTouchScrolling) {
            blurActiveLibraryElement(page);
            setTimeout(() => blurActiveLibraryElement(page), 50);
        } else {
            blurActiveLibraryElement(page, true);
            setTimeout(() => blurActiveLibraryElement(page, true), 50);
        }
        isTouchScrolling = false;
    }, { passive: true });

    page.addEventListener('touchcancel', () => {
        isTouchScrolling = false;
    }, { passive: true });
}

/**
 * Open the Tab Library Page
 */
export async function openLibraryModal(initialView = 'library') {
    // Web Jam guests only follow the host's tab
    if (document.documentElement.classList.contains('jam-web-guest')) return;
    if (!isLibraryOpen()) window.dispatchEvent(new CustomEvent('majestictab:reader-hidden'));
    // Leaving a tab keeps where you were in it, for Resume
    import('./gpProcessor/gpPlayer.js').then((m) => m.savePlaybackPosition(true)).catch(() => {});
    import('./main.js').then((m) => m.savePdfReadingPosition?.(true)).catch(() => {});
    import('./textProcessor/textHandler.js').then((m) => m.saveTextReadingPosition?.(true)).catch(() => {});
    // Going back to the library stops whatever song is playing
    pauseSynthPlayer();
    pauseRealAudio();
    pauseAudioFile();
    releaseMediaEntry();   // and nothing of it stays in Control Center or on the lock screen (a late pause event finds no entry to hold)
    initLibraryTopBar();
    markFolderLibraryStale();   // folder library: the tree is read again when the library opens
    // 'tunings' is the Tunings tab of the library view
    const wantTunings = initialView === 'tunings';
    if (wantTunings) {
        initialView = 'library';
        libraryBrowseMode = 'tunings';
        selectedArtist = null;
        selectedAlbum = null;
        selectedFolderPath = [];
        selectedTuning = null;
        activeLibraryPane = 'list';
    }
    if (initialView !== activeView) {
        viewHistory = [];
    }
    activeView = initialView;
    const isToolsSubroute = initialView === 'tools' && typeof window !== 'undefined' && (/^#\/?tools\/.+/i).test(window.location.hash);
    if (!isToolsSubroute) {
        updateUrl(wantTunings ? 'tunings' : initialView.toLowerCase(), null, false);
    }

    let page = document.getElementById('libraryPage');
    if (!page) {
        page = createLibraryPageElement();
    }
    setupLibraryTouchListeners(page);

    const mainContent = document.getElementById('mainContent');
    if (mainContent) mainContent.style.display = 'none';

    // Update top bar for Library Mode
    const globalAudio = document.getElementById('globalAudioControls');
    const audioSourcePill = document.getElementById('audioSourcePill');
    const navButtons = document.getElementById('navButtons');
    const brandText = document.getElementById('brand-text');
    const songBreadcrumb = document.getElementById('songBreadcrumb');

    if (globalAudio) globalAudio.style.display = 'none';
    if (audioSourcePill) audioSourcePill.style.display = 'none';
    if (navButtons) navButtons.style.display = 'none';
    if (songBreadcrumb) songBreadcrumb.style.display = 'none';
    if (brandText) brandText.style.display = '';

    const mobileDock = document.getElementById('mobilePlaybackDock');
    if (mobileDock) mobileDock.style.display = 'none';
    document.body.classList.add('library-view-active');
    closeAllReaderPanels();

    // Hide the fretboard in the library without clearing the saved open preference
    try {
        fretboardController?.setScoreAvailable(false);
    } catch (_) {}


    page.style.display = 'flex';
    await renderLibraryModal();
}

/**
 * Close the Tab Library Page and return to tab viewer if a file is loaded
 */
export function closeLibraryModal(force = false) {
    const page = document.getElementById('libraryPage');
    const currentOpen = getCurrentFile();

    if (force === true || currentOpen) {
        releaseEmbeddedTools(true);
        parkSettingsPage();
        if (page) page.style.display = 'none';
        // Drop the hidden library's DOM: covers still loading (or retrying 500s from the art server) are cancelled, and
        // nothing keeps requesting art while a tab is open. Opening the library renders it again.
        document.getElementById('libraryModalContent')?.replaceChildren();
        clearUrl();
        const mainContent = document.getElementById('mainContent');
        if (mainContent) mainContent.style.display = '';
        // Back to the open tab, not on the way to loading another (force): what Settings changed applies now
        if (force !== true && currentOpen) window.dispatchEvent(new CustomEvent('majestictab:reader-shown'));

        // Restore top bar for Song Mode
        const navButtons = document.getElementById('navButtons');
        const brandText = document.getElementById('brand-text');
        const songBreadcrumb = document.getElementById('songBreadcrumb');
        const songTitleEl = document.getElementById('topBarSongTitle');

        // The library hid the fretboard; coming back to a Guitar Pro song brings it back
        try {
            if (currentOpen && fretboardController?.currentApi?.score && scoreOptionsState.isAvailable) fretboardController.setScoreAvailable(true);
        } catch (_) {}

        if (currentOpen) {
            if (brandText) brandText.style.display = 'none';
            if (songBreadcrumb) songBreadcrumb.style.display = 'inline-flex';
            if (songTitleEl) {
                const displayName = currentOpen.songTitle || currentOpen.librarySongTitle || (currentOpen.name ? currentOpen.name.replace(/\.[^/.]+$/, '') : '');
                songTitleEl.textContent = displayName;
                songTitleEl.title = displayName || currentOpen.name || '';
                const songTitleBtn = document.getElementById('topBarSongTitleBtn');
                if (songTitleBtn) {
                    if (scoreOptionsState.isAvailable) {
                        songTitleBtn.title = displayName ? `${displayName} - Notation Options` : 'Notation Options';
                    } else {
                        songTitleBtn.title = displayName || '';
                    }
                }
            }
        } else {
            if (brandText) brandText.style.display = 'inline-flex';
            if (songBreadcrumb) songBreadcrumb.style.display = 'none';
        }

        document.body.classList.remove('library-view-active');

        if (navButtons && currentOpen) {
            navButtons.style.display = 'flex';
        }

        updateGlobalAudioControls();
    }
}

/**
 * Shows an artist's pane, on a small screen too, filtered to the album through the album carousel. A custom folder opens
 * as a folder instead. No artist leaves the artist list.
 */
async function showInArtistPane(artist, album) {
    activeView = 'library';
    libraryBrowseMode = 'artists';
    // Leave the global search, any catalog sub-view and the Pinned or Recents group behind
    libraryFilterQuery = '';
    searchSubView = null;
    selectedTuning = null;
    pinnedGroupSelected = false;
    selectedArtist = artist;
    selectedAlbum = album;
    selectedAlbumFilter = album && !artist.isCustom ? album.title : 'all';
    // Only custom folders nest: an album title may itself contain "/"
    selectedFolderPath = album && artist.isCustom ? (album.folderPath || album.title).split('/') : [];
    activeLibraryPane = artist ? 'songs' : 'list';
    await renderLibraryModal();
    // The chosen cover may be off the side of the carousel
    const shelf = document.querySelector('#libraryModalContent .discography-shelf');
    const cover = shelf?.querySelector('.shelf-item.active');
    if (cover) shelf.scrollLeft += cover.getBoundingClientRect().left - shelf.getBoundingClientRect().left - (shelf.clientWidth - cover.offsetWidth) / 2;
}

/** The library's artist and album for a catalog or reader album, matched by MusicBrainz id or name; either may be null. */
async function findLibraryAlbum(artistName, albumTitle, { artistMbid = null, albumMbid = null } = {}) {
    const same = (a, b) => cleanTrackTitleForMatching(a) === cleanTrackTitleForMatching(b);
    const artists = (await getLibraryHierarchy()).artists || [];
    const artist = artists.find(a => (artistMbid && a.artistMbid === artistMbid) || same(a.name, artistName)) || null;
    const album = (artist?.albums || []).find(al => (albumMbid && al.albumMbid === albumMbid) || same(al.title || al.name, albumTitle)) || null;
    return { artist, album };
}

/** Search's "Show in library": opens the artist, album or folder that holds the song, scrolls to its row and marks it for a moment. */
async function showSongInLibrary(songId) {
    const holds = (list) => (list || []).some(s => s.id === songId);
    const artists = (await getLibraryHierarchy()).artists || [];
    const artist = artists.find(a => holds(a.songs) || (a.albums || []).some(al => holds(al.songs)));
    if (!artist) { showToast('Could not find that song in your library.', 'warning'); return; }
    const album = (artist.albums || []).find(al => holds(al.songs)) || null;
    pushLibraryNavigationState();
    updateUrl('library');
    await showInArtistPane(artist, album);
    const row = document.querySelector(`#libraryPage .library-song-row[data-song-id="${CSS.escape(songId)}"]`);
    if (!row) return;
    const wrap = row.closest('.library-song-rowwrap');
    wrap.scrollIntoView({ block: 'center' });   // the row itself has no box on a phone
    row.focus({ preventScroll: true });
    wrap.classList.add('is-shown');
    setTimeout(() => wrap.classList.remove('is-shown'), 2000);
}

/**
 * Navigate directly to an album inside the library
 */
export async function navigateToAlbumInLibrary(artistName, albumTitle) {
    await openLibraryModal('library');
    const { artist, album } = await findLibraryAlbum(artistName, albumTitle);
    await showInArtistPane(artist, album);
}

/** The library song for a catalog or reader song (matched by artist and title), or null when the library has none. */
async function findLibrarySong(songItem) {
    if (songItem.albumTracks) {
        // one of two tracks with the same title: asked afresh each time, as the library may have gained the other
        const songs = (await folderLibrarySongs()) ?? [];
        return assignRepeatedTracks(songItem.albumTracks, songs, songItem).get(songItem.albumTracks[songItem.trackIndex]) || null;
    }
    const title = cleanTrackTitleForMatching(songItem.title || '');
    const artist = cleanTrackTitleForMatching(songItem.artist || '');
    const hierarchy = await getLibraryHierarchy();
    for (const art of hierarchy.artists || []) {
        if (cleanTrackTitleForMatching(art.name) !== artist) continue;
        const songs = [...(art.songs || []), ...(art.albums || []).flatMap((alb) => alb.songs || [])];
        const hit = songs.find((s) => cleanTrackTitleForMatching(s.title) === title);
        if (hit) return hit;
    }
    return null;
}

/**
 * A song known only by title and artist (from the reader) with what the catalog says of it: album, ids, track, length, year.
 * An answer for another title or artist is left out, and with no answer the song is added as it came.
 */
async function withCatalogDetails(songItem) {
    if (songItem.album || songItem.recordingMbid || songItem.id || !songItem.title || !songItem.artist) return songItem;
    try {
        const found = await lookupMusicBrainzByIds({ title: songItem.title, artist: songItem.artist }, { allowTextFallback: true });
        if (!found || matchKey(found.title) !== matchKey(songItem.title) || matchKey(found.artist) !== matchKey(songItem.artist)) return songItem;
        return { ...found, title: songItem.title, artist: songItem.artist };
    } catch (err) {
        console.warn('[Library] No catalog details for the song:', err);
        return songItem;
    }
}

/** The library song for a catalog song, made when the library has none (a song with no tab yet is its folder with song.json). */
async function ensureLibrarySong(songItem) {
    const existing = await findLibrarySong(songItem);
    if (existing) return existing;
    songItem = await withCatalogDetails(songItem);
    const title = songItem.title || '';
    const { songMetaOf } = await import('./folderLibraryAdd.js');
    const out = await getFolderLibrary()?.addMusic({ song: songMetaOf(songItem, { recordingMbid: songItem.recordingMbid || songItem.id || null, newFolder: Boolean(songItem.albumTracks) }) });
    if (!out?.ok) { showToast(`Could not add "${title}" to the library`, 'error'); return null; }
    window.dispatchEvent(new CustomEvent('libraryDataChanged'));
    return folderLibrarySong(out.path);
}

/**
 * "Add tab" for a song by its title and artist: a catalog result, an album's track or the song being played. A song the library has opens
 * the Add tab dialog on it. A song it does not have opens the same dialog, and the song is made only at the first step that needs it
 * (the dialog's "Add without a tab" keeps it with none), so closing the dialog first adds nothing.
 */
export async function openAddTabForSong(songItem) {
    if (!songItem) return;
    // The caller may know which library song it is, which two songs of one title need
    const existing = (songItem.librarySongId && folderLibrarySong(songItem.librarySongId)) || await findLibrarySong(songItem);
    if (existing) {
        openSongTabFinder({ song: existing, addText: () => addTextTabToSong(existing.id) });
        return;
    }
    const ensure = () => ensureLibrarySong(songItem);
    openSongTabFinder({
        song: { title: songItem.title || '', artist: songItem.artist || '', album: songItem.album || '' },
        ensureSong: ensure,
        addText: () => addTextTabToSong(ensure),
        addWithoutTab: async () => {
            const made = await ensure();
            if (!made) return;
            showToast(`Added "${songItem.title}" to library`, 'success');
            await navigateToAlbumInLibrary(made.artist || songItem.artist, made.album || songItem.album || '');
        }
    });
}

/**
 * "Add tabs" on an album whose songs are all in the library: the Add tab dialog for each song without a tab, one after another.
 * The dialog shows "Song n of N" and has Previous and Skip, like the Bulk search walkthrough. A tab added moves on to the next
 * song; Skip moves on without one; closing the dialog ends the walk. After the last song the walk is over. With addAlbum, the dialog
 * also offers to add the album's songs to the library and add tabs later.
 */
export function openAddTabsWalk(songItems, anchor, { addAlbum = null } = {}) {
    const songs = (songItems || []).filter(Boolean);
    if (!songs.length) return;
    let added = 0;
    const show = async (index) => {
        if (index < 0 || index >= songs.length) return;
        const existing = await findLibrarySong(songs[index]);
        // A song the library does not have yet is made only when a tab is added to it (or by addAlbum)
        const ensure = () => ensureLibrarySong(songs[index]);
        openSongTabFinder({
            song: existing || { title: songs[index].title || '', artist: songs[index].artist || '', album: songs[index].album || '' },
            anchor,
            ...(existing ? { addText: () => addTextTabToSong(existing.id) } : { ensureSong: ensure, addText: () => addTextTabToSong(ensure) }),
            walk: {
                addAlbum,
                index,
                total: songs.length,
                added,
                onPrevious: () => show(index - 1),
                onSkip: () => show(index + 1),
                onAdded: () => { added++; show(index + 1); }
            }
        });
    };
    return show(0);
}

/**
 * Adds an album to the library and opens a web search for the first track still without a tab
 */
/** An album's tracks without the video and vinyl media and the instrumental bonus discs: the ones the library takes. */
function cleanAlbumTracks(tracks) {
    const hasCd = (tracks || []).some(t => !isDvdOrBlurayMedium(t) && !isVinylOrTapeMedium(t));
    return markRepeatedTitles(filterInstrumentalBonusDiscs((tracks || []).filter(t => !isDvdOrBlurayMedium(t) && !(hasCd && isVinylOrTapeMedium(t)))));
}

/** One track of an album as the song item "Add tab" takes. */
function albumTrackSongItem(albumData, track, songId = null) {
    const listed = cleanAlbumTracks(albumData.tracks);
    return {
        ...(track.repeatedTitle && listed.includes(track) ? { albumTracks: listed, trackIndex: listed.indexOf(track) } : {}),
        id: songId,
        title: track.title,
        artist: albumData.artist,
        artistMbid: albumData.artistMbid,
        album: albumData.title,
        albumMbid: albumData.releaseGroupId || albumData.releaseId || null,
        year: albumData.year,
        length: track.length || null,
        trackNumber: track.trackNumber,
        mediumNumber: track.mediumNumber || 1,
        mediumTitle: track.mediumTitle || null,
        mediumFormat: track.mediumFormat || null,
        recordingMbid: track.recordingMbid,
        coverUrl: albumData.coverUrl || track.coverUrl || null
    };
}

/**
 * "Add tabs" on an album in search results: the Add tab dialog for each of its songs without a tab, with "Add album without tabs"
 * as the way to add the album and find tabs later. Nothing reaches the library until one of those is chosen.
 */
async function openAddTabsForAlbum(albumItem, btnEl) {
    let albumData = null;
    try {
        albumData = await getAlbumTracks(albumItem.id, { priority: true });
    } catch (e) {
        console.warn('Failed to fetch album tracks from MusicBrainz:', e);
    }
    const tracks = cleanAlbumTracks(albumData?.tracks);
    if (!albumData || !tracks.length) {
        showToast(`No tracklist available for "${albumItem.title}"`, 'warning');
        return;
    }
    const items = [];
    for (const t of tracks) {
        const item = albumTrackSongItem(albumData, t);
        const existing = await findLibrarySong(item);
        if (!existing) items.push(item);
        else if (!songHasTabs(existing)) items.push({ ...item, id: existing.id });
    }
    if (!items.length) {
        await navigateToAlbumInLibrary(albumData.artist || albumItem.artist, albumData.title || albumItem.title);
        return;
    }
    openAddTabsWalk(items, btnEl, {
        addAlbum: () => handleAddAlbumBatch(albumItem, btnEl, { addOnly: true, navigate: true })
    });
}

// Albums being added, and albums added, from search results. Results repaint as searches answer, which replaces the
// buttons, so the button's state is kept here and drawn again by albumAddButton.
const albumsAdding = new Set();
const albumsAdded = new Set();

const ADDING_LOADER = '<span class="mt-loader" aria-hidden="true"><i></i><i></i><i></i></span>';

function setAlbumButtonBusy(btnEl, label) {
    // Hold the width so the row does not shift when the label changes
    if (!btnEl.style.minWidth) btnEl.style.minWidth = `${btnEl.offsetWidth}px`;
    btnEl.disabled = true;
    btnEl.setAttribute('aria-busy', 'true');
    btnEl.innerHTML = label ? `${ADDING_LOADER}<span class="ms-2">${label}</span>` : ADDING_LOADER;
}

function setAlbumButtonIdle(btnEl, label) {
    btnEl.disabled = false;
    btnEl.removeAttribute('aria-busy');
    btnEl.textContent = label;
}

/**
 * Run a button's action with the button showing it is working from the moment of the click (the loader and a label, width held),
 * and put the button back as it was when the action ends. For actions that wait on the library or the network before anything
 * else on screen changes. An icon-only button passes no label and shows the loader alone.
 */
async function withButtonBusy(btnEl, label, action) {
    if (!btnEl || btnEl.disabled) return action();
    const idle = btnEl.innerHTML;
    setAlbumButtonBusy(btnEl, label);
    try {
        return await action();
    } finally {
        if (btnEl.isConnected) {
            btnEl.style.minWidth = '';
            btnEl.disabled = false;
            btnEl.removeAttribute('aria-busy');
            btnEl.innerHTML = idle;
        }
    }
}

/** The Add album control of a search result, in the state this album is in. */
function albumAddButton(alb, attrs) {
    if (albumsAdded.has(alb.id)) return '<span class="text-muted small flex-shrink-0 ms-2">In library</span>';
    const busy = albumsAdding.has(alb.id);
    return `<button type="button" class="btn btn-sm lib-ghost-action catalog-album-batch-btn flex-shrink-0 ms-2" ${attrs}${busy ? ` disabled aria-busy="true"` : ' aria-label="Add tabs for this album"'}>${busy ? `${ADDING_LOADER}<span class="ms-2">Adding…</span>` : 'Add tabs'}</button>`;
}

export async function handleAddAlbumBatch(albumItem, btnEl, { addOnly = false, navigate = false } = {}) {
    if (!albumItem) return;
    const albumTitle = albumItem.title || albumItem.name || '';
    const artistName = albumItem.artist || albumItem.artistName || '';
    const albumKey = albumItem.id || albumItem.releaseGroupMbid || albumItem.albumMbid || '';

    // Show it is working before anything is awaited
    if (albumKey) albumsAdding.add(albumKey);
    if (btnEl) setAlbumButtonBusy(btnEl, addOnly ? 'Adding…' : 'Preparing…');

    try {
        const hierarchy = await getLibraryHierarchy();
        let artistObj = (hierarchy.artists || []).find(a => cleanTrackTitleForMatching(a.name) === cleanTrackTitleForMatching(artistName));
        let albumObj = artistObj?.albums?.find(al => cleanTrackTitleForMatching(al.title || al.name) === cleanTrackTitleForMatching(albumTitle));

        // Fetch the tracks and add the album. Adding only also completes an album the library has part of
        if (!albumObj || addOnly) {
            let albumData = null;
            const releaseGroupMbid = albumItem.id || albumItem.releaseGroupMbid || albumItem.albumMbid;
            if (releaseGroupMbid) {
                try {
                    albumData = await getAlbumTracks(releaseGroupMbid, { priority: true });
                } catch (e) {
                    console.warn('[Batch Assistant] Failed to fetch album tracks from MusicBrainz:', e);
                }
            }
            let tracks = albumData?.tracks || [];
            if (addOnly) {
                if (!tracks.length) {
                    showToast(`No tracklist available for "${albumTitle}"`, 'warning');
                    if (btnEl) setAlbumButtonIdle(btnEl, 'Add tabs');
                    return;
                }
                // Songs the library already has, on this album or elsewhere, are left as they are
                const missing = [];
                for (const t of cleanAlbumTracks(tracks)) {
                    if (!await findLibrarySong(albumTrackSongItem(albumData, t))) missing.push(t);
                }
                tracks = missing;
            }
            await addAlbumToLibrary({
                title: albumTitle,
                artist: artistName,
                artistMbid: albumData?.artistMbid || albumItem.artistMbid || null,
                releaseGroupId: releaseGroupMbid || albumData?.releaseGroupId || '',
                releaseId: albumData?.releaseId || null,
                year: albumData?.year || albumItem.year || null,
                coverUrl: albumData?.coverUrl || albumItem.coverUrl || null
            }, tracks);
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
            const updatedHierarchy = await getLibraryHierarchy();
            artistObj = (updatedHierarchy.artists || []).find(a => cleanTrackTitleForMatching(a.name) === cleanTrackTitleForMatching(artistName));
            albumObj = artistObj?.albums?.find(al => cleanTrackTitleForMatching(al.title || al.name) === cleanTrackTitleForMatching(albumTitle));
        }

        if (addOnly) {
            showToast(`Added "${albumTitle}" to library`, 'success');
            if (albumKey) albumsAdded.add(albumKey);
            if (btnEl) {
                btnEl.removeAttribute('aria-busy');
                btnEl.textContent = 'In library';
                btnEl.disabled = true;
            }
            if (navigate) await navigateToAlbumInLibrary(artistObj?.name || artistName, albumObj?.title || albumTitle);
            return;
        }

        const albumTracks = albumObj?.songs || [];
        if (albumTracks.length === 0) {
            showToast(`No tracks found for album "${albumTitle}"`, 'warning');
            if (btnEl) setAlbumButtonIdle(btnEl, 'Add tabs');
            return;
        }

        const queue = albumTracks.map((track, idx) => {
            let hasTab = songHasTabs(track);
            let alreadyInLib = false;
            let fileName = track.tabOptions?.[0]?.name || null;

            if (hasTab) alreadyInLib = true;

            return {
                trackNumber: track.trackNumber || (idx + 1),
                title: track.title,
                artist: artistName,
                songId: track.id,
                acquired: Boolean(hasTab),
                alreadyInLibrary: Boolean(alreadyInLib),
                fileName
            };
        });

        const unacquiredCount = queue.filter(t => !t.acquired).length;
        if (unacquiredCount === 0) {
            showToast(`All ${queue.length} tracks already in library with tabs`, 'info');
            await navigateToAlbumInLibrary(artistName, albumTitle);
            return;
        }

        if (!isNative() && !defaultSourceFetches()) {
            showToast(BULK_SEARCH_NEEDS_APP, 'warning');
            await navigateToAlbumInLibrary(artistName, albumTitle);
            return;
        }

        await openBulkSearch(albumTitle, queue.filter(t => !t.acquired).map(t => t.songId));
    } catch (err) {
        console.error('[Batch Assistant] Error preparing batch download:', err);
        showToast('Error preparing album batch download', 'error');
        if (btnEl) setAlbumButtonIdle(btnEl, 'Add tabs');
    } finally {
        albumsAdding.delete(albumKey);
    }
}

const BULK_SEARCH_NEEDS_APP = 'Bulk tab search needs the MajesticTab desktop or mobile app, or a service as the default search provider (Settings, Web search). On the web, you can add songs individually or drop tab files.';

/** An artist's or album's Bulk tab search or Bulk audio search: that page, listing only their songs. */
async function openBulkSearch(label, songIds, { mode = 'tabs' } = {}) {
    (await import('./bulkFill/missingTabsTool.js')).showMissingTabsOf(label, songIds, { mode });
    (await import('./utils/toolsPage.js')).openToolOnNextRender(mode === 'audio' ? 'missingaudio' : 'missingtabs');
    await goLibraryTab('tools');
}

// Expose closeLibraryModal on window for automation/tests
if (typeof window !== 'undefined') {
    window.closeLibraryModal = closeLibraryModal;
    // Back, forward and the gamepad menu button go back to the open song from the library
    window.returnToOpenSong = () => {
        if (!getCurrentFile()) return false;
        closeLibraryModal(false);
        return true;
    };
    window.openLibraryModal = openLibraryModal;
}

/**
 * Create DOM element for Library Page if needed
 */
function createLibraryPageElement() {
    let page = document.getElementById('libraryPage');
    if (!page) {
        page = document.createElement('div');
        page.id = 'libraryPage';
        page.className = 'library-page-view';
        const mainContent = document.getElementById('mainContent');
        if (mainContent && mainContent.parentNode) {
            mainContent.parentNode.insertBefore(page, mainContent);
        } else {
            document.body.appendChild(page);
        }
    }
    setupLibraryTouchListeners(page);
    return page;
}

/**
 * Main render function for Tab Library Page
 */
export async function renderLibraryModal({ keepScroll = false } = {}) {
    initLibraryTopBar();
    const page = document.getElementById('libraryPage') || createLibraryPageElement();
    if (!page) return;
    if (!page.dataset.tabNavBound) {
        page.dataset.tabNavBound = '1';
        page.addEventListener('click', (e) => {
            const tab = e.target.closest('[data-lib-tab]');
            if (tab) goLibraryTab(tab.dataset.libTab);
        });
    }

    updateBackBtnVisibility();

    // Ensure content container is present
    let content = document.getElementById('libraryModalContent');
    if (!content) {
        content = document.createElement('div');
        content.className = 'library-page-body';
        content.id = 'libraryModalContent';
        page.appendChild(content);
    }

    await renderView({ keepScroll });
    syncWebCtaBanner(page);
}

export async function switchLibraryView(view, pushHistory = true) {
    await switchView(view, pushHistory);
}

async function switchView(view, pushHistory = true) {
    if (pushHistory && activeView !== view) {
        pushLibraryNavigationState();
    }
    activeView = view;
    activeLibraryPane = 'list';
    const isToolsSubroute = view === 'tools' && typeof window !== 'undefined' && (/^#\/?tools\/.+/i).test(window.location.hash);
    if (pushHistory && !isToolsSubroute) {
        updateUrl(view.toLowerCase());
    }
    await renderLibraryModal();
}

function clearCardInteractionState(card) {
    if (!card) return;
    card.style.boxShadow = 'none';
    card.style.transform = 'none';
    card.blur();
}

// Renders load data before they draw, so two can overlap (Setlists, then Library at once): the one that finishes last draws. A render that finishes
// after a newer one has finished drew over it, so the current destination is drawn again. Nothing waits on another render (a render that triggers
// one cannot wait on itself).
let renderSeq = 0, lastFinishedRender = 0;
async function renderView(opts = {}) {
    const mine = ++renderSeq;
    try { await renderViewOnce(opts); } finally {
        if (mine < lastFinishedRender) renderView({ keepScroll: true }).catch((err) => console.warn('[library] redraw failed', err));
        else lastFinishedRender = mine;
    }
}

async function renderViewOnce({ keepScroll = false } = {}) {
    const content = document.getElementById('libraryModalContent');
    if (!content) return;
    const restoring = restoreLibraryScroll;
    restoreLibraryScroll = false;
    const nextKey = currentLibraryScrollKey();
    if (libraryScrollKey !== null && libraryScrollKey !== nextKey) {
        libraryScrollPositions.set(libraryScrollKey, content.scrollTop);
    }
    libraryScrollKey = nextKey;
    const savedScroll = keepScroll ? content.scrollTop : (restoring ? libraryScrollPositions.get(nextKey) : 0);
    if (!keepScroll) content.scrollTop = 0;
    blurActiveLibraryElement(content);
    syncLibraryBottomNav();
    try {
        await renderViewContent(content, { keepScroll });
        syncNativeSearch();
        syncWebCtaBanner();
    } finally {
        if (savedScroll) content.scrollTop = savedScroll;
    }
}

async function renderViewContent(content, { keepScroll = false } = {}) {
    if (activeView !== 'tools') { releaseEmbeddedTools(); forgetResume(); }
    // Settings is a view like Tools. Its page is built once and moved in here, so it is parked before anything else draws
    parkSettingsPage();
    if (activeView === 'settings') {
        mountSettingsPage(content);
        return;
    }
    // A browser without its library flag (libraryHere.js): the Library destination is Open a file, and Setlists is not there
    if (!libraryHere() && ['library', 'recents', 'setlists', 'openFile'].includes(activeView)) {
        activeView = 'library';
        renderOpenFileView(content, { onBack: null });
        return;
    }
    if (activeView === 'library') {
        await renderLibraryBrowseView(content, { keepScroll, keepSongsScroll: keepScroll });
    } else if (activeView === 'recents') {
        // Recents is a group in the library list now; the old route opens it there
        activeView = 'library';
        libraryBrowseMode = 'artists';
        pinnedGroupSelected = 'recents';
        activeLibraryPane = 'songs';
        await renderLibraryBrowseView(content);
    } else if (activeView === 'tools') {
        renderToolsView(content);
    } else if (activeView === 'setlists') {
        await renderSetlistsView(content, { onBack: () => switchView('library') });
    } else if (activeView === 'openFile') {
        renderOpenFileView(content, {
            onBack: () => switchView('library'),
        });
    }
}

function renderMiniBarRulerHtml(currentBar, totalBars) {
    const total = Math.max(1, Number(totalBars) || 32);
    const cur = Math.max(1, Math.min(Number(currentBar) || 1, total));
    const ratio = Math.max(0, Math.min(1, (cur - 0.5) / total));
    const pct = (ratio * 100).toFixed(1);
    const W = 1000;
    const H = 28;
    let ticks = '';
    for (let i = 0; i < total; i++) {
        const x = (((i + 0.5) / total) * W).toFixed(1);
        const maj = i === 0 || (i + 1) % 10 === 0;
        ticks += `<line x1="${x}" x2="${x}" y1="${maj ? 10 : 17}" y2="28"/>`;
    }
    return `
    <div class="ruler mini" data-ruler aria-hidden="true">
      <div class="fill-clip"><div class="fill" style="transform: scaleX(${ratio});"></div></div>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${ticks}</svg>
      <div class="head" style="left: ${pct}%;"></div>
    </div>`;
}

// The first read of a library (folderLibrary.js) says how far it is. The page lists the songs read so far with a line above them, counts up in place,
// and draws again as songs come in (not while the search box is in use) and once more when the read is complete (pins and the rest are in by then).
const libraryReadingProgress = () => { const lib = getFolderLibrary(); return lib?.enabled ? lib.readingProgress?.() ?? null : null; };
const readingPct = (p) => (p.total ? Math.min(100, Math.floor((p.current / p.total) * 100)) : 0);
const readingPhaseLabel = (p) => (p?.scanPhase === 'hashing' ? 'Reading scores…' : p?.scanPhase === 'fetching' ? (p.unit === 'bytes' ? 'Getting large files…' : 'Getting your library…') : 'Indexing your library…');
const readingCountsText = (p) => {
    if (!p?.total) return p?.listed ? `${p.listed.toLocaleString()} files found` : '';
    if (p.scanPhase === 'fetching' && p.unit === 'bytes') return `${Math.floor(p.current / 1e6).toLocaleString()} of ${Math.ceil(p.total / 1e6).toLocaleString()} MB`;
    return `${p.current.toLocaleString()} of ${p.total.toLocaleString()} ${p.scanPhase === 'hashing' ? 'scores' : p.scanPhase === 'fetching' ? 'files' : 'songs'}`;
};

function readingTabSystemSvg(x0, y0, width, notes) {
    const gap = 5.5, x1 = x0 + width, mid = x0 + width / 2, h = 5 * gap;
    const strings = Array.from({ length: 6 }, (_, i) => `<line class="lib-tab-staff" x1="${x0}" x2="${x1}" y1="${y0 + i * gap}" y2="${y0 + i * gap}"/>`).join('');
    const bars = [x0, mid, x1].map((x) => `<line class="lib-tab-bar" x1="${x}" x2="${x}" y1="${y0}" y2="${y0 + h}"/>`).join('');
    const marks = notes.map(([frac, str, accent]) => {
        const nx = x0 + frac * width, ny = y0 + str * gap;
        return `<line class="lib-tab-note${accent ? ' is-accent' : ''}" x1="${nx - 2.5}" x2="${nx + 2.5}" y1="${ny}" y2="${ny}"/>`;
    }).join('');
    return strings + bars + marks;
}

function readingBookPageSvg(side, titleWidth, topNotes, botNotes) {
    const x0 = side === 'left' ? -108 : 0;
    const tx = side === 'left' ? -94 : 14;
    return `<rect class="lib-book-page" x="${x0}" y="40" width="108" height="120" rx="2"/>`
        + `<line class="lib-tab-title" x1="${tx}" x2="${tx + titleWidth}" y1="54" y2="54"/>`
        + readingTabSystemSvg(tx, 70, 80, topNotes)
        + readingTabSystemSvg(tx, 114, 80, botNotes);
}

function readingBookSvg() {
    const aLeft = readingBookPageSvg('left', 48, [[0.14, 1], [0.28, 2], [0.4, 3, true], [0.64, 0], [0.78, 2], [0.88, 1]], [[0.16, 4], [0.3, 3], [0.42, 2], [0.66, 1], [0.82, 0, true]]);
    const aRight = readingBookPageSvg('right', 54, [[0.15, 0], [0.3, 1], [0.44, 2], [0.65, 3, true], [0.84, 4]], [[0.18, 2], [0.34, 1], [0.62, 0], [0.76, 1], [0.88, 2]]);
    const bLeft = readingBookPageSvg('left', 38, [[0.12, 0], [0.26, 0], [0.4, 1, true], [0.62, 2], [0.76, 3], [0.88, 4]], [[0.15, 2, true], [0.32, 3], [0.6, 4], [0.74, 2], [0.86, 1]]);
    const bRight = readingBookPageSvg('right', 44, [[0.14, 3], [0.3, 4], [0.42, 2], [0.64, 1], [0.8, 0, true]], [[0.16, 1], [0.32, 0], [0.44, 1], [0.66, 2, true], [0.84, 3]]);
    return `<svg viewBox="0 0 300 190" aria-hidden="true">
      <rect class="lib-book-cover" x="34" y="34" width="232" height="132" rx="6"/>
      <g transform="translate(150, 0)">
        <g class="lib-spread-a-left">${aLeft}</g>
        <g class="lib-spread-b-left">${bLeft}</g>
        <g class="lib-spread-a-right">${aRight}</g>
        <g class="lib-spread-b-right">${bRight}</g>
        <g class="lib-turn-right-a">${aRight}</g>
        <g class="lib-turn-left-b">${bLeft}</g>
        <g class="lib-turn-right-b">${bRight}</g>
        <g class="lib-turn-left-a">${aLeft}</g>
      </g>
      <line class="lib-book-scan" x1="48" x2="48" y1="44" y2="156"/>
      <line class="lib-book-spine" x1="150" x2="150" y1="36" y2="164"/>
      <polygon class="lib-book-bookmark" points="145,160 155,160 155,180 150,174 145,180"/>
    </svg>`;
}

function readingHeroHtml(p) {
    const indet = !p.total;
    const pct = readingPct(p);
    const detail = readingCountsText(p);
    return `<div class="lib-reading-hero" id="libReadingHero" role="status">
      <div class="lib-book-stage">${readingBookSvg()}</div>
      <div class="lib-reading-pct${indet ? ' is-scanning' : ''}" id="libReadingPct">${indet ? 'Scanning library…' : `${pct}%`}</div>
      <p class="lib-reading-phase" id="libReadingPhase"${indet ? ' hidden' : ''}>${readingPhaseLabel(p)}</p>
      <p class="lib-reading-detail" id="libReadingDetail"${detail ? '' : ' hidden'}>${detail}</p>
      <div class="lib-reading-bar">
        <div class="task-progress-track${indet ? ' is-indeterminate' : ''}" id="libReadingTrack" role="progressbar" aria-valuemin="0" aria-valuemax="100"${indet ? '' : ` aria-valuenow="${pct}"`}>
          <div class="task-progress-fill" id="libReadingFill" style="${indet ? '' : `transform: scaleX(${pct / 100})`}"></div>
        </div>
      </div>
    </div>`;
}

function readingBannerHtml(p) {
    const indet = !p.total;
    const pct = readingPct(p);
    const detail = readingCountsText(p);
    return `<div class="lib-reading-banner" id="libReadingBanner" role="status">
      <div class="lib-reading-banner-top">
        <svg class="lib-reading-banner-icon" viewBox="0 0 24 24" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="2" fill="none" stroke="var(--ink2)" stroke-width="1.8"/>
          <line x1="12" y1="4" x2="12" y2="20" stroke="var(--ink2)" stroke-width="1.6"/>
          <circle cx="12" cy="12" r="2.2" fill="var(--action)"/>
        </svg>
        <div class="lib-reading-banner-meta">
          <div>
            <div class="lib-reading-banner-title" id="libReadingTitle">${indet ? 'Scanning library…' : readingPhaseLabel(p)}</div>
            <div class="lib-reading-banner-count" id="libReadingCount"${detail ? '' : ' hidden'}>${detail}</div>
          </div>
          <div class="lib-reading-banner-pct" id="libReadingBannerPct"${indet ? ' hidden' : ''}>${indet ? '' : `${pct}%`}</div>
        </div>
      </div>
      <div class="task-progress-track${indet ? ' is-indeterminate' : ''}" id="libReadingTrack" role="progressbar" aria-valuemin="0" aria-valuemax="100"${indet ? '' : ` aria-valuenow="${pct}"`}>
        <div class="task-progress-fill" id="libReadingFill" style="${indet ? '' : `transform: scaleX(${pct / 100})`}"></div>
      </div>
    </div>`;
}

function updateReadingProgressUi(p) {
    const indet = !p.total;
    const pct = readingPct(p);
    const detail = readingCountsText(p);
    const pctEl = document.getElementById('libReadingPct');
    const phaseEl = document.getElementById('libReadingPhase');
    const detailEl = document.getElementById('libReadingDetail');
    const titleEl = document.getElementById('libReadingTitle');
    const countEl = document.getElementById('libReadingCount');
    const bannerPctEl = document.getElementById('libReadingBannerPct');
    const track = document.getElementById('libReadingTrack');
    const fill = document.getElementById('libReadingFill');

    if (pctEl) {
        pctEl.classList.toggle('is-scanning', indet);
        pctEl.textContent = indet ? 'Scanning library…' : `${pct}%`;
    }
    if (phaseEl) {
        phaseEl.hidden = indet;
        if (!indet) phaseEl.textContent = readingPhaseLabel(p);
    }
    if (detailEl) {
        detailEl.hidden = !detail;
        detailEl.textContent = detail;
    }
    if (titleEl) titleEl.textContent = indet ? 'Scanning library…' : readingPhaseLabel(p);
    if (countEl) {
        countEl.hidden = !detail;
        countEl.textContent = detail;
    }
    if (bannerPctEl) {
        bannerPctEl.hidden = indet;
        if (!indet) bannerPctEl.textContent = `${pct}%`;
    }
    if (track) {
        track.classList.toggle('is-indeterminate', indet);
        if (indet) track.removeAttribute('aria-valuenow');
        else track.setAttribute('aria-valuenow', String(pct));
    }
    if (fill) fill.style.transform = indet ? '' : `scaleX(${pct / 100})`;
}

let libraryShownPartial = false, readingRedrawTimer = null, readingRedrawnAt = 0;
function redrawLibraryWhileReading() {
    readingRedrawTimer = null;
    const input = document.getElementById('libFilterInput');
    if (!libraryShownPartial || activeView !== 'library' || (input && (input.value || document.activeElement === input))) return;
    readingRedrawnAt = readingProgressNow();
    renderView({ keepScroll: true }).catch((err) => console.warn('[library] redraw failed', err));
}
const readingProgressNow = () => libraryReadingProgress()?.current ?? 0;
globalThis.addEventListener?.('folderLibrary:reading', (e) => {
    const p = e.detail;
    if (!p || !libraryShownPartial) return;
    if (p.phase !== 'done') updateReadingProgressUi(p);
    if (p.phase === 'progress' && (!p.scanPhase || p.scanPhase === 'songs') && p.current > readingRedrawnAt && !readingRedrawTimer) readingRedrawTimer = setTimeout(redrawLibraryWhileReading, 1500);
    // The songs are all listed when the read is done, whoever started it (the 'read' event below comes only from a read the library page asked for)
    if (p.phase === 'done') { clearTimeout(readingRedrawTimer); readingRedrawTimer = null; redrawLibraryWhileReading(); }
});
// The page was drawn from the list in memory and reading the folder again found something different
globalThis.addEventListener?.('folderLibrary:changed', () => {
    const input = document.getElementById('libFilterInput');
    if (!isLibraryOpen() || activeView !== 'library' || (input && (input.value || document.activeElement === input))) return;
    renderView({ keepScroll: true }).catch((err) => console.warn('[library] redraw failed', err));
});
globalThis.addEventListener?.('folderLibrary:read', () => {
    if (!libraryShownPartial) return;
    libraryShownPartial = false;
    clearTimeout(readingRedrawTimer); readingRedrawTimer = null; readingRedrawnAt = 0;
    if (activeView === 'library' && document.getElementById('libraryModalContent')) renderView({ keepScroll: true }).catch((err) => console.warn('[library] redraw failed', err));
});

// // -----------------------------------------------------------------------------
// 1. LIBRARY BROWSER VIEW (Artist > Album > Song / Tunings)
// -----------------------------------------------------------------------------
function checkLibraryEmbeddedSync() {
    const lib = getFolderLibrary();
    if (!lib?.enabled) return;
    const checked = readEmbeddedSyncCache();
    const unchecked = [];
    for (const view of lib.listSongs()) {
        if (!view || view.kind === 'book' || !view.defaultTab) continue;
        if ((view.recordings || []).some((r) => r.syncs.some((s) => s.score === view.defaultTab))) continue;
        const def = (view.scores || []).find((s) => s.sha256 === view.defaultTab);
        if (def?.format === 'gp' && !(def.sha256 in checked)) {
            unchecked.push({ path: view.path, tab: def.sha256 });
        }
    }
    if (unchecked.length) {
        checkEmbeddedSyncTabs(unchecked).then((found) => {
            if (found) globalThis.dispatchEvent?.(new CustomEvent('folderLibrary:changed'));
        }).catch(() => {});
    }
}

async function renderLibraryBrowseView(container, { keepScroll = false, keepSongsScroll = false } = {}) {
    const savedScroll = container ? container.scrollTop : 0;
    const savedListPaneScroll = (keepScroll && container) ? (container.querySelector('.pane.list')?.scrollTop || 0) : 0;
    const savedListScroll = (keepScroll && container) ? (container.querySelector('.pane.list .pane-scroll')?.scrollTop || 0) : 0;
    const savedSongsPaneScroll = (keepSongsScroll && container) ? (container.querySelector('.pane.songs')?.scrollTop || 0) : 0;
    const savedSongsScroll = (keepSongsScroll && container) ? (container.querySelector('.pane.songs .pane-scroll')?.scrollTop || 0) : 0;
    if (container) {
        if (!keepScroll) container.scrollTop = 0;
        blurActiveLibraryElement(container, Boolean(document.activeElement?.closest?.('.custom-folder-filter-input')));
    }
    syncLibraryBottomNav();
    // The very first read of a library can take a while: draw the songs read so far with a line saying how far it is, and again as more come in.
    // getLibraryHierarchy({ wait: false }) may itself start that first read (refresh()), so check readingProgress after it returns too; if a read
    // that was already running finished while the hierarchy was built from partial songs, rebuild once from the complete list.
    const readingBefore = libraryReadingProgress();
    let hierarchy = await getLibraryHierarchy({ wait: false });
    const reading = libraryReadingProgress();
    if (readingBefore && !reading) hierarchy = await getLibraryHierarchy({ wait: false });
    if (reading) libraryShownPartial = true;   // cleared only when the read is complete (folderLibrary:read), so that last draw is never missed
    else checkLibraryEmbeddedSync();
    const readingHtml = reading ? readingBannerHtml(reading) : '';
    let artists = hierarchy.artists || [];
    let pinnedSongs = hierarchy.pinnedSongs || [];

    if (isHideNoTabSongsEnabled()) {
        pinnedSongs = pinnedSongs.filter(songHasTabs);
        hierarchy.pinnedSongs = pinnedSongs;
        artists = artists.map(art => ({
            ...art,
            songs: (art.songs || []).filter(songHasTabs),
            albums: (art.albums || []).map(alb => ({
                ...alb,
                songs: (alb.songs || []).filter(songHasTabs)
            }))
        }));
        hierarchy.artists = artists;
    }

    // Custom Music is always there once the library has anything, so adding a custom song has a fixed home
    if (artists.length > 0 && !artists.some(a => a.isCustom)) {
        artists = [...artists, { name: 'Custom Music', artistMbid: null, isCustom: true, pinned: false, songs: [], rootBooks: 0, albums: [] }];
        hierarchy.artists = artists;
    }

    // Re-sync selectedArtist and selectedAlbum against latest hierarchy data
    if (selectedArtist) {
        selectedArtist = artists.find(a => a.name === selectedArtist.name || (selectedArtist.artistMbid && a.artistMbid === selectedArtist.artistMbid)) || null;
    }
    if (selectedAlbum && selectedArtist) {
        selectedAlbum = selectedArtist.albums.find(a => a.title === selectedAlbum.title || (selectedAlbum.albumMbid && a.albumMbid === selectedAlbum.albumMbid)) || null;
    }

    // Top Library Body Toolbar (Mode Selector + Universal Search/Filter + Add Music)
    const inTunings = libraryBrowseMode === 'tunings';
    const hideNoTabs = isHideNoTabSongsEnabled();
    const hideNoTabBtnHtml = `<button type="button" class="btn btn-sm lib-notab-toggle" id="libHideNoTabsBtn" aria-pressed="${hideNoTabs}" aria-label="Hide songs without tabs" title="${hideNoTabs ? 'Showing songs with tabs only' : 'Hide songs without tabs'}"><span class="mt-ico ${hideNoTabs ? 'mt-ico-tab-sheet-on' : 'mt-ico-tab-sheet'}" aria-hidden="true"></span></button>`;
    const groupByRowHtml = (extraHtml = '') => artists.length === 0 ? '' : `<div class="lib-groupby-row"><div class="hud-pill-group lib-groupby" role="group" aria-label="Group by">
        <button type="button" class="btn btn-sm ${inTunings ? '' : 'active'}" data-lib-groupby="artists" aria-pressed="${!inTunings}">Artists</button>
        <button type="button" class="btn btn-sm ${inTunings ? 'active' : ''}" data-lib-groupby="tunings" aria-pressed="${inTunings}">Tunings</button>
      </div>${hideNoTabBtnHtml}${extraHtml}</div>`;
    const headerHtml = `
    <div class="library-page-container ${inTunings ? 'tunings-view' : ''}">
      ${libraryHeaderHtml({
        activeTab: 'library',
        searchId: 'libFilterInput',
        clearId: 'libFilterClearBtn',
        placeholder: 'Search your library',
        searchLabel: 'Search library',
        // No search while the indexing animation is up: there is nothing to search yet
        showSearch: !(reading && artists.length === 0)
    })}
    `;

    if (artists.length === 0) {
        if (reading && container?.querySelector('#libReadingHero')) {
            updateReadingProgressUi(reading);
            return;
        }
        const welcomeTitle = 'Welcome to MajesticTab';
        const welcomeSubtitle = 'Play and practice guitar tabs.';
        const readFailed = !reading && folderLibraryReadError();

        container.innerHTML = headerHtml + libraryListToolbarHtml({}) + `
          <div id="libBrowseContent">
            ${reading ? readingHeroHtml(reading) : (readFailed ? libraryReadErrorHtml() : libraryEmptyWelcomeHtml({ title: welcomeTitle, subtitle: welcomeSubtitle }))}
          </div>
          <div id="libFilteredSearchResults" style="display: none;"></div>
        </div>
        `;

        bindLibraryToolbarEvents(container);
        // An empty library still searches the catalog and the web
        setupLibraryFilter(container, { hierarchy, artists: [], selectedArtist: null, selectedAlbum: null, selectedTuning: null, pinnedSongs: [] });

        const openLibraryFolderSettings = async () => {
            try {
                const { getSettingsDataHost } = await import('./backupRestore.js');
                const slot = await getSettingsDataHost('libplace');
                if (slot && slot.hidden) {
                    const { toggleLibraryPlaceTask } = await import('./libraryPlaceUi.js');
                    await toggleLibraryPlaceTask(slot);
                }
            } catch (_) {
                switchView('settings');
            }
        };

        container.querySelector('#libReadErrorChooseBtn')?.addEventListener('click', openLibraryFolderSettings);
        container.querySelector('#libReadErrorRetryBtn')?.addEventListener('click', () => {
            markFolderLibraryStale();
            renderView();
        });

        const makeRowAccessible = (el, onClick) => {
            if (!el) return;
            el.addEventListener('click', onClick);
            el.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onClick(e);
                }
            });
        };

        makeRowAccessible(container.querySelector('#emptyStateBulkImportBtn'), async () => {
            const { openToolOnNextRender } = await import('./utils/toolsPage.js');
            openToolOnNextRender('bulkimport');
            switchView('tools');
        });

        makeRowAccessible(container.querySelector('#emptyStateSyncFolderBtn'), async () => {
            const { chooseSyncedLibraryFolder } = await import('./libraryPlaceUi.js');
            await chooseSyncedLibraryFolder();
        });

        makeRowAccessible(container.querySelector('#emptyStateRestoreBtn'), async () => {
            try {
                const { openBackupModal } = await import('./backupRestore.js');
                await openBackupModal('restore');
            } catch (_) {
                switchView('settings');
            }
        });

        makeRowAccessible(container.querySelector('#emptyStateCustomSongBtn'), () => startAddCustomSong(''));
        makeRowAccessible(container.querySelector('#emptyStateOpenFileBtn'), () => switchView('openFile'));

        makeRowAccessible(container.querySelector('#emptyStateClasstabBtn'), async () => {
            const { openToolOnNextRender } = await import('./utils/toolsPage.js');
            openToolOnNextRender('classtab');
            switchView('tools');
        });

        makeRowAccessible(container.querySelector('#emptyStateToolsBtn'), () => switchView('tools'));

        return;
    }

    let tuningArtistSelectHtml = '';
    let breadcrumbHtml = '';
    let bodyHtml = '';
    let toolbarHtml = '';
    // Library header toolbar actions (none: sync button removed, search bar stretches full width)
    const toolbarActionsHtml = '';

    // The resume card is the same whichever way the library is grouped
    let resumeHtml = '';
    try {
        const [last] = (await folderRecents(1, undefined, { wait: false }) ?? []);
        if (last) {
            const name = last.songTitle || last.name || 'Untitled';
            const lastBar = Number(last.lastBar) || 1;
            const totalBars = Number(last.totalBars) || 32;
            const isPageUnit = last.positionUnit === 'page' || /\.(pdf|txt)$/i.test(last.fileName || last.name || '');
            const unitLabel = isPageUnit ? 'Page' : 'Bar';
            const subParts = [last.artist, last.album].filter(Boolean);
            const subText = subParts.length > 0 ? `${subParts.join(', ')}. ` : '';
            const rulerHtml = renderMiniBarRulerHtml(lastBar, totalBars);
            resumeHtml = `<div class="resume-card" id="libResumeCard">
              <img class="resume-cover" alt="" src="${getSynchronousCachedArtUrl(last.coverUrl) || last.coverUrl || getPlaceholderCoverSvg(last.artist || name)}" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(last.artist || name)}'">
              <div class="resume-meta">
                <h2 class="resume-title">${escapeHtml(name)}</h2>
                <div class="resume-sub tnum">${escapeHtml(subText)}${unitLabel} <span data-bar>${lastBar}</span> of ${totalBars}</div>
              </div>
              <button type="button" class="btn btn-theme-primary resume-btn" id="libResumeBtn">Resume</button>
              ${rulerHtml}
            </div>`;
        }
    } catch (_) { resumeHtml = ''; }

    // ==========================================
    // A. TUNINGS BROWSE MODE
    // ==========================================
    if (libraryBrowseMode === 'tunings') {
        const tuningsHierarchy = await getLibraryTuningsHierarchy(undefined, { wait: false });
        let allTuningGroups = tuningsHierarchy.tunings || [];
        if (isHideNoTabSongsEnabled()) {
            allTuningGroups = allTuningGroups
                .map(g => ({ ...g, songs: (g.songs || []).filter(songHasTabs) }))
                .filter(g => g.songs.length > 0);
        }
        const tuningArtists = Array.from(new Set(allTuningGroups.flatMap(g => g.songs.map(s => s.artist).filter(Boolean))))
            .sort((a, b) => a.localeCompare(b));
        if (tuningsArtistFilter && !tuningArtists.includes(tuningsArtistFilter)) tuningsArtistFilter = '';
        const tuningGroups = tuningsArtistFilter
            ? allTuningGroups
                .map(g => ({ ...g, songs: g.songs.filter(s => s.artist === tuningsArtistFilter) }))
                .filter(g => g.songs.length > 0)
            : allTuningGroups;
        if (tuningArtists.length > 0) {
            tuningArtistSelectHtml = `<div class="collection-pill-group">
        <select class="theme-select collection-select-input" id="libTuningArtistSelect" title="Filter by artist" aria-label="Filter by artist">
          <option value="">All artists</option>
          ${tuningArtists.map(a => `<option value="${escapeHtml(a)}" ${a === tuningsArtistFilter ? 'selected' : ''}>${escapeHtml(a)}</option>`).join('')}
        </select>
      </div>`;
        }

        if (tuningGroups.length === 0) {
            toolbarHtml = libraryListToolbarHtml({
                actionsHtml: toolbarActionsHtml,
                count: '0 tunings'
            });
            bodyHtml = `
            <div class="tunings-body">
              ${groupByRowHtml(tuningArtistSelectHtml)}
              ${libraryEmptyStateHtml({
                icon: 'bi-sliders',
                title: 'No tunings yet',
                message: 'Add tab files with guitar or bass scores to see your songs categorized by tuning.',
                actionsHtml: '<button type="button" class="btn btn-sm lib-ghost-action" data-lib-tab="library">Go to Library</button>'
              })}
            </div>
            `;
        } else {
            if (selectedTuning && !tuningGroups.some(g => (g.key || g.tuning || g.name) === selectedTuning)) {
                selectedTuning = null;
            }
            if (!selectedTuning) {
                selectedTuning = tuningGroups[0]?.key || tuningGroups[0]?.tuning || tuningGroups[0]?.name;
            }
            const currentGroup = tuningGroups.find(g => (g.key || g.tuning || g.name) === selectedTuning) || tuningGroups[0];

            toolbarHtml = libraryListToolbarHtml({
                actionsHtml: toolbarActionsHtml,
                count: `${tuningGroups.length} ${tuningGroups.length === 1 ? 'tuning' : 'tunings'}`
            });

            const cardHtml = (group) => {
                const rawNotes = (group.notes || group.key || group.tuning || '').trim().split(/[\s,]+/);
                const notesList = rawNotes.map(n => n.replace(/\d+$/, '')).filter(Boolean);
                const notesDisplay = notesList.join(' ');
                const isCurrent = (group.key || group.tuning || group.name) === (currentGroup.key || currentGroup.tuning || currentGroup.name);
                return `
                <div class="library-card tuning-card p-3" data-tuning-key="${escapeHtml(group.key || group.tuning)}" data-tuning-name="${escapeHtml(group.name)}" data-tuning-notes="${escapeHtml(group.notes || group.key || group.tuning)}" data-name="${escapeHtml(String(group.name || '').toLowerCase())}" data-search="${escapeHtml([group.name, group.notes, group.key, group.tuning, ...group.songs.map(sg => `${sg.title || ''} ${sg.artist || ''} ${sg.album || ''}`)].filter(Boolean).join(' ').toLowerCase())}" ${isCurrent ? 'aria-current="true"' : ''} role="button" tabindex="0">
                  <div class="d-flex align-items-center gap-3 min-w-0">
                    <span class="pinned-group-glyph" aria-hidden="true">${renderTuningBarsSvg(group, 36)}</span>
                    <div class="min-w-0 flex-grow-1">
                      <h6 class="mb-1 fw-bold text-white text-truncate" title="${escapeHtml(group.name)}">${escapeHtml(group.name)}</h6>
                      <div class="small text-muted text-truncate tnum">${escapeHtml(notesDisplay)}${notesDisplay ? ' \u00b7 ' : ''}${group.songs.length} ${group.songs.length === 1 ? 'song' : 'songs'}</div>
                    </div>
                    <i class="bi-chevron-right text-muted flex-shrink-0"></i>
                  </div>
                </div>`;
            };

            const listPaneHtml = `
              <section class="pane list" aria-label="Tunings">
                ${groupByRowHtml(tuningArtistSelectHtml)}
                <h3 class="pane-head"><span>Tunings <span class="tnum">(${tuningGroups.length})</span></span></h3>
                <div class="pane-scroll">
                  <div class="library-artists-grid" id="libTuningsList">
                    ${tuningGroups.map(cardHtml).join('')}
                  </div>
                </div>
              </section>`;

            const rawNotes = (currentGroup.notes || currentGroup.key || currentGroup.tuning || '').trim().split(/[\s,]+/);
            const notesList = rawNotes.map(n => n.replace(/\d+$/, '')).filter(Boolean);
            const notesDisplay = notesList.join(' ');
            const summary = [notesDisplay, `${currentGroup.songs.length} ${currentGroup.songs.length === 1 ? 'song' : 'songs'}`].filter(Boolean).join(' \u00b7 ');

            const songsPaneHtml = `
              <section class="pane songs" aria-label="${escapeHtml(currentGroup.name)}">
                ${libraryPaneHeadHtml({
                    backLabel: 'Tunings',
                    backId: 'tuningsBackBtn',
                    countText: summary,
                    title: currentGroup.name
                })}
                <div class="tuning-actions">
                  <button class="btn btn-sm theme-control-btn edit-tuning-btn" data-tuning-key="${escapeHtml(currentGroup.key || currentGroup.tuning)}" title="Rename this tuning">Rename</button>
                </div>
                <div class="pane-scroll">
                  <div class="artist-detail-view">
                    <div class="library-songs-list d-flex flex-column gap-2" id="libSongsList">
                      ${currentGroup.songs.map(song => renderSongRow(song, { showArtistAlbum: true, showTrackNumber: false, showCover: true })).join('')}
                    </div>
                  </div>
                </div>
              </section>`;

            bodyHtml = `
            <div class="collection-root-view tunings-body">
              ${resumeHtml}
              <div class="panes" data-pane="${activeLibraryPane}">
                ${listPaneHtml}
                ${songsPaneHtml}
              </div>
            </div>`;
        }
    } else {
        // ==========================================
        // B. ARTISTS / ALBUMS / TRACKS / CUSTOM FOLDERS BROWSE MODE
        // ==========================================
        if (artists.length === 0) {
            bodyHtml = `
            ${libraryEmptyStateHtml({
              icon: 'bi-collection',
              title: 'Your library is empty',
              message: 'Add songs by importing local tab files or searching above.'
            })}
            `;
            toolbarHtml = libraryListToolbarHtml({
                count: '0 artists',
                actionsHtml: toolbarActionsHtml
            });
        } else {
            // Keep selectedArtist in sync; default to first artist if not set
            const hadSelectedArtist = Boolean(selectedArtist);
            if (!selectedArtist || !artists.some(a => a.name === selectedArtist.name || (selectedArtist.artistMbid && a.artistMbid === selectedArtist.artistMbid))) {
                selectedArtist = artists[0];
            }

            const isCustomArtist = Boolean(selectedArtist.isCustom);
            const currentArtistKey = selectedArtist.artistMbid || selectedArtist.name || '';
            if (currentArtistKey !== lastRenderedArtistKey) {
                lastRenderedArtistKey = currentArtistKey;
                artistDetailFilter = '';
                artistVisibleLimit = CUSTOM_PAGE_SIZE;
            }
            const currentPath = selectedFolderPath.join('/');

            // Find immediate subfolders at currentPath
            const subfolderMap = new Map();
            for (const alb of selectedArtist.albums) {
                const fullFolder = (alb.folderPath || alb.title || '').trim();
                if (!fullFolder) continue;
                let rest = '';
                // MusicBrainz titles may contain "/" (e.g. "Closure / Continuation"); only custom folders nest
                if (!isCustomArtist) {
                    if (currentPath !== '') continue;
                    rest = fullFolder;
                } else if (currentPath === '') {
                    rest = fullFolder;
                } else if (fullFolder === currentPath) {
                    continue;
                } else if (fullFolder.startsWith(currentPath + '/')) {
                    rest = fullFolder.slice(currentPath.length + 1);
                } else {
                    continue;
                }
                const immediateName = isCustomArtist ? rest.split('/')[0] : rest;
                if (!immediateName) continue;
                const subPath = currentPath ? `${currentPath}/${immediateName}` : immediateName;
                if (!subfolderMap.has(immediateName)) {
                    subfolderMap.set(immediateName, {
                        name: immediateName,
                        path: subPath,
                        year: alb.year || null,
                        coverUrl: alb.coverUrl || null,
                        songsCount: 0,
                        booksCount: 0,
                        isCustom: isCustomArtist,
                        songs: []
                    });
                }
                const subEntry = subfolderMap.get(immediateName);
                subEntry.booksCount += alb.tabOptions ? alb.tabOptions.length : 0;
                subEntry.songsCount += alb.songs.length;
                subEntry.songs.push(...alb.songs);
            }
            const currentSubfolders = isCustomArtist ? Array.from(subfolderMap.values()) : [];

            // Find direct songs at currentPath
            let currentSongs = [];
            let matchingAlbum = null;
            if (currentPath === '') {
                if (!isCustomArtist) {
                    currentSongs = [
                        ...(selectedArtist.songs || []),
                        ...selectedArtist.albums.flatMap(a => (a.songs || []).map(s => ({ ...s, album: s.album || a.title })))
                    ];
                } else {
                    currentSongs = selectedArtist.songs || [];
                }
            } else {
                matchingAlbum = selectedArtist.albums.find(a => (a.folderPath || a.title) === currentPath) || null;
                if (matchingAlbum) {
                    currentSongs = matchingAlbum.songs || [];
                }
            }

            // Books in the current folder, including subfolders (custom music only)
            const currentBooks = (currentPath === '' ? (selectedArtist.rootBooks || 0) : 0) + selectedArtist.albums
                .filter(a => {
                    const f = (a.folderPath || a.title || '').trim();
                    return currentPath === '' || f === currentPath || f.startsWith(currentPath + '/');
                })
                .reduce((acc, a) => acc + (a.tabOptions ? a.tabOptions.length : 0), 0);
            // Check if standard MusicBrainz Album detail view
            const isStandardAlbumView = !isCustomArtist && selectedFolderPath.length === 1 && currentSubfolders.length === 0 && matchingAlbum;

            // BREADCRUMBS
            let breadcrumbsTrailHtml = `
                <button class="theme-breadcrumb-btn flex-shrink-0" id="bcRoot">
                    <i class="bi-collection"></i> <span>All Artists</span>
                </button>
                <i class="bi-chevron-right breadcrumb-separator flex-shrink-0"></i>
                <button class="theme-breadcrumb-btn ${selectedFolderPath.length === 0 ? 'active' : ''} text-truncate" id="bcArtist" title="${escapeHtml(selectedArtist.name)}" style="max-width: 240px;">
                    <span class="text-truncate">${escapeHtml(selectedArtist.name)}</span>
                </button>
            `;

            for (let i = 0; i < selectedFolderPath.length; i++) {
                const seg = selectedFolderPath[i];
                const isLast = (i === selectedFolderPath.length - 1);
                breadcrumbsTrailHtml += `
                    <i class="bi-chevron-right breadcrumb-separator flex-shrink-0"></i>
                    <button class="theme-breadcrumb-btn ${isLast ? 'active' : ''} text-truncate bc-folder-segment" data-segment-index="${i}" title="${escapeHtml(seg)}" style="max-width: 200px;">
                        <span class="text-truncate">${escapeHtml(seg)}</span>
                    </button>
                `;
            }

            const customShowBreadcrumbs = isCustomArtist && selectedFolderPath.length >= 2;
            breadcrumbHtml = !isCustomArtist ? `
            <div class="library-sticky-breadcrumbs d-flex align-items-center justify-content-between gap-3 small mb-3">
              <div class="d-flex align-items-center gap-3 flex-wrap min-w-0">
                <button class="btn btn-sm btn-theme-outline in-view-back-btn py-1 px-3 d-inline-flex align-items-center gap-2 flex-shrink-0" id="libBrowseBackBtn" title="Back">
                  <i class="bi-arrow-left"></i> <span>Back</span>
                </button>
                <div class="library-breadcrumbs-trail d-flex align-items-center min-w-0">
                  ${breadcrumbsTrailHtml}
                </div>
              </div>
              <div class="d-flex align-items-center gap-2 flex-shrink-0">
                <span class="badge-theme-secondary d-none d-sm-inline-flex">
                  ${currentSubfolders.length > 0 && currentSongs.length > 0
                    ? `${formatCount(currentSubfolders.length, 'folder')} · ${formatCount(currentSongs.length, 'song')}`
                    : currentSubfolders.length > 0
                      ? formatCount(currentSubfolders.length, 'album')
                      : formatCount(currentSongs.length, 'song')
                  }
                </span>
              </div>
            </div>
            ` : customShowBreadcrumbs ? `
            <div class="library-sticky-breadcrumbs d-flex align-items-center gap-2 small mb-2">
              <div class="library-breadcrumbs-trail d-flex align-items-center min-w-0">
                ${breadcrumbsTrailHtml}
              </div>
            </div>
            ` : '';

            let shelfHtml = '';
            let detailBodyHtml = '';
            let customFolderBookPdfs = [];
            let customFilteredSongs = [];

            if (!isCustomArtist) {
                const totalArtistSongs = (selectedArtist.songs?.length || 0) + selectedArtist.albums.reduce((acc, a) => acc + (a.songs?.length || 0), 0);

                // Fetch album tabs for all albums concurrently
                const albumTabsMap = new Map();
                if (selectedArtist.albums.length > 0) {
                    const tabsResults = await Promise.all(
                        selectedArtist.albums.map(a => getAlbumTabOptions(selectedArtist.name, a.title).catch(() => []))
                    );
                    selectedArtist.albums.forEach((a, i) => {
                        albumTabsMap.set(a.title, tabsResults[i] || []);
                    });
                }

                // If selectedAlbumFilter is set to an album that doesn't exist, reset to 'all'
                if (selectedAlbumFilter !== 'all' && selectedAlbumFilter !== 'other' && !selectedArtist.albums.some(a => a.title === selectedAlbumFilter)) {
                    selectedAlbumFilter = 'all';
                }

                // Build Discography Shelf if there are albums
                if (selectedArtist.albums.length > 0) {
                    shelfHtml = `
                    <div class="discography-shelf" role="tablist" aria-label="Discography filter">
                      <button type="button" class="shelf-item ${selectedAlbumFilter === 'all' ? 'active' : ''}" data-album-filter="all" role="tab" aria-selected="${selectedAlbumFilter === 'all'}" aria-label="All albums" title="All albums, ${totalArtistSongs} ${totalArtistSongs === 1 ? 'track' : 'tracks'}">
                        <div class="shelf-cover shelf-cover-all">
                          <i class="bi-collection-play"></i>
                        </div>
                        <div class="shelf-meta">
                          <div class="shelf-title">All Albums</div>
                          <div class="shelf-sub tnum">${selectedArtist.albums.length} ${selectedArtist.albums.length === 1 ? 'album' : 'albums'} · ${totalArtistSongs} ${totalArtistSongs === 1 ? 'track' : 'tracks'}</div>
                        </div>
                      </button>
                      ${selectedArtist.albums.map(alb => {
                        const coverSrc = getSynchronousCachedArtUrl(alb.coverUrl) || alb.coverUrl || getPlaceholderCoverSvg(alb.title);
                        const isSel = selectedAlbumFilter === alb.title;
                        return `
                        <button type="button" class="shelf-item ${isSel ? 'active' : ''}" data-album-filter="${escapeHtml(alb.title)}" role="tab" aria-selected="${isSel}" aria-label="${escapeHtml(alb.title)}" title="${escapeHtml(alb.title)}${alb.year ? `, ${alb.year}` : ''}">
                          <img src="${coverSrc}" class="shelf-cover" alt="" loading="lazy" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(alb.title)}'">
                          <div class="shelf-meta">
                            <div class="shelf-title" title="${escapeHtml(alb.title)}">${escapeHtml(alb.title)}</div>
                            <div class="shelf-sub tnum">${alb.year ? `${alb.year} · ` : ''}${alb.songs.length} ${alb.songs.length === 1 ? 'track' : 'tracks'}</div>
                          </div>
                        </button>
                        `;
                      }).join('')}
                    </div>
                    `;
                }

                const albumsToRender = selectedAlbumFilter === 'all'
                    ? selectedArtist.albums
                    : (selectedAlbumFilter === 'other' ? [] : selectedArtist.albums.filter(a => a.title === selectedAlbumFilter));

                const artistFilterQ = artistDetailFilter.trim().toLowerCase();
                const showArtistToolbar = totalArtistSongs > 20 || Boolean(artistFilterQ);
                const artistToolbarHtml = showArtistToolbar ? renderFilterSortToolbarHtml({
                    inputId: 'artistDetailFilterInput',
                    clearId: 'artistDetailFilterClearBtn',
                    selectId: 'artistDetailSortSelect',
                    filterValue: artistDetailFilter,
                    placeholder: `Filter ${totalArtistSongs} songs…`,
                    filterAriaLabel: 'Filter songs by artist',
                    sortValue: artistDetailSort,
                    sortAriaLabel: 'Sort artist songs',
                    options: [
                        { value: 'album', label: 'Album / track' },
                        { value: 'title', label: 'Title A–Z' },
                        { value: 'length-desc', label: 'Longest' },
                        { value: 'length-asc', label: 'Shortest' }
                    ]
                }) : '';

                const hasAnyAlbumTab = selectedArtist.albums.some(a => (albumTabsMap.get(a.title) || []).length > 0);
                const showArtistEmptyState = totalArtistSongs === 0 && isHideNoTabSongsEnabled() && !hasAnyAlbumTab && selectedAlbumFilter === 'all';

                let albumBlocksHtml = '';
                let looseSongsBlockHtml = '';
                let flatArtistSongsHtml = '';

                if (!showArtistEmptyState) {
                    if (artistDetailSort === 'album') {
                        albumBlocksHtml = albumsToRender.map(alb => {
                            const matchingSongs = artistFilterQ ? (alb.songs || []).filter(s => songMatchesFilter(s, artistFilterQ)) : (alb.songs || []);
                            if (artistFilterQ && matchingSongs.length === 0) return '';
                            const coverSrc = getSynchronousCachedArtUrl(alb.coverUrl) || alb.coverUrl || getPlaceholderCoverSvg(alb.title);
                            const totalSecs = matchingSongs.reduce((acc, s) => acc + (typeof s.length === 'number' ? s.length : 0), 0);
                            const albumDurationText = totalSecs > 0 ? formatTrackDuration(totalSecs) : '';
                            const albTabs = albumTabsMap.get(alb.title) || [];
                            const hasAlbumTabs = albTabs.length > 0;
                            const hasSetlistableSongs = getAlbumSetlistItems(matchingSongs).length > 0;

                            return `
                    <div class="album-block" data-album-name="${escapeHtml(alb.title)}">
                      <div class="album-header d-flex align-items-center justify-content-between gap-3">
                        <div class="d-flex align-items-center gap-3 min-w-0">
                          <img src="${coverSrc}" class="album-header-cover flex-shrink-0" alt="" loading="lazy" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(alb.title)}'">
                          <div class="min-w-0">
                            <h4 class="album-header-title text-truncate" title="${escapeHtml(alb.title)}">${escapeHtml(alb.title)}</h4>
                            <div class="album-header-sub tnum">
                              ${alb.year ? `<span>${alb.year}</span><span class="sep">·</span>` : ''}
                              <span>${matchingSongs.length} ${matchingSongs.length === 1 ? 'track' : 'tracks'}</span>
                              ${albumDurationText ? `<span class="sep">·</span><span>${albumDurationText}</span>` : ''}
                              ${albTabs.map(t => `<span class="sep">·</span><button type="button" class="play-album-tab-chip-btn album-book-link" data-album-title="${escapeHtml(alb.title)}" data-tab-id="${t.id}" title="Open book: ${escapeHtml(t.name)}">Open book</button>`).join('')}
                            </div>
                          </div>
                        </div>

                        <div class="album-header-actions d-flex align-items-center gap-2 flex-shrink-0">
                          <div class="dropdown">
                            <button class="btn btn-sm btn-theme-icon text-muted dropdown-toggle" type="button" data-dropdown-toggle aria-expanded="false" title="Album options" aria-label="Album options">
                              <i class="bi-three-dots"></i>
                            </button>
                            <ul class="dropdown-menu dropdown-menu-end theme-dropdown-menu">
                              <li><h6 class="dropdown-header">Add book</h6></li>
                              ${addTabProviderItemsHtml('import-album-tab-btn', `data-album-title="${escapeHtml(alb.title)}"`)}
                              <li><hr class="dropdown-divider"></li>
                              ${alb.songs && alb.songs.some(songNeedsTabSearch) ? `<li><button class="dropdown-item small batch-album-find-tabs-btn" data-album-title="${escapeHtml(alb.title)}" data-artist-name="${escapeHtml(selectedArtist.name)}">Bulk tab search</button></li>` : ''}
                              ${alb.songs && alb.songs.some(songNeedsAudioSearch) ? `<li><button class="dropdown-item small batch-album-audio-btn" data-album-title="${escapeHtml(alb.title)}">Bulk audio search</button></li>` : ''}
                              ${hasSetlistableSongs ? `<li><button class="dropdown-item small add-album-to-setlist-btn" data-album-title="${escapeHtml(alb.title)}">Add to setlist</button></li>` : ''}
                              <li><button class="dropdown-item small explore-album-tracklist-btn" data-album-title="${escapeHtml(alb.title)}">Tracklist</button></li>
                              <li><hr class="dropdown-divider"></li>
                              ${hasAlbumTabs ? `<li><button class="dropdown-item small manage-album-tabs-btn" data-album-title="${escapeHtml(alb.title)}">Manage books</button></li>` : ''}
                              <li><button class="dropdown-item small edit-album-btn" data-album-title="${escapeHtml(alb.title)}">Edit album</button></li>
                              ${albumFolderOf(alb.songs) ? `<li class="folder-files-slot" hidden data-files-path="${escapeHtml(albumFolderOf(alb.songs))}"></li>` : ''}
                              ${hasAlbumTabs || alb.songs?.some(songHasTabContent) ? `<li><button class="dropdown-item small text-danger delete-album-tabs-btn" data-album-title="${escapeHtml(alb.title)}">Delete all tabs</button></li>` : ''}
                              <li><button class="dropdown-item small text-danger delete-album-btn" data-album-title="${escapeHtml(alb.title)}">Delete album</button></li>
                            </ul>
                          </div>
                        </div>
                      </div>

                      <div class="album-block-tracks library-songs-list">
                        ${renderAlbumSongsList(matchingSongs, { albumTabs: albTabs, discMenuAlbum: alb.title })}
                      </div>
                    </div>
                    `;
                        }).join('');

                        const matchingLooseSongs = (selectedAlbumFilter === 'all' || selectedAlbumFilter === 'other') && selectedArtist.songs
                            ? (artistFilterQ ? selectedArtist.songs.filter(s => songMatchesFilter(s, artistFilterQ)) : selectedArtist.songs)
                            : [];
                        if (matchingLooseSongs.length > 0) {
                            looseSongsBlockHtml = `
                    <div class="album-block" data-album-name="other">
                      <div class="album-header d-flex align-items-center justify-content-between gap-3">
                        <div class="d-flex align-items-center gap-3 min-w-0">
                          <div class="album-header-cover album-header-cover-icon flex-shrink-0">
                            <i class="bi-music-note-beamed"></i>
                          </div>
                          <div class="min-w-0">
                            <h4 class="album-header-title text-truncate">Other Tracks</h4>
                            <div class="album-header-sub tnum">
                              <span>${matchingLooseSongs.length} ${matchingLooseSongs.length === 1 ? 'track' : 'tracks'}</span>
                            </div>
                          </div>
                        </div>
                      </div>
                      <div class="album-block-tracks library-songs-list">
                        ${renderAlbumSongsList(matchingLooseSongs, { showAlbum: true })}
                      </div>
                    </div>
                    `;
                        }
                        if (artistFilterQ && !albumBlocksHtml.trim() && !looseSongsBlockHtml) {
                            flatArtistSongsHtml = `<div class="text-muted p-4 text-center">No songs match "${escapeHtml(artistDetailFilter)}".</div>`;
                        }
                    } else {
                        const pooledSongs = [
                            ...albumsToRender.flatMap(a => getCleanAlbumSongs(a.songs || []).map(s => ({ ...s, album: s.album || a.title, coverUrl: s.coverUrl || a.coverUrl || null }))),
                            ...((selectedAlbumFilter === 'all' || selectedAlbumFilter === 'other') ? (selectedArtist.songs || []) : [])
                        ];
                        const filteredArtistSongs = sortSongsList(
                            pooledSongs.filter(s => songMatchesFilter(s, artistFilterQ)),
                            artistDetailSort
                        );
                        const windowedArtistSongs = filteredArtistSongs.slice(0, artistVisibleLimit);
                        const remainingArtistCount = filteredArtistSongs.length - windowedArtistSongs.length;
                        flatArtistSongsHtml = `
                        <div class="library-songs-list d-flex flex-column" id="libSongsList">
                          ${filteredArtistSongs.length > 0
                            ? windowedArtistSongs.map(song => renderSongRow(song, { showAlbum: true, showTrackNumber: false, showCover: true })).join('')
                            : `<div class="text-muted p-4 text-center">No songs match "${escapeHtml(artistDetailFilter)}".</div>`
                          }
                          ${remainingArtistCount > 0 ? `
                            <div class="custom-show-more-wrap">
                              <button type="button" class="btn btn-sm btn-theme-outline" id="artistShowMoreBtn">Show more (${remainingArtistCount} remaining)</button>
                            </div>
                          ` : ''}
                        </div>
                        `;
                    }
                }

                let emptyHtml = '';
                if (selectedArtist.albums.length === 0 && (!selectedArtist.songs || selectedArtist.songs.length === 0)) {
                    emptyHtml = `
                    <div class="text-center py-5 text-muted">
                      <i class="bi-folder2-open fs-2 mb-2 d-block text-white-50"></i>
                      <div>${isHideNoTabSongsEnabled() ? 'No songs with tabs for this artist.' : 'No songs in this artist.'}</div>
                    </div>
                    `;
                } else if (showArtistEmptyState) {
                    emptyHtml = `
                    <div class="text-center py-5 text-muted">
                      <i class="bi-folder2-open fs-2 mb-2 d-block text-white-50"></i>
                      <div>No songs with tabs for this artist.</div>
                    </div>
                    `;
                }

                detailBodyHtml = `
                <div class="artist-detail-view">
                  ${artistToolbarHtml}
                  ${albumBlocksHtml}
                  ${looseSongsBlockHtml}
                  ${flatArtistSongsHtml}
                  ${emptyHtml}
                </div>
                `;
            } else {
                // Filter & sort both subfolders and direct songs for Custom Music (root and nested folders)
                const filterQ = customFolderFilter.trim().toLowerCase();
                let customFilteredSubfolders = currentSubfolders.filter((sub) => {
                    if (!filterQ) return true;
                    return (sub.name || '').toLowerCase().includes(filterQ) || (sub.songs || []).some(s => songMatchesFilter(s, filterQ));
                });
                if (customFolderSort === 'title') {
                    customFilteredSubfolders.sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }));
                } else if (customFolderSort === 'length-desc' || customFolderSort === 'length-asc') {
                    const folderLength = (sub) => {
                        let total = 0;
                        let any = false;
                        for (const s of (sub.songs || [])) {
                            const sec = songLengthSeconds(s);
                            if (sec !== null) { total += sec; any = true; }
                        }
                        return any ? total : null;
                    };
                    const desc = customFolderSort === 'length-desc';
                    customFilteredSubfolders.sort((a, b) => compareNullableLength(folderLength(a), folderLength(b), a.name, b.name, desc));
                }

                let subfoldersHtml = '';
                if (customFilteredSubfolders.length > 0) {
                    subfoldersHtml = `
                    <div class="library-albums-grid mb-3" id="libAlbumsGrid">
                      ${customFilteredSubfolders.map(sub => renderAlbumCard(sub)).join('')}
                    </div>
                    `;
                }

                // Custom folders can hold a whole book PDF that gets split into songs by page range
                let bookPdfHtml = '';
                let folderAlbumTabs = [];
                if (isCustomArtist) {
                    folderAlbumTabs = await getAlbumTabOptions(selectedArtist.name, matchingAlbum ? matchingAlbum.title : 'Custom Music');
                    const bookPdfs = folderAlbumTabs.filter(t => (t.name || '').toLowerCase().endsWith('.pdf') || t.fileType === 'pdf');
                    customFolderBookPdfs = bookPdfs;
                    if (bookPdfs.length > 0) {
                        bookPdfHtml = `
                        <div class="library-book-pdf-bar d-flex flex-wrap align-items-center gap-2 mb-3">
                          <span class="book-row-label">Books</span>
                          ${bookPdfs.map(t => `
                             <span class="book-item d-inline-flex align-items-center">
                               <button type="button" class="play-album-tab-chip-btn album-book-link text-truncate" data-tab-id="${t.id}" title="Open book: ${escapeHtml(t.name)}">${escapeHtml(String(t.name).replace(/\.pdf$/i, ''))}</button>
                               <button class="btn btn-quiet remove-album-tab-chip-btn ms-1" data-tab-id="${t.id}" aria-label="Remove ${escapeHtml(t.name)}" title="Remove book"><i class="bi-x"></i></button>
                             </span>
                           `).join('')}
                          <button class="btn btn-sm btn-theme-outline flex-shrink-0" id="addSongsFromBookPdfBtn" title="Create songs from page ranges of a book PDF">Set book pages</button>
                        </div>
                        `;
                    }
                }

                // Filter, sort, and window songs for Custom Music folders (keeps enormous folders fast and navigable)
                customFilteredSongs = sortSongsList(currentSongs.filter(s => songMatchesFilter(s, filterQ)), customFolderSort);

                const totalFolderItems = currentSubfolders.length + currentSongs.length;
                const showFolderToolbar = totalFolderItems > 20 || Boolean(filterQ);
                const folderPlaceholder = currentSubfolders.length > 0
                    ? `Filter ${totalFolderItems} items…`
                    : `Filter ${currentSongs.length} songs…`;
                const folderToolbarHtml = showFolderToolbar ? renderFilterSortToolbarHtml({
                    inputId: 'customFolderFilterInput',
                    clearId: 'customFolderFilterClearBtn',
                    selectId: 'customFolderSortSelect',
                    filterValue: customFolderFilter,
                    placeholder: folderPlaceholder,
                    filterAriaLabel: 'Filter items in folder',
                    sortValue: customFolderSort,
                    sortAriaLabel: 'Sort items in folder',
                    options: [
                        { value: 'title', label: 'Title A–Z' },
                        { value: 'length-desc', label: 'Longest' },
                        { value: 'length-asc', label: 'Shortest' }
                    ]
                }) : '';

                const visibleIds = new Set(customFilteredSongs.map(s => s.id));
                const selectedInView = [...customSelectedIds].filter(id => visibleIds.has(id)).length;
                const allSelectedInView = customFilteredSongs.length > 0 && selectedInView === customFilteredSongs.length;
                const selectBarHtml = customSelectMode ? `
                <div class="custom-select-bar" role="region" aria-label="Selected songs actions">
                  <span class="custom-select-count tnum">${customSelectedIds.size} selected</span>
                  <button type="button" class="ct-text" id="customSelectAllBtn">${allSelectedInView ? 'Deselect all' : `Select all (${customFilteredSongs.length})`}</button>
                  <div class="custom-select-actions">
                    <button type="button" class="btn btn-sm btn-theme-outline" id="customBulkMoveBtn" ${customSelectedIds.size === 0 ? 'disabled' : ''}>Move to…</button>
                    <button type="button" class="btn btn-sm btn-theme-danger" id="customBulkDeleteBtn" ${customSelectedIds.size === 0 ? 'disabled' : ''}>Delete</button>
                  </div>
                </div>
                ` : '';

                const windowedSongs = customFilteredSongs.slice(0, customVisibleLimit);
                const remainingCount = customFilteredSongs.length - windowedSongs.length;
                let songsHtml = '';
                if (currentSongs.length > 0) {
                    songsHtml = `
                    ${selectBarHtml}
                    <div class="library-songs-list d-flex flex-column" id="libSongsList">
                      ${customFilteredSubfolders.length > 0 ? `<div class="custom-section-label">Songs</div>` : ''}
                      ${customFilteredSongs.length > 0
                        ? renderAlbumSongsList(windowedSongs, {
                            albumTabs: folderAlbumTabs,
                            showAlbum: !isCustomArtist,
                            showTrackNumber: Boolean(isCustomArtist),
                            selectable: customSelectMode,
                            selectedIds: customSelectedIds
                          })
                        : (customFilteredSubfolders.length === 0 ? `<div class="text-muted p-4 text-center">No items match "${escapeHtml(customFolderFilter)}".</div>` : '')
                      }
                      ${remainingCount > 0 ? `
                        <div class="custom-show-more-wrap">
                          <button type="button" class="btn btn-sm btn-theme-outline" id="customShowMoreBtn">Show more (${remainingCount} remaining)</button>
                        </div>
                      ` : ''}
                    </div>
                    `;
                }

                let emptyHtml = '';
                if (currentSubfolders.length === 0 && currentSongs.length === 0) {
                    emptyHtml = `
                    <div class="text-center py-5 text-muted">
                      <i class="bi-folder2-open fs-2 mb-2 d-block text-white-50"></i>
                      <div>${isHideNoTabSongsEnabled() ? 'No songs with tabs in this folder.' : 'This folder is empty.'}</div>
                    </div>
                    `;
                } else if (filterQ && customFilteredSubfolders.length === 0 && customFilteredSongs.length === 0 && currentSongs.length === 0) {
                    emptyHtml = `<div class="text-muted p-4 text-center">No folders match "${escapeHtml(customFolderFilter)}".</div>`;
                }

                detailBodyHtml = `
                <div class="artist-detail-view">
                  ${bookPdfHtml}
                  ${folderToolbarHtml}
                  ${subfoldersHtml}
                  ${songsHtml}
                  ${emptyHtml}
                </div>
                `;
            }

            // Pinned songs are their own group above the artists, and the default one when there are any
            const pinnedActive = pinnedSongs.length > 0 && (pinnedGroupSelected === true || (pinnedGroupSelected === null && !hadSelectedArtist));
            // The default pick is remembered, or the first artist filled in above would replace it on the next render
            if (pinnedActive && pinnedGroupSelected === null) pinnedGroupSelected = true;
            let recentsList = [];
            try { recentsList = (await folderRecents(15, undefined, { wait: false }) ?? []); } catch (_) { recentsList = []; }
            const recentsActive = recentsList.length > 0 && pinnedGroupSelected === 'recents';
            const recentsGroupHtml = recentsList.length > 0 ? `
              <button type="button" class="library-card pinned-group-card" id="libRecentsGroupBtn" ${recentsActive ? 'aria-current="true"' : ''}>
                <span class="pinned-group-glyph" aria-hidden="true"><i class="bi-clock-history"></i></span>
                <span class="min-w-0 flex-grow-1 text-start">
                  <span class="d-block fw-bold text-white">Recents</span>
                  <span class="d-block small text-muted tnum">${formatCount(recentsList.length, 'song')}</span>
                </span>
                <i class="bi-chevron-right text-muted flex-shrink-0"></i>
              </button>` : '';
            const pinnedGroupHtml = pinnedSongs.length > 0 ? `
              <button type="button" class="library-card pinned-group-card" id="libPinnedGroupBtn" ${pinnedActive ? 'aria-current="true"' : ''}>
                <span class="pinned-group-glyph" aria-hidden="true"><i class="bi-pin-angle-fill"></i></span>
                <span class="min-w-0 flex-grow-1 text-start">
                  <span class="d-block fw-bold text-white">Pinned songs</span>
                  <span class="d-block small text-muted tnum">${pinnedSongs.length} ${pinnedSongs.length === 1 ? 'song' : 'songs'}</span>
                </span>
                <i class="bi-chevron-right text-muted flex-shrink-0"></i>
              </button>` : '';

            toolbarHtml = libraryListToolbarHtml({
                count: (() => { const n = artists.filter(a => !a.isCustom).length; return `${n} ${n === 1 ? 'artist' : 'artists'}`; })(), // Custom Music is not one of the artists, as in the list's own count
                actionsHtml: toolbarActionsHtml
            });


            // Custom Music sits with Pinned songs above the artists; it is not one of the artists
            const customGroup = artists.filter(a => a.isCustom);
            const regularArtists = artists.filter(a => !a.isCustom);
            const artistsFilterQ = artistsListFilter.trim().toLowerCase();
            const artistTotalSongs = (a) => (a.songs?.length || 0) + (a.albums || []).reduce((acc, al) => acc + (al.songs?.length || 0), 0);
            const filteredArtists = regularArtists.filter(a => !artistsFilterQ || (a.name || '').toLowerCase().includes(artistsFilterQ));
            if (artistsListSort === 'songs') {
                filteredArtists.sort((a, b) => (artistTotalSongs(b) - artistTotalSongs(a)) || (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }));
            } else if (artistsListSort === 'albums') {
                filteredArtists.sort((a, b) => ((b.albums?.length || 0) - (a.albums?.length || 0)) || (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }));
            } else {
                filteredArtists.sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }));
            }
            // Pinned artists stay on top in every sort mode (stable, so the chosen order holds within each group)
            const artistIsPinned = (a) => Number(Boolean(a.pinned ?? isArtistPinned(a.name)));
            filteredArtists.sort((a, b) => artistIsPinned(b) - artistIsPinned(a));
            const showArtistsToolbar = regularArtists.length > 20 || Boolean(artistsFilterQ);
            const artistsToolbarHtml = showArtistsToolbar ? renderFilterSortToolbarHtml({
                inputId: 'artistsListFilterInput',
                clearId: 'artistsListFilterClearBtn',
                selectId: 'artistsListSortSelect',
                filterValue: artistsListFilter,
                placeholder: 'Filter artists…',
                filterAriaLabel: 'Filter artists',
                sortValue: artistsListSort,
                sortAriaLabel: 'Sort artists',
                options: [
                    { value: 'name', label: 'Name A–Z' },
                    { value: 'songs', label: 'Most songs' },
                    { value: 'albums', label: 'Most albums' }
                ]
            }) : '';
            const artistCardHtml = (artist) => ((pinnedActive || recentsActive) ? renderArtistCard(artist).replace(' aria-current="true"', '') : renderArtistCard(artist));
            const listPaneHtml = `
            <section class="pane list" aria-label="Artists">
              ${groupByRowHtml()}
              ${pinnedGroupHtml}
              ${recentsGroupHtml}
              ${customGroup.map(artistCardHtml).join('')}
              <h3 class="pane-head"><span>Artists <span class="tnum">(${regularArtists.length})</span></span></h3>
              ${artistsToolbarHtml}
              <div class="pane-scroll">
                <div class="library-artists-grid" id="libArtistsGrid">
                  ${filteredArtists.length > 0
                    ? filteredArtists.map(artistCardHtml).join('')
                    : (artistsFilterQ ? `<div class="text-muted p-4 text-center">No artists match "${escapeHtml(artistsListFilter)}".</div>` : '')}
                </div>
              </div>
            </section>
            `;

            const totalSongsForPane = isCustomArtist
                ? (currentSongs.length + currentSubfolders.reduce((acc, f) => acc + f.songsCount, 0))
                : ((selectedArtist.songs?.length || 0) + selectedArtist.albums.reduce((acc, a) => acc + (a.songs?.length || 0), 0));

            const pinnedPaneHtml = `
            <section class="pane songs" aria-label="Pinned songs">
              ${libraryPaneHeadHtml({
                  backLabel: 'Library',
                  backId: 'paneBackBtn',
                  backAct: 'paneback',
                  countText: `${pinnedSongs.length} ${pinnedSongs.length === 1 ? 'song' : 'songs'}`,
                  title: 'Pinned songs'
              })}
              <div class="pane-scroll" id="libArtistDetailScroll">
                <div class="artist-detail-view">
                  <div class="library-songs-list d-flex flex-column gap-2" id="libSongsList">
                    ${pinnedSongs.length > 0
                      ? pinnedSongs.map(song => renderSongRow(song, { showArtistAlbum: true, hideAlbum: true, showTrackNumber: false, showCover: true })).join('')
                      : `<div class="text-muted p-4 text-center">${isHideNoTabSongsEnabled() ? 'No pinned songs with tabs.' : 'No pinned songs.'}</div>`}
                  </div>
                </div>
              </div>
            </section>
            `;

            const recentsPaneHtml = `
            <section class="pane songs" aria-label="Recents">
              ${libraryPaneHeadHtml({
                  backLabel: 'Library',
                  backId: 'paneBackBtn',
                  backAct: 'paneback',
                  countText: formatCount(recentsList.length, 'song'),
                  actionsHtml: `${isRecentsEditMode ? `<button class="btn btn-sm btn-theme-danger" id="clearRecentsBtn" title="Clear all recent history">Clear history</button>` : ''}
                <button class="btn btn-sm btn-theme-outline" id="toggleRecentsEditBtn" title="${isRecentsEditMode ? 'Done editing' : 'Edit recents list'}">${isRecentsEditMode ? 'Done' : 'Edit'}</button>`,
                  title: 'Recents'
              })}
              <div class="pane-scroll" id="libArtistDetailScroll">
                <div class="artist-detail-view">
                  <div class="d-flex flex-column gap-2" id="recentsList">
                    ${recentsList.map(recentRowHtml).join('')}
                  </div>
                </div>
              </div>
            </section>
            `;

            const isArtistPinnedState = selectedArtist && isArtistPinned(selectedArtist.name);
            const customFolderName = isCustomArtist && selectedFolderPath.length > 0 ? selectedFolderPath[selectedFolderPath.length - 1] : '';
            const customBackLabel = isCustomArtist && selectedFolderPath.length > 1
                ? selectedFolderPath[selectedFolderPath.length - 2]
                : (isCustomArtist && selectedFolderPath.length === 1 ? 'Custom Music' : 'Library');
            const customActionsHtml = isCustomArtist ? `
                ${currentSongs.length > 0 ? `<button type="button" class="btn btn-sm btn-theme-outline me-1" id="toggleCustomSelectBtn">${customSelectMode ? 'Done' : 'Select'}</button>` : ''}
                <button class="btn btn-sm btn-theme-icon me-1" id="addCustomSongBtn" title="Add custom song" aria-label="Add custom song"><i class="bi-plus-lg" aria-hidden="true"></i></button>
            ` : '';
            const songsPaneHtml = recentsActive ? recentsPaneHtml : pinnedActive ? pinnedPaneHtml : `
            <section class="pane songs" aria-label="Songs">
              ${libraryPaneHeadHtml({
                  backLabel: customBackLabel,
                  backId: isCustomArtist && selectedFolderPath.length > 0 ? 'libBrowseBackBtn' : 'paneBackBtn',
                  backAct: isCustomArtist && selectedFolderPath.length > 0 ? '' : 'paneback',
                  backClass: isCustomArtist && selectedFolderPath.length > 0 ? 'custom-folder-back-btn' : '',
                  countText: `${totalSongsForPane} ${totalSongsForPane === 1 ? 'song' : 'songs'}${!isCustomArtist && selectedArtist.albums.length > 0 ? ` · ${selectedArtist.albums.length} ${selectedArtist.albums.length === 1 ? 'album' : 'albums'}` : ''}`,
                  actionsHtml: `${customActionsHtml}${!isCustomArtist && selectedArtist ? `<button class="btn btn-sm btn-theme-icon pin-artist-btn me-1 ${isArtistPinnedState ? 'text-warning' : 'text-muted'}" data-artist-name="${escapeHtml(selectedArtist.name)}" title="${isArtistPinnedState ? 'Unpin artist' : 'Pin artist'}"><i class="bi-pin-angle${isArtistPinnedState ? '-fill' : ''}"></i></button>` : ''}`,
                  title: customFolderName || selectedArtist.name,
                  titleActionsHtml: isCustomArtist ? customFolderMenuHtml(currentPath, currentSongs, customFolderBookPdfs) : artistMenuHtml(await getLibraryHierarchy({ wait: false }), selectedArtist.name)
              })}
              ${isCustomArtist ? breadcrumbHtml : ''}
              ${shelfHtml}
              <div class="pane-scroll" id="libArtistDetailScroll">
                ${detailBodyHtml}
              </div>
            </section>
            `;

            bodyHtml = `
            <div class="collection-root-view">
              ${resumeHtml}
              <div class="panes" data-pane="${activeLibraryPane}">
                ${listPaneHtml}
                ${songsPaneHtml}
              </div>
            </div>
            `;
        }
    }

    if (!toolbarHtml) toolbarHtml = libraryListToolbarHtml({ actionsHtml: toolbarActionsHtml });
    container.innerHTML = headerHtml + toolbarHtml + readingHtml + `
      <div id="libBrowseContent">${bodyHtml}</div>
      <div id="libFilteredSearchResults" style="display: none;"></div>
    </div>
    `;

    bindLibraryToolbarEvents(container);

    // Resume opens the newest recent directly
    container.querySelector('#libResumeBtn')?.addEventListener('click', async () => {
        const [latest] = (await folderRecents(1) ?? []);
        if (!latest) return;
        const targetBar = Number(latest.lastBar) || 1;
        const scrollRatio = typeof latest.scrollRatio === 'number' ? latest.scrollRatio : null;
        const extName = latest.fileName || latest.name || '';
        const isPdf = /\.pdf$/i.test(extName);
        const isTxt = /\.txt$/i.test(extName);
        const hasNonZeroTarget = targetBar > 1 || (scrollRatio !== null && scrollRatio > 0);

        const gpPlayer = (!isPdf && !isTxt && targetBar > 1) ? await import('./gpProcessor/gpPlayer.js') : null;
        const pdfMod = (isPdf && hasNonZeroTarget) ? await import('./main.js') : null;
        const txtMod = (isTxt && hasNonZeroTarget) ? await import('./textProcessor/textHandler.js') : null;

        gpPlayer?.setPendingResumeBar(targetBar);
        pdfMod?.setPendingPdfResume({ page: targetBar, scrollRatio });
        txtMod?.setPendingTextResume({ page: targetBar, scrollRatio });
        try {
            // Straight into the tab, then to the bar/page it was left at
            await openRecentItem(latest);
        } catch (e) {
            gpPlayer?.clearPendingResumeBar();
            pdfMod?.clearPendingPdfResume();
            txtMod?.clearPendingTextResume();
            throw e;
        }
        if (gpPlayer) {
            const { api, score } = gpPlayer.getPlayerContext();
            if (api) {
                gpPlayer.seekToBarWhenReady(targetBar);
                const totalBars = score?.masterBars?.length || Number(latest.totalBars) || 0;
                if (totalBars) updateRecentPosition(Math.min(targetBar, totalBars), totalBars).catch(() => {});
            } else {
                gpPlayer.clearPendingResumeBar();
            }
        }
        if (pdfMod) {
            pdfMod.clearPendingPdfResume();
            const totalBars = Number(latest.totalBars) || 0;
            if (totalBars) updateRecentPosition(Math.min(targetBar, totalBars), totalBars, { positionUnit: 'page', scrollRatio }).catch(() => {});
        }
        if (txtMod) {
            txtMod.clearPendingTextResume();
            const totalBars = Number(latest.totalBars) || 0;
            if (totalBars) updateRecentPosition(Math.min(targetBar, totalBars), totalBars, { positionUnit: 'page', scrollRatio }).catch(() => {});
        }
    });

    // In-view Back button click
    container.querySelectorAll('#libBrowseBackBtn, [data-act="paneback"]').forEach(btn => {
        btn.addEventListener('click', () => {
            if (selectedFolderPath.length > 0 || selectedAlbum) {
                handleBack();
            } else {
                activeLibraryPane = 'list';
                const panes = container.querySelector('.panes');
                if (panes) panes.dataset.pane = 'list';
                handleBack();
            }
        });
    });

    container.querySelector('#addCustomSongBtn')?.addEventListener('click', () => startAddCustomSong('', selectedFolderPath.join('/')));

    // Drop a file on the custom music space (the whole library pane, or the Custom Music card) to add it directly
    const getCustomDropTarget = (e) => {
        if (activeView !== 'library') return null;
        if (selectedArtist?.isCustom) return { folderPath: selectedFolderPath.join('/') };
        const card = e.target.closest?.('.artist-card');
        if (!selectedArtist && card && artists.find(a => a.name === card.dataset.artistName)?.isCustom) return { folderPath: '' };
        return null;
    };
    // Assigned as properties so re-renders replace the handlers instead of stacking them
    container.ondragover = (e) => {
        if (!getCustomDropTarget(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = canAcceptTabDrop(e) ? 'copy' : 'none';
    };
    container.ondrop = async (e) => {
        const target = getCustomDropTarget(e);
        if (!target) return;
        e.preventDefault();
        const file = e.dataTransfer?.files?.[0];
        if (!file) return;
        if (!(await isSupportedTabFile(file))) {
            showToast(`"${file.name}" is not a supported tab file (.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak)`, 'warning');
            return;
        }
        if (isMpakFile(file)) {   // a pack is a song of its own, named by what it carries, not a score file
            try {
                const { addMpakFileAsSong } = await import('./folderLibraryAdd.js');
                const out = await addMpakFileAsSong(file, { isCustom: true, folderPath: target.folderPath || null });
                if (!out?.ok) throw new Error(out?.reason || 'not added');
                showToast(`Added "${file.name}" to Custom Music${target.folderPath ? ' / ' + target.folderPath : ''}`, 'success');
                window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                renderLibraryBrowseView(container);
            } catch (err) {
                console.warn('Could not add dropped .mpak:', err);
                showToast(err?.message || 'Could not add .mpak song file', 'error');
            }
            return;
        }
        // A song folder under Custom Music with the file in it
        try {
            const meta = await detectFileMetadata(file, file.name).catch(() => null);
            const songTitle = file.name.replace(/\.[^/.]+$/, '').trim();
            const out = await getFolderLibrary().addMusic({ song: { title: songTitle, isCustom: true, folderPath: target.folderPath || null }, scores: [{ name: file.name, data: new Uint8Array(await file.arrayBuffer()), tuning: meta?.tuning || meta?.primaryTuning || null, stringCount: meta?.stringCount || null, hasEmbeddedAudio: Boolean(meta?.hasEmbeddedAudio) }] });
            if (!out?.ok) throw new Error(out?.reason || 'not added');
            showToast(`Added "${songTitle}" to Custom Music${target.folderPath ? ' / ' + target.folderPath : ''}`, 'success');
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
            renderLibraryBrowseView(container);
        } catch (err) {
            console.warn('Could not attach dropped file:', err);
            showToast('Error attaching dropped file', 'error');
        }
    };

    // Breadcrumb clicks
    container.querySelector('#bcRoot')?.addEventListener('click', () => {
        pushLibraryNavigationState();
        selectedAlbum = null;
        selectedAlbumFilter = 'all';
        selectedFolderPath = [];
        activeLibraryPane = 'list';
        renderLibraryBrowseView(container);
    });
    container.querySelector('#bcArtist')?.addEventListener('click', () => {
        pushLibraryNavigationState();
        selectedAlbum = null;
        selectedAlbumFilter = 'all';
        selectedFolderPath = [];
        resetCustomFolderViewState();
        renderLibraryBrowseView(container);
    });
    container.querySelectorAll('.bc-folder-segment').forEach(btn => {
        btn.addEventListener('click', () => {
            const idx = parseInt(btn.dataset.segmentIndex, 10);
            if (!isNaN(idx)) {
                pushLibraryNavigationState();
                selectedFolderPath = selectedFolderPath.slice(0, idx + 1);
                resetCustomFolderViewState();
                selectedAlbum = selectedArtist?.albums?.find(a => (a.folderPath || a.title) === selectedFolderPath.join('/')) || null;
                selectedAlbumFilter = selectedAlbum ? selectedAlbum.title : 'all';
                renderLibraryBrowseView(container);
            }
        });
    });

    // Custom Music folder actions: rename/move, delete tabs, delete folder
    container.querySelectorAll('.edit-custom-folder-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const folderPath = btn.dataset.folderPath;
            if (!folderPath) return;
            const { openPathEditCustomFolder } = await import('./pathMoveDialog.js');
            openPathEditCustomFolder({ folderPath }, {
                onSaved: async ({ folderPath: nextFolder } = {}) => {
                    const cur = selectedFolderPath.join('/');
                    if (nextFolder && (cur === folderPath || cur.startsWith(`${folderPath}/`))) {
                        const updated = nextFolder + cur.slice(folderPath.length);
                        selectedFolderPath = updated.split('/').filter(Boolean);
                    }
                    await renderLibraryBrowseView(container, { keepScroll: false });
                }
            });
        });
    });
    container.querySelectorAll('.delete-custom-folder-tabs-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const folderPath = btn.dataset.folderPath;
            if (!folderPath) return;
            const { askDeleteCustomFolderTabs } = await import('./bulkRemoveDialog.js');
            askDeleteCustomFolderTabs(folderPath, { onDone: () => renderLibraryBrowseView(container, { keepScroll: true }) });
        });
    });
    container.querySelectorAll('.delete-custom-folder-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const folderPath = btn.dataset.folderPath;
            if (!folderPath) return;
            const { askDeleteCustomFolder } = await import('./bulkRemoveDialog.js');
            askDeleteCustomFolder(folderPath, {
                onDone: async () => {
                    const cur = selectedFolderPath.join('/');
                    if (cur === folderPath || cur.startsWith(`${folderPath}/`)) {
                        selectedFolderPath = folderPath.split('/').slice(0, -1);
                        selectedAlbum = null;
                        resetCustomFolderViewState();
                    }
                    await renderLibraryBrowseView(container, { keepScroll: false });
                }
            });
        });
    });

    // Custom Music in-folder filter, sort, progressive rendering, and multi-select
    const toggleCustomSelect = (songId, checked, shiftKey = false) => {
        const list = Array.from(container.querySelectorAll('#libSongsList .library-song-row')).map(r => r.dataset.songId).filter(Boolean);
        if (shiftKey && customLastCheckedId && list.includes(customLastCheckedId) && list.includes(songId)) {
            const a = list.indexOf(customLastCheckedId);
            const b = list.indexOf(songId);
            const [lo, hi] = a < b ? [a, b] : [b, a];
            for (let i = lo; i <= hi; i++) {
                if (checked) customSelectedIds.add(list[i]); else customSelectedIds.delete(list[i]);
            }
        } else if (checked) {
            customSelectedIds.add(songId);
        } else {
            customSelectedIds.delete(songId);
        }
        customLastCheckedId = songId;
        container.querySelectorAll('#libSongsList .library-song-row').forEach(r => {
            const on = customSelectedIds.has(r.dataset.songId);
            r.classList.toggle('is-selected', on);
            const cb = r.querySelector('.custom-song-check');
            if (cb) cb.checked = on;
        });
        const countEl = container.querySelector('.custom-select-count');
        if (countEl) countEl.textContent = `${customSelectedIds.size} selected`;
        const moveBtn = container.querySelector('#customBulkMoveBtn');
        const delBtn = container.querySelector('#customBulkDeleteBtn');
        if (moveBtn) moveBtn.disabled = customSelectedIds.size === 0;
        if (delBtn) delBtn.disabled = customSelectedIds.size === 0;
    };

    container.querySelector('#toggleCustomSelectBtn')?.addEventListener('click', () => {
        customSelectMode = !customSelectMode;
        customSelectedIds.clear();
        customLastCheckedId = null;
        renderLibraryBrowseView(container, { keepScroll: true });
    });

    container.querySelector('#customSelectAllBtn')?.addEventListener('click', () => {
        const allIds = Array.from(container.querySelectorAll('#libSongsList .library-song-row')).map(r => r.dataset.songId).filter(Boolean);
        const allSelected = allIds.length > 0 && allIds.every(id => customSelectedIds.has(id));
        if (allSelected) customSelectedIds.clear();
        else allIds.forEach(id => customSelectedIds.add(id));
        renderLibraryBrowseView(container, { keepScroll: true });
    });

    container.querySelector('#customBulkMoveBtn')?.addEventListener('click', async () => {
        if (customSelectedIds.size === 0) return;
        const { openPathMoveSongs } = await import('./pathMoveBulk.js');
        openPathMoveSongs([...customSelectedIds], {
            currentFolder: selectedFolderPath.join('/'),
            onMoved: () => {
                customSelectMode = false;
                customSelectedIds.clear();
                customLastCheckedId = null;
                renderLibraryBrowseView(container, { keepScroll: false });
            }
        });
    });

    container.querySelector('#customBulkDeleteBtn')?.addEventListener('click', async () => {
        if (customSelectedIds.size === 0) return;
        const { askDeleteSongs } = await import('./bulkRemoveDialog.js');
        askDeleteSongs([...customSelectedIds], {
            onDone: () => {
                customSelectMode = false;
                customSelectedIds.clear();
                customLastCheckedId = null;
                renderLibraryBrowseView(container, { keepScroll: false });
            }
        });
    });

    bindFilterSortToolbar(container, {
        inputId: 'customFolderFilterInput',
        clearId: 'customFolderFilterClearBtn',
        selectId: 'customFolderSortSelect',
        showMoreId: 'customShowMoreBtn',
        setFilter: (v) => { customFolderFilter = v; },
        setSort: (v) => {
            customFolderSort = v || 'title';
            writeSortPref(CUSTOM_FOLDER_SORT_KEY, customFolderSort);
        },
        onResetLimit: () => { customVisibleLimit = CUSTOM_PAGE_SIZE; },
        onShowMore: () => {
            customVisibleLimit += 200;
            renderLibraryBrowseView(container, { keepScroll: true });
        },
        rerender: () => renderLibraryBrowseView(container, { keepScroll: false })
    });
    bindFilterSortToolbar(container, {
        inputId: 'artistDetailFilterInput',
        clearId: 'artistDetailFilterClearBtn',
        selectId: 'artistDetailSortSelect',
        showMoreId: 'artistShowMoreBtn',
        setFilter: (v) => { artistDetailFilter = v; },
        setSort: (v) => {
            artistDetailSort = v || 'album';
            writeSortPref(ARTIST_DETAIL_SORT_KEY, artistDetailSort);
        },
        onResetLimit: () => { artistVisibleLimit = CUSTOM_PAGE_SIZE; },
        onShowMore: () => {
            artistVisibleLimit += 200;
            renderLibraryBrowseView(container, { keepScroll: true, keepSongsScroll: true });
        },
        rerender: () => renderLibraryBrowseView(container, { keepScroll: true, keepSongsScroll: false })
    });
    bindFilterSortToolbar(container, {
        inputId: 'artistsListFilterInput',
        clearId: 'artistsListFilterClearBtn',
        selectId: 'artistsListSortSelect',
        setFilter: (v) => { artistsListFilter = v; },
        setSort: (v) => {
            artistsListSort = v || 'name';
            writeSortPref(ARTISTS_LIST_SORT_KEY, artistsListSort);
        },
        rerender: () => renderLibraryBrowseView(container, { keepScroll: true, keepSongsScroll: true })
    });

    if (customSelectMode) {
        container.querySelectorAll('#libSongsList .custom-song-check').forEach(cb => {
            cb.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleCustomSelect(cb.dataset.songId, cb.checked, e.shiftKey);
            });
        });
    }

    container.querySelector('#bcTuningRoot')?.addEventListener('click', () => {
        pushLibraryNavigationState();
        selectedTuning = null;
        renderLibraryBrowseView(container);
    });

    // Pinned songs group
    container.querySelector('#libPinnedGroupBtn')?.addEventListener('click', () => {
        pushLibraryNavigationState();
        pinnedGroupSelected = true;
        activeLibraryPane = 'songs';
        renderLibraryBrowseView(container, { keepScroll: true });
    });


    // Recents group
    container.querySelector('#libRecentsGroupBtn')?.addEventListener('click', () => {
        pushLibraryNavigationState();
        pinnedGroupSelected = 'recents';
        activeLibraryPane = 'songs';
        renderLibraryBrowseView(container, { keepScroll: true });
    });
    if (container.querySelector('#recentsList')) bindRecentRows(container, () => renderLibraryBrowseView(container, { keepScroll: true, keepSongsScroll: true }));

    // Artist card clicks
    container.querySelectorAll('.artist-card').forEach(card => {
        card.addEventListener('click', (e) => {
            if (e.target.closest('.pin-artist-btn')) return;
            clearCardInteractionState(card);
            pushLibraryNavigationState();
            const artistName = card.dataset.artistName;
            selectedArtist = artists.find(a => a.name === artistName);
            pinnedGroupSelected = false;
            selectedAlbum = null;
            selectedAlbumFilter = 'all';
            selectedFolderPath = [];
            activeLibraryPane = 'songs';
            renderLibraryBrowseView(container, { keepScroll: true });
        });
    });

    // Toggle Pin Artist
    container.querySelectorAll('.pin-artist-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const artistName = btn.dataset.artistName;
            const { pinned, ok } = await toggleArtistPinnedChecked(artistName);
            if (ok) showToast(pinned ? `Pinned ${artistName}` : `Unpinned ${artistName}`, 'info');
            renderLibraryBrowseView(container, { keepScroll: true, keepSongsScroll: true });
        });
    });

    // Discography shelf clicks
    container.querySelectorAll('.discography-shelf [data-album-filter]').forEach(btn => {
        btn.addEventListener('click', () => {
            const filterVal = btn.dataset.albumFilter;
            selectedAlbumFilter = filterVal;
            if (filterVal !== 'all' && filterVal !== 'other') {
                selectedAlbum = selectedArtist?.albums?.find(a => a.title === filterVal) || null;
            } else {
                selectedAlbum = null;
            }
            renderLibraryBrowseView(container, { keepScroll: true });
        });
    });

    // Tuning card clicks & back button
    container.querySelectorAll('.tuning-card').forEach(card => {
        const selectCard = () => {
            clearCardInteractionState(card);
            pushLibraryNavigationState();
            const tuningKey = card.dataset.tuningKey || card.dataset.tuningName;
            selectedTuning = tuningKey;
            activeLibraryPane = 'songs';
            renderLibraryBrowseView(container, { keepScroll: true });
        };
        card.addEventListener('click', (e) => {
            if (e.target.closest('.edit-tuning-btn')) return;
            selectCard();
        });
        card.addEventListener('keydown', (e) => {
            if (e.target === card && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                selectCard();
            }
        });
    });

    container.querySelector('#tuningsBackBtn')?.addEventListener('click', () => {
        handleBack();
    });

    // Edit tuning name buttons (in grid cards and detail header)
    container.querySelectorAll('.edit-tuning-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const key = btn.dataset.tuningKey;
            if (!key) return;
            const info = getTuningInfo(key) || { key, notes: key, displayName: key, defaultName: key };
            openThemedInputModal({
                title: 'Edit Tuning Name',
                subtitle: `Tuning Notes: ${info.notes} (${info.key})`,
                icon: 'bi-pencil-square',
                inputLabel: 'Tuning Display Name',
                placeholder: `e.g. ${info.defaultName || info.notes}`,
                initialValue: info.displayName,
                confirmText: 'Save Name',
                onConfirm: async (newName) => {
                    setCustomTuningName(key, newName);
                    await renderLibraryBrowseView(container);
                }
            });
        });
    });

    // Album / Subfolder card clicks & drag-and-drop
    container.querySelectorAll('.album-card, .custom-folder-row').forEach(card => {
        const folderName = card.dataset.folderName || card.dataset.albumTitle;

        card.addEventListener('click', (e) => {
            if (e.target.closest('.dropdown, button')) return;
            clearCardInteractionState(card);
            pushLibraryNavigationState();
            if (selectedArtist?.isCustom) {
                resetCustomFolderViewState();
                selectedFolderPath.push(folderName);
                selectedAlbum = selectedArtist?.albums?.find(a => (a.folderPath || a.title) === selectedFolderPath.join('/')) || null;
            } else {
                selectedAlbum = selectedArtist?.albums?.find(a => a.title === folderName);
                selectedFolderPath = [folderName];
            }
            renderLibraryBrowseView(container);
        });

        const targetAlbum = selectedArtist?.albums?.find(a => (a.folderPath || a.title) === folderName);
        if (targetAlbum) {
            card.addEventListener('dragenter', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!canAcceptTabDrop(e)) {
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
                    return;
                }
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
                card.classList.add('album-drop-active');
            });

            card.addEventListener('dragover', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!canAcceptTabDrop(e)) {
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
                    card.classList.remove('album-drop-active');
                    return;
                }
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
                if (!card.classList.contains('album-drop-active')) {
                    card.classList.add('album-drop-active');
                }
            });

            card.addEventListener('dragleave', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!card.contains(e.relatedTarget)) {
                    card.classList.remove('album-drop-active');
                }
            });

            card.addEventListener('drop', async (e) => {
                e.preventDefault();
                e.stopPropagation();
                card.classList.remove('album-drop-active');

                const files = Array.from(e.dataTransfer?.files || []);
                if (files.length === 0) return;

                let attachedCount = 0;
                for (const file of files) {
                    const matchedSong = matchSongInAlbum(targetAlbum.songs, file.name);
                    if (matchedSong) {
                        const ok = await attachFileToSong(file, matchedSong.id);
                        if (ok) attachedCount++;
                    } else if (targetAlbum.songs?.length > 0) {
                        const ok = await attachFileToSong(file, targetAlbum.songs[0].id);
                        if (ok) attachedCount++;
                    } else {
                        if (!(await isSupportedTabFile(file))) {
                            showToast(`"${file.name}" is not a supported tab file (.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak)`, 'warning');
                        }
                    }
                }

                if (attachedCount > 0) {
                    await renderLibraryBrowseView(container);
                }
            });
        }
    });

    // Search / Filter setup
    setupLibraryFilter(container, { hierarchy, artists, selectedArtist, selectedAlbum, selectedTuning, pinnedSongs: hierarchy.pinnedSongs || [] });

    // Song actions & album tab actions
    setupSongRowActions(container);

    // Hydrate cached images
    hydrateCachedImages(container);
    if (keepScroll && container) {
        container.scrollTop = savedScroll;
        const listPaneEl = container.querySelector('.pane.list');
        if (listPaneEl && savedListPaneScroll) listPaneEl.scrollTop = savedListPaneScroll;
        const listScrollEl = container.querySelector('.pane.list .pane-scroll');
        if (listScrollEl && savedListScroll) listScrollEl.scrollTop = savedListScroll;
        const songsPaneEl = container.querySelector('.pane.songs');
        if (songsPaneEl && savedSongsPaneScroll) songsPaneEl.scrollTop = savedSongsPaneScroll;
        const songsScrollEl = container.querySelector('.pane.songs .pane-scroll');
        if (songsScrollEl && savedSongsScroll) songsScrollEl.scrollTop = savedSongsScroll;
    }
}

const LIBRARY_TABS = [
    { id: 'library', label: 'Library', title: 'Browse your tab library', icon: 'mt-ico mt-ico-library' },
    { id: 'setlists', label: 'Setlists', title: 'Build and play setlists of tabs', icon: 'mt-ico mt-ico-setlists' },
    { id: 'tools', label: 'Tools', title: 'Tuner, metronome, reference library and Jam', icon: 'bi-grid-3x3-gap' },
    { id: 'tunings', label: 'Tunings', title: 'Browse songs by guitar and bass tuning', icon: 'bi-sliders' }
];

// A browser without its library flag (libraryHere.js) has Open and Tools: no library, no setlists
const OPEN_TAB = { id: 'library', label: 'Open', title: 'Open a tab file', icon: 'bi-folder2-open' };
const libraryTabs = () => (libraryHere() ? LIBRARY_TABS : [OPEN_TAB, ...LIBRARY_TABS.filter((t) => t.id === 'tools')]);

// Desktop view switcher shared by every library page header (phones use the bottom nav instead)
export function libraryViewSwitchHtml(activeTab = null) {
    return `<div class="hud-pill-group lib-view-switch" role="group" aria-label="Library views">
      ${libraryTabs().filter(t => t.id !== 'tunings').map(t => `<button type="button" class="btn btn-sm ${t.id === activeTab ? 'active' : ''}" data-lib-tab="${t.id}" title="${t.title}"><i class="${t.icon}"></i><span class="lib-view-switch-label">${t.label}</span></button>`).join('')}
    </div>`;
}

// Shared chrome for every library view: centered view switcher, then its own search box, then (below, via
// libraryListToolbarHtml) a count on the left and the primary action on the right.
export function libraryHeaderHtml({ activeTab, searchId, clearId, placeholder, searchLabel, searchDisabled = false, showSearch = true }) {
    if (!placeholder || placeholder === 'Search your library') {
        placeholder = 'Search any artist, song, or album';
    }
    const switchRow = `<div class="lib-view-switch-row">${libraryViewSwitchHtml(activeTab)}</div>`;
    // Without the field in the page, the native search field (nativeTabBar.js) is hidden too
    if (!showSearch) return switchRow;
    return `${switchRow}
      <div class="library-search-box mb-3">
        <div class="library-search-bar">
          <i class="bi-search search-icon"></i>
          <input type="text" class="search-input" id="${searchId}" placeholder="${placeholder}" autocomplete="off" spellcheck="false" aria-label="${searchLabel}" ${searchDisabled ? 'disabled' : ''}>
          <button class="search-clear-btn" type="button" id="${clearId}" title="Clear search" aria-label="Clear search" style="display: none;">
            <i class="bi-x-lg"></i>
          </button>
          <kbd class="search-key-hint" aria-hidden="true">/</kbd>
          <button class="search-close-btn" type="button" aria-label="Close search">Cancel</button>
        </div>
      </div>`;
}

// "/" focuses the library search from anywhere that is not a text field (one listener for the app)
let librarySearchShortcutBound = false;
function bindLibrarySearchShortcut() {
    if (librarySearchShortcutBound || typeof document === 'undefined') return;
    librarySearchShortcutBound = true;
    document.addEventListener('keydown', (e) => {
        if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
        const t = e.target;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        if (document.querySelector('.library-page-view .library-search-bar .search-input:not([disabled])') && focusNativeSearch()) {
            e.preventDefault();
            return;
        }
        const input = document.querySelector('.library-page-view .library-search-bar .search-input:not([disabled])');
        if (!input || input.offsetParent === null) return;
        e.preventDefault();
        input.focus();
        input.select();
    });
}
bindLibrarySearchShortcut();


/** The folder menu beside Custom Music or a Custom Music folder's title. */
function customFolderMenuHtml(folderPath, songs, bookPdfs = []) {
    const isFolder = Boolean(folderPath);
    const hasTabs = (songs || []).some(songHasTabContent) || (bookPdfs || []).length > 0;
    const data = isFolder ? `data-folder-path="${escapeHtml(folderPath)}"` : '';
    return `
        <div class="dropdown flex-shrink-0">
          <button class="btn btn-sm btn-theme-icon text-muted dropdown-toggle" type="button" data-dropdown-toggle aria-expanded="false" title="Folder options" aria-label="Folder options">
            <i class="bi-three-dots"></i>
          </button>
          <ul class="dropdown-menu dropdown-menu-end theme-dropdown-menu">
            <li><h6 class="dropdown-header">Add book</h6></li>
            ${addTabProviderItemsHtml('import-album-tab-btn')}
            ${isFolder ? `
              <li><hr class="dropdown-divider"></li>
              <li><button class="dropdown-item small edit-custom-folder-btn" ${data}>Rename or move folder</button></li>
              ${hasTabs ? `<li><button class="dropdown-item small text-danger delete-custom-folder-tabs-btn" ${data}>Delete all tabs</button></li>` : ''}
              <li><button class="dropdown-item small text-danger delete-custom-folder-btn" ${data}>Delete folder</button></li>
            ` : ''}
          </ul>
        </div>`;
}

/** The artist page's menu, beside the name. It looks at the whole artist, songs a view setting hides included. */
function artistMenuHtml(hierarchy, artistName) {
    const artist = hierarchy.artists.find((a) => a.name === artistName);
    if (!artist) return '';
    const songs = [...(artist.songs || []), ...(artist.albums || []).flatMap((a) => a.songs || [])];
    const hasTabs = songs.some(songHasTabContent) || (artist.albums || []).some((a) => a.tabOptions?.length);
    const item = (cls, label) => `<li><button class="dropdown-item small ${cls}" data-artist-name="${escapeHtml(artist.name)}">${label}</button></li>`;
    return `
        <div class="dropdown flex-shrink-0">
          <button class="btn btn-sm btn-theme-icon text-muted dropdown-toggle" type="button" data-dropdown-toggle aria-expanded="false" title="Artist options" aria-label="Artist options">
            <i class="bi-three-dots"></i>
          </button>
          <ul class="dropdown-menu dropdown-menu-end theme-dropdown-menu">
            ${songs.some(songNeedsTabSearch) ? item('artist-bulk-search-btn', 'Bulk tab search') : ''}
            ${songs.some(songNeedsAudioSearch) ? item('artist-bulk-audio-btn', 'Bulk audio search') : ''}
            ${item('explore-artist-albums-btn', 'Releases')}
            <li><hr class="dropdown-divider"></li>
            ${item('edit-artist-btn', 'Edit artist')}
            <li><hr class="dropdown-divider"></li>
            ${hasTabs ? item('text-danger delete-artist-tabs-btn', 'Delete all tabs') : ''}
            ${item('text-danger delete-artist-btn', 'Delete artist')}
          </ul>
        </div>`;
}

// Two-pane songs detail pane header (Artists, Tunings, Setlists, Pinned, Recents)
export function libraryPaneHeadHtml({ backLabel = 'Library', backId = 'paneBackBtn', backAct = '', backClass = '', countText = '', actionsHtml = '', title = '', titleActionsHtml = '' }) {
    const head = `
      <h3 class="pane-head">
        <button class="btn btn-sm btn-ghost in-view-back-btn p-1 px-2 ${backClass}" id="${escapeHtml(backId)}" ${backAct ? `data-act="${escapeHtml(backAct)}"` : ''} type="button"><i class="bi-chevron-left"></i> ${escapeHtml(backLabel)}</button>
        ${countText ? `<span class="tnum ms-auto">${escapeHtml(countText)}</span>` : ''}
        ${actionsHtml}
      </h3>
      ${title ? `
      <div class="pane-head-title artist-head-title">
        <h2 class="text-truncate">${escapeHtml(title)}</h2>
        ${titleActionsHtml}
      </div>` : ''}
    `;
    // With a title, desktop widths lay the head and the title out as one row: name, then count, pin and menu (design.css)
    return title ? `<div class="pane-head-wrap">${head}</div>` : head;
}

const WEB_CTA_COLLAPSED_KEY = 'majestictab_web_cta_collapsed';

export function isWebCtaCollapsed() {
    try {
        return localStorage.getItem(WEB_CTA_COLLAPSED_KEY) === '1';
    } catch {
        return false;
    }
}

export function setWebCtaCollapsed(collapsed) {
    try {
        localStorage.setItem(WEB_CTA_COLLAPSED_KEY, collapsed ? '1' : '0');
    } catch {}
}

export function syncWebCtaCollapseState(banner = document.getElementById('webCtaBanner')) {
    if (!banner) return;
    const collapsed = isWebCtaCollapsed();
    banner.classList.toggle('is-collapsed', collapsed);
    const toggleBtn = banner.querySelector('#webCtaToggleBtn');
    if (toggleBtn) {
        toggleBtn.textContent = collapsed ? 'Expand' : 'Collapse';
        toggleBtn.setAttribute('aria-label', collapsed ? 'Expand banner' : 'Collapse banner');
        toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    }
}

export function toggleWebCtaCollapse(banner = document.getElementById('webCtaBanner')) {
    if (!banner) return;
    const isNowCollapsed = !banner.classList.contains('is-collapsed');
    setWebCtaCollapsed(isNowCollapsed);
    syncWebCtaCollapseState(banner);
}

function bindWebCtaEvents(banner) {
    if (!banner || banner.dataset.ctaBound) return;
    banner.dataset.ctaBound = '1';
    banner.addEventListener('click', (e) => {
        if (e.target.closest('#webCtaToggleBtn')) {
            toggleWebCtaCollapse(banner);
        }
    });
}

export function webCtaBannerHtml() {
    if (typeof window !== 'undefined' && (window.__TAURI__ || isWebRemote())) return '';
    const collapsed = isWebCtaCollapsed();
    return `
    <section class="web-cta-banner${collapsed ? ' is-collapsed' : ''}" id="webCtaBanner" aria-label="Install MajesticTab">
      <div class="web-cta-content">
        <div class="web-cta-title">The web version is limited</div>
        <div class="web-cta-desc">Tabs open here, then they're gone when you close the page. The app keeps a library with your recordings and mappings. It also splits recordings into stems to play along with and hosts jams with friends.</div>
      </div>
      <div class="web-cta-actions">
        <a href="https://majestictab.zathu.net/#download" target="_blank" rel="noopener noreferrer" class="btn btn-sm btn-theme-primary web-cta-btn">Get the app</a>
        <button type="button" class="web-cta-toggle-btn" id="webCtaToggleBtn" aria-label="${collapsed ? 'Expand banner' : 'Collapse banner'}" aria-expanded="${collapsed ? 'false' : 'true'}">${collapsed ? 'Expand' : 'Collapse'}</button>
      </div>
    </section>`;
}

export function syncWebCtaBanner(page = document.getElementById('libraryPage')) {
    if (!page) return;
    if (typeof window !== 'undefined' && (window.__TAURI__ || isWebRemote())) {
        document.getElementById('webCtaBanner')?.remove();
        return;
    }
    let banner = document.getElementById('webCtaBanner');
    if (!banner) {
        const temp = document.createElement('div');
        temp.innerHTML = webCtaBannerHtml();
        banner = temp.firstElementChild;
        if (!banner) return;
    }
    bindWebCtaEvents(banner);
    syncWebCtaCollapseState(banner);

    // Confine CTA banner to the detail stage on two-menu / split views
    const setPage = page.querySelector('.setshell .setpage');
    if (setPage) {
        if (banner.parentElement !== setPage || banner !== setPage.firstElementChild) {
            setPage.prepend(banner);
        }
    } else {
        const content = document.getElementById('libraryModalContent');
        if (content && content.parentNode === page) {
            if (banner.parentElement !== page || banner.nextElementSibling !== content) {
                page.insertBefore(banner, content);
            }
        } else if (banner.parentElement !== page || banner !== page.firstElementChild) {
            page.prepend(banner);
        }
    }
}

// Centered page title for library pages that are not a switcher tab (Open File, Add Music)
export function libraryPageTitleHtml({ icon, title, subtitle = '' }) {
    return `<div class="library-page-title" data-tauri-drag-region>
        <h5 class="library-page-title-text" data-tauri-drag-region>${title}</h5>
        ${subtitle ? `<p class="library-page-title-sub" data-tauri-drag-region>${subtitle}</p>` : ''}
      </div>`;
}

// Same icon, title, message and button sizes for every "nothing here yet" state
export function libraryEmptyStateHtml({ icon, title, message, actionsHtml = '' }) {
    return `<div class="library-empty py-5 text-muted">
          <h6 class="text-white fw-semibold">${title}</h6>
          <p class="text-muted ${actionsHtml ? 'mb-3' : 'mb-0'}">${message}</p>
          ${actionsHtml ? `<div class="d-flex gap-2 flex-wrap">${actionsHtml}</div>` : ''}
        </div>`;
}

export function libraryReadErrorHtml() {
    const syncHint = isIcloudDriveSupported()
        ? 'If you keep your library in a folder synced by iCloud Drive or another sync provider, choose that folder again in Settings.'
        : 'If you keep your library in a synced folder, choose that folder again in Settings.';
    return `
    <div class="empty-welcome-container" role="region" aria-label="Library could not be read">
      <div class="empty-welcome-hero">
        <h2 class="empty-welcome-title">The library could not be read</h2>
        <p class="empty-welcome-sub">Your library folder could not be opened. ${syncHint}</p>
        <div class="lib-read-error-actions">
          <button type="button" class="btn btn-sm btn-theme-primary px-4" id="libReadErrorChooseBtn">Choose library folder</button>
          <button type="button" class="btn btn-sm btn-theme-outline px-3" id="libReadErrorRetryBtn">Try again</button>
        </div>
      </div>
    </div>`;
}

// Welcomes and handholds new users when the library is empty
export function libraryEmptyWelcomeHtml({ title, subtitle }) {
    const syncFolderDesc = isIcloudDriveSupported()
        ? 'Open a library you already keep in iCloud Drive or another cloud storage location'
        : 'Open a library you already keep in a cloud storage location';
    return `
    <div class="empty-welcome-container" role="region" aria-label="Welcome and getting started">
      <div class="empty-welcome-hero">
        <h2 class="empty-welcome-title">${title}</h2>
        <p class="empty-welcome-sub">${subtitle}</p>
        <p class="empty-welcome-sub">Search above for a song, artist or album to add tracks to your library. That organizes your music but does not include tab files. You add those afterward.</p>
      </div>

      <div class="empty-welcome-section">
        <div class="empty-section-header">Other ways to get started</div>
        <div class="empty-action-list" role="list">
          
          <div class="empty-action-row" id="emptyStateOpenFileBtn" role="button" tabindex="0" aria-label="Open a single file: Play a tab without adding it to your library">
            <div class="empty-action-icon flex-shrink-0" aria-hidden="true">
              <i class="bi-file-earmark-music"></i>
            </div>
            <div class="empty-action-content">
              <div class="empty-action-title">Open a single file</div>
              <div class="empty-action-desc">Play a tab without adding it to your library</div>
            </div>
            <i class="bi-chevron-right empty-action-chevron flex-shrink-0" aria-hidden="true"></i>
          </div>

          <div class="empty-action-row" id="emptyStateBulkImportBtn" role="button" tabindex="0" aria-label="Import a folder of tabs: Scan and auto-match an entire directory of .gp*, PDF, text, or .mpak files">
            <div class="empty-action-icon flex-shrink-0" aria-hidden="true">
              <i class="bi-folder-symlink"></i>
            </div>
            <div class="empty-action-content">
              <div class="empty-action-title">Import a folder of tabs</div>
              <div class="empty-action-desc">Scan and auto-match an entire directory of .gp*, PDF, text, or .mpak files</div>
            </div>
            <i class="bi-chevron-right empty-action-chevron flex-shrink-0" aria-hidden="true"></i>
          </div>

          <div class="empty-action-row" id="emptyStateSyncFolderBtn" role="button" tabindex="0" aria-label="Choose a synced library folder: ${syncFolderDesc}">
            <div class="empty-action-icon flex-shrink-0" aria-hidden="true">
              <i class="bi-arrow-repeat"></i>
            </div>
            <div class="empty-action-content">
              <div class="empty-action-title">Choose a synced library folder</div>
              <div class="empty-action-desc">${syncFolderDesc}</div>
            </div>
            <i class="bi-chevron-right empty-action-chevron flex-shrink-0" aria-hidden="true"></i>
          </div>

          <div class="empty-action-row" id="emptyStateRestoreBtn" role="button" tabindex="0" aria-label="Restore from a backup file: Open a .mtbackup file made with Backup">
            <div class="empty-action-icon flex-shrink-0" aria-hidden="true">
              <i class="bi-cloud-arrow-down"></i>
            </div>
            <div class="empty-action-content">
              <div class="empty-action-title">Restore from a backup file</div>
              <div class="empty-action-desc">Open a .mtbackup file made with Backup</div>
            </div>
            <i class="bi-chevron-right empty-action-chevron flex-shrink-0" aria-hidden="true"></i>
          </div>

          <div class="empty-action-row" id="emptyStateCustomSongBtn" role="button" tabindex="0" aria-label="Add custom music: Name your own song or exercise, then attach a tab file">
            <div class="empty-action-icon flex-shrink-0" aria-hidden="true">
              <i class="bi-file-earmark-plus"></i>
            </div>
            <div class="empty-action-content">
              <div class="empty-action-title">Add custom music</div>
              <div class="empty-action-desc">Name your own song or exercise, then attach a tab file</div>
            </div>
            <i class="bi-chevron-right empty-action-chevron flex-shrink-0" aria-hidden="true"></i>
          </div>

          <div class="empty-action-row" id="emptyStateClasstabBtn" role="button" tabindex="0" aria-label="Explore classical guitar library: Browse over 3,000 built-in classical guitar tabs and studies">
            <div class="empty-action-icon flex-shrink-0" aria-hidden="true">
              <i class="bi-music-note-beamed"></i>
            </div>
            <div class="empty-action-content">
              <div class="empty-action-title">Explore classical guitar library</div>
              <div class="empty-action-desc">Browse over 3,000 built-in classical guitar tabs and studies</div>
            </div>
            <i class="bi-chevron-right empty-action-chevron flex-shrink-0" aria-hidden="true"></i>
          </div>

          <div class="empty-action-row" id="emptyStateToolsBtn" role="button" tabindex="0" aria-label="Practice and reference tools: Chord library, scales, circle of fifths, tuner, and metronome">
            <div class="empty-action-icon flex-shrink-0" aria-hidden="true">
              <i class="bi-grid-3x3-gap"></i>
            </div>
            <div class="empty-action-content">
              <div class="empty-action-title">Practice and reference tools</div>
              <div class="empty-action-desc">Chord library, scales, circle of fifths, tuner, and metronome</div>
            </div>
            <i class="bi-chevron-right empty-action-chevron flex-shrink-0" aria-hidden="true"></i>
          </div>

          <a class="empty-action-row" href="https://majestictab.zathu.net/guide/" target="_blank" rel="noopener noreferrer" aria-label="Read the user guide: Learn how to add tabs, read and practice them, and play with other people">
            <div class="empty-action-icon flex-shrink-0" aria-hidden="true">
              <i class="bi-book"></i>
            </div>
            <div class="empty-action-content">
              <div class="empty-action-title">Read the user guide</div>
              <div class="empty-action-desc">Learn how to add tabs, read and practice them, and play with other people</div>
            </div>
            <i class="bi-box-arrow-up-right empty-action-chevron flex-shrink-0" aria-hidden="true"></i>
          </a>

        </div>
      </div>
    </div>
    `;
}

// Introduces setlists when there are none: what they are for, and the one button that makes the first
export function setlistsEmptyWelcomeHtml() {
    const row = (title, desc) => `
          <div class="empty-info-row" role="listitem">
            <div class="empty-action-content">
              <div class="empty-action-title">${title}</div>
              <div class="empty-action-desc">${desc}</div>
            </div>
          </div>`;
    return `
    <div class="empty-welcome-container" role="region" aria-label="About setlists">
      <div class="empty-welcome-hero">
        <h2 class="empty-welcome-title">Setlists</h2>
        <p class="empty-welcome-sub">Put songs in order for a gig, a lesson or a practice session, and play straight through.</p>
        <div class="empty-welcome-cta-group">
          <button type="button" class="btn btn-theme-primary empty-primary-btn" id="newSetlistBtn">New setlist</button>
        </div>
      </div>
      <div class="empty-welcome-section">
        <div class="empty-action-list" role="list">${row('Songs in your order', 'Add from your library, recents or tunings, then move them up or down.')}${row('Know the set before you play it', 'See the total time and tuning changes for the whole set.')}${row('Play straight through', 'Start set opens each tab in turn, with Previous and Next to move between songs.')}
        </div>
      </div>
    </div>`;
}

// Count on the left, primary action (plus any secondary controls) on the right
export function libraryListToolbarHtml({ count = '', leftHtml = '', actionsHtml = '' }) {
    const trimmedActions = (actionsHtml || '').trim();
    return `<div class="library-list-toolbar">
        <div class="d-flex align-items-center gap-2 min-w-0">${leftHtml}<span class="small text-white-50">${count}</span></div>
        <div class="d-flex align-items-center gap-2 flex-shrink-0"${trimmedActions ? '' : ' style="display: none !important;"'}>${trimmedActions}</div>
      </div>`;
}

// Search for the two-pane pages (setlists, tunings): cards on the left that do not match are hidden, the
// selection moves to the first match, and the right pane keeps showing the selected card's rows, filtered.
// Cards carry data-name and data-search (name plus the songs inside) in lower case.
const twoPaneFilterQueries = {};
export function bindTwoPaneFilter(container, { inputId, clearId, key, cardSelector, rowSelector }) {
    const input = container.querySelector('#' + inputId);
    const clear = container.querySelector('#' + clearId);
    if (!input) return;
    const apply = () => {
        const q = input.value.trim().toLowerCase();
        twoPaneFilterQueries[key] = input.value;
        if (clear) clear.style.display = q ? 'inline-flex' : 'none';
        container.querySelectorAll('.library-filter-empty-msg').forEach(el => el.remove());
        const cards = [...container.querySelectorAll(cardSelector)];
        cards.forEach(card => card.classList.toggle('lib-filter-hidden', Boolean(q) && !(card.dataset.search || '').includes(q)));
        const visible = cards.filter(c => !c.classList.contains('lib-filter-hidden'));
        const count = container.querySelector('.pane.list .pane-head .tnum');
        if (count) {
            if (count.dataset.total === undefined) count.dataset.total = count.textContent;
            count.textContent = q ? `(${visible.length})` : count.dataset.total;
        }
        const current = cards.find(c => c.getAttribute('aria-current') === 'true');
        if (q && current && current.classList.contains('lib-filter-hidden') && visible.length) { visible[0].click(); return; }
        const nameHit = !q || (current?.dataset.name || '').includes(q);
        const rows = container.querySelectorAll(rowSelector);
        let shown = 0;
        rows.forEach(row => {
            const hit = nameHit || (row.textContent || '').toLowerCase().includes(q);
            row.classList.toggle('lib-filter-hidden', !hit);
            if (hit) shown++;
        });
        const note = (host, text) => {
            if (!host) return;
            const el = document.createElement('div');
            el.className = 'library-filter-empty-msg text-center py-4 text-muted';
            el.textContent = text;
            host.appendChild(el);
        };
        if (q && !visible.length) note(container.querySelector('.pane.list .pane-scroll'), `Nothing matches "${input.value.trim()}". Clear the search to see everything.`);
        else if (q && rows.length && !shown) note(container.querySelector('.pane.songs .pane-scroll'), 'Nothing matches that search.');
    };
    input.addEventListener('input', apply);
    clear?.addEventListener('click', () => { input.value = ''; apply(); input.focus(); });
    // After the caller has attached its card click handlers, so moving the selection can click a card
    if (twoPaneFilterQueries[key] && !input.disabled) { input.value = twoPaneFilterQueries[key]; queueMicrotask(apply); }
}

// Client-side filter for simple list views (setlists, recents)
export function bindListFilter(container, { inputId, clearId, rowSelector, emptyId }) {
    const input = container.querySelector('#' + inputId);
    const clear = container.querySelector('#' + clearId);
    if (!input) return;
    const apply = () => {
        const q = input.value.trim().toLowerCase();
        let shown = 0;
        container.querySelectorAll(rowSelector).forEach(row => {
            const hit = !q || row.textContent.toLowerCase().includes(q);
            row.style.display = hit ? '' : 'none';
            if (hit) shown++;
        });
        if (clear) clear.style.display = q ? '' : 'none';
        const empty = emptyId && container.querySelector('#' + emptyId);
        if (empty) empty.style.display = shown === 0 && q ? '' : 'none';
    };
    input.addEventListener('input', apply);
    clear?.addEventListener('click', () => { input.value = ''; apply(); input.focus(); });
}

function getActiveLibraryTab() {
    if (activeView === 'library') return 'library'; // the Tunings browse is still the Library destination
    return activeView === 'setlists' || activeView === 'recents' || activeView === 'tools' || activeView === 'settings' ? activeView : null;
}

// Shared by the desktop view switcher and the phone bottom nav
export async function goLibraryTab(tab) {
    // Choosing a destination always starts it fresh: a search typed there is cleared
    libraryFilterQuery = '';
    searchSubView = null;
    if (tab && twoPaneFilterQueries[tab]) twoPaneFilterQueries[tab] = '';
    if (tab === 'setlists' || tab === 'recents' || tab === 'tools' || tab === 'settings') {
        if (activeView !== tab) await switchView(tab);
        else { activeLibraryPane = 'list'; await renderLibraryModal(); }
        return;
    }
    tuningsArtistFilter = '';
    const wantTunings = tab === 'tunings';
    const alreadyThere = activeView === 'library' && (libraryBrowseMode === 'tunings') === wantTunings;
    if (!alreadyThere) pushLibraryNavigationState();
    activeView = 'library';
    libraryBrowseMode = wantTunings ? 'tunings' : 'artists';
    activeLibraryPane = 'list';
    selectedArtist = null;
    pinnedGroupSelected = null;
    selectedAlbum = null;
    selectedFolderPath = [];
    selectedTuning = null;
    updateUrl(wantTunings ? 'tunings' : 'library');
    await renderLibraryModal();
}

// Choosing a destination closes whatever dialog, modal or popup is open, even when that destination is already showing.
// Every dialog already closes on Escape, so each visible one is sent that key rather than reaching into its module.
function dismissOpenDialogs() {
    const isOpen = (el) => el.getClientRects().length > 0 && el.getAttribute('aria-hidden') !== 'true';
    const sel = '[role="dialog"][aria-modal="true"], .theme-modal-backdrop';
    for (let i = 0; i < 5; i++) {
        if (![...document.querySelectorAll(sel)].some(isOpen)) break;
        (document.activeElement || document).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    }
}

// Phone-only bottom nav (CSS hides it elsewhere); created once and kept in sync with the active view
function syncLibraryBottomNav() {
    let nav = document.getElementById('libraryBottomNav');
    if (!nav) {
        const tabHtml = (t) => `<button type="button" class="library-nav-tab" data-lib-tab="${t.id}"><i class="${t.icon}"></i><span>${t.label}</span></button>`;
        const tabs = libraryTabs().filter((t) => t.id !== 'tunings'); // Tunings is a Browse by row inside Library, not a destination
        nav = document.createElement('nav');
        nav.id = 'libraryBottomNav';
        nav.className = 'library-bottom-nav';
        nav.setAttribute('aria-label', 'Library');
        nav.setAttribute('data-tauri-drag-region', '');
        // Phones: bottom tab bar. Wide windows: left rail (CSS). Settings sits last; Add music stays in each list's toolbar.
        nav.innerHTML = `${tabs.map(tabHtml).join('')}
          <button type="button" class="library-nav-tab library-nav-settings" id="libraryNavSettingsBtn"><i class="bi-gear"></i><span>Settings</span></button>`;
        nav.addEventListener('click', (e) => {
            // Settings is a destination like the rest: one path, and the view decides what is on screen
            const tab = e.target.closest('[data-lib-tab], #libraryNavSettingsBtn');
            if (!tab) return;
            closeToolsMenu();
            dismissOpenDialogs();
            return goLibraryTab(tab.id === 'libraryNavSettingsBtn' ? 'settings' : tab.dataset.libTab);
        });
        document.body.appendChild(nav);
    }
    // One current destination, Settings included
    const active = getActiveLibraryTab();
    nav.querySelectorAll('[data-lib-tab]').forEach(b => b.classList.toggle('active', b.dataset.libTab === active));
    const settingsBtn = nav.querySelector('#libraryNavSettingsBtn');
    const settingsOpen = active === 'settings';
    settingsBtn?.classList.toggle('active', settingsOpen);
    if (settingsBtn) settingsOpen ? settingsBtn.setAttribute('aria-current', 'page') : settingsBtn.removeAttribute('aria-current');
    // The iOS app shows the system tab bar in its place (iOS 26 and later); this keeps it on the same destination
    initNativeTabBar();
    setNativeTabActive(active);
}

function bindLibraryToolbarEvents(container) {
    // Group by: Artists or Tunings, two ways to slice the same library (no history entry, no back step)
    container.querySelectorAll('[data-lib-groupby]').forEach(btn => btn.addEventListener('click', () => {
        const wantTunings = btn.dataset.libGroupby === 'tunings';
        if ((libraryBrowseMode === 'tunings') === wantTunings) return;
        libraryBrowseMode = wantTunings ? 'tunings' : 'artists';
        libraryFilterQuery = '';
        tuningsArtistFilter = '';
        activeLibraryPane = 'list';
        selectedTuning = null;
        updateUrl(wantTunings ? 'tunings' : 'library', null, false);
        renderLibraryBrowseView(container);
    }));

    container.querySelector('#libTuningArtistSelect')?.addEventListener('change', (e) => {
        tuningsArtistFilter = e.target.value;
        // Stay where the list is scrolled; resetting to the top made the content jump
        renderLibraryBrowseView(container, { keepScroll: true });
    });

    container.querySelector('#libHideNoTabsBtn')?.addEventListener('click', () => {
        setHideNoTabSongsEnabled(!isHideNoTabSongsEnabled());
    });
}

// "5 songs", "1 album": count plus its unit, lowercase, plural unless exactly 1
function formatCount(n, unit) {
    return `${n} ${n === 1 ? unit : `${unit}s`}`;
}

// "5 songs · 2 books" for custom music spaces; the books are left out when there are none
function formatBooksSongsLabel(books, songs) {
    return books > 0 ? `${formatCount(songs, 'song')} · ${formatCount(books, 'book')}` : formatCount(songs, 'song');
}

function renderArtistCard(artist) {
    const isCustomArtist = Boolean(artist.isCustom);
    const albumCount = artist.albums ? artist.albums.length : 0;
    // Custom Music is not an artist: it cannot be pinned, so it shows no pin button or pin mark
    const isPinned = !isCustomArtist && Boolean(artist.pinned ?? isArtistPinned(artist.name));
    const hideNoTabs = isHideNoTabSongsEnabled();
    const artistSongs = hideNoTabs ? (artist.songs || []).filter(songHasTabs) : (artist.songs || []);
    const songCount = artistSongs.length + (artist.albums ? artist.albums.reduce((acc, a) => {
        const aSongs = hideNoTabs ? (a.songs || []).filter(songHasTabs) : (a.songs || []);
        return acc + aSongs.length;
    }, 0) : 0);
    const bookCount = (artist.rootBooks || 0) + (artist.albums ? artist.albums.reduce((acc, a) => acc + (a.tabOptions ? a.tabOptions.length : 0), 0) : 0);
    const collageHtml = renderArtistCollageHtml(artist);
    const isCurrent = selectedArtist && (artist.name === selectedArtist.name || (selectedArtist.artistMbid && artist.artistMbid === selectedArtist.artistMbid));
    return `
    <div class="library-card artist-card p-3 ${isPinned ? 'artist-card-pinned' : ''}" data-artist-name="${escapeHtml(artist.name)}" ${isCurrent ? 'aria-current="true"' : ''} role="button" tabindex="0">
      <div class="d-flex align-items-center gap-3 min-w-0">
        ${collageHtml}
        <div class="min-w-0 flex-grow-1">
          <h6 class="mb-1 fw-bold text-white text-truncate d-flex align-items-center gap-1" title="${escapeHtml(artist.name)}">
            <span>${escapeHtml(artist.name)}</span>
            ${isPinned ? '<i class="bi-pin-angle-fill text-warning small ms-1" title="Pinned artist"></i>' : ''}
          </h6>
          <div class="small text-muted text-truncate">${albumCount > 0 ? `${formatCount(albumCount, isCustomArtist ? 'folder' : 'album')} · ` : ''}${isCustomArtist ? formatBooksSongsLabel(bookCount, songCount) : formatCount(songCount, 'song')}</div>
        </div>
        ${isCustomArtist ? '' : `<button type="button" class="btn btn-sm btn-theme-icon pin-artist-btn ${isPinned ? 'text-warning' : 'text-muted'} flex-shrink-0" data-artist-name="${escapeHtml(artist.name)}" title="${isPinned ? 'Unpin artist' : 'Pin artist'}">
          <i class="bi-pin-angle${isPinned ? '-fill' : ''}"></i>
        </button>`}
        <i class="bi-chevron-right text-muted flex-shrink-0"></i>
      </div>
    </div>
    `;
}

function renderAlbumCard(album, artistName = '') {
    const isCustom = Boolean(album.isCustom);
    const title = album.title || album.name || '';
    const hideNoTabs = isHideNoTabSongsEnabled();
    const songCount = Array.isArray(album.songs)
        ? (hideNoTabs ? album.songs.filter(songHasTabs).length : album.songs.length)
        : (album.songsCount || 0);
    if (isCustom) {
        return `
        <div class="custom-folder-row" data-artist-name="${escapeHtml(artistName)}" data-album-title="${escapeHtml(title)}" data-folder-name="${escapeHtml(title)}" role="button" tabindex="0">
          <i class="bi-folder2 custom-folder-glyph flex-shrink-0" aria-hidden="true"></i>
          <div class="custom-folder-meta min-w-0 flex-grow-1">
            <div class="custom-folder-title text-truncate" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
            <div class="custom-folder-sub text-truncate">${formatBooksSongsLabel(album.booksCount ?? (album.tabOptions ? album.tabOptions.length : 0), songCount)}</div>
          </div>
          ${album.path ? `
            <div class="dropdown flex-shrink-0">
              <button class="btn btn-sm btn-theme-icon text-muted dropdown-toggle" type="button" data-dropdown-toggle aria-expanded="false" title="Folder options" aria-label="Folder options for ${escapeHtml(title)}">
                <i class="bi-three-dots"></i>
              </button>
              <ul class="dropdown-menu dropdown-menu-end theme-dropdown-menu">
                <li><button class="dropdown-item small edit-custom-folder-btn" data-folder-path="${escapeHtml(album.path)}">Rename or move folder</button></li>
                <li><button class="dropdown-item small text-danger delete-custom-folder-tabs-btn" data-folder-path="${escapeHtml(album.path)}">Delete all tabs</button></li>
                <li><button class="dropdown-item small text-danger delete-custom-folder-btn" data-folder-path="${escapeHtml(album.path)}">Delete folder</button></li>
              </ul>
            </div>
          ` : ''}
          <i class="bi-chevron-right custom-folder-chev flex-shrink-0" aria-hidden="true"></i>
        </div>
        `;
    }
    const cover = getSynchronousCachedArtUrl(album.coverUrl) || album.coverUrl || getPlaceholderCoverSvg(title);
    const year = album.year;
    return `
    <div class="library-card album-card p-3" data-artist-name="${escapeHtml(artistName)}" data-album-title="${escapeHtml(title)}" data-folder-name="${escapeHtml(title)}" role="button" tabindex="0">
      <div class="album-card-body d-flex min-w-0">
        <div class="album-cover-container">
          <img loading="lazy" decoding="async" src="${cover}" class="album-cover-img" alt="${escapeHtml(title)}" draggable="false" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(title)}'">
          ${year ? `<span class="badge badge-theme-year position-absolute bottom-0 end-0 m-2 album-year-badge">${year}</span>` : ''}
        </div>
        <div class="album-card-content min-w-0 flex-grow-1">
          <h6 class="mb-1 fw-bold text-truncate" title="${escapeHtml(title)}">${escapeHtml(title)}</h6>
          <div class="small text-muted text-truncate">${artistName ? `<span class="fw-semibold">${escapeHtml(artistName)}</span> · ` : ''}${year ? `${year} · ` : ''}${formatCount(songCount, 'song')}</div>
        </div>
        <i class="bi-chevron-right text-muted flex-shrink-0 album-card-chevron"></i>
      </div>
    </div>
    `;
}

// Text a song's tunings answer to in search: the tuning's name, its notes and its key
function songTuningSearchText(song) {
    const keys = new Set([song.tuning, ...(Array.isArray(song.tunings) ? song.tunings : []), ...((song.tabOptions || []).flatMap(t => [t.tuning, ...(Array.isArray(t.tunings) ? t.tunings : [])]))].filter(Boolean));
    return [...keys].map(k => { const info = getTuningInfo(k); return [k, info?.displayName, info?.notes, info?.key].filter(Boolean).join(' '); }).join(' ').toLowerCase();
}

function setupLibraryFilter(container, context = {}) {
    const filterInput = container.querySelector('#libFilterInput');
    const clearBtn = container.querySelector('#libFilterClearBtn');
    if (!filterInput) return;

    const browseContent = container.querySelector('#libBrowseContent');
    const filterResults = container.querySelector('#libFilteredSearchResults');

    let localTimer = null;
    let catalogTimer = null;
    let searchAbortController = null;
    let activeNavIndex = -1;

    const viewArtistCatalogAlbums = async (artistMbid, artistName, targetContainer, originalQuery) => {
        const fromLibrary = targetContainer?.id !== 'libFilteredSearchResults';
        const backLabel = fromLibrary ? escapeHtml(artistName) : 'Search';
        const goBackFromArtistAlbums = () => {
            if (fromLibrary) {
                handleBack();
            } else {
                searchSubView = null;
                runLocalFilter();
            }
        };
        searchSubView = { type: 'artist-albums', artistMbid, artistName, originalQuery, fromView: fromLibrary ? 'library' : 'search', fromLibrary };
        const thisFetchToken = ++currentExploreArtistToken;

        const spinnerTimer = setTimeout(() => {
            if (thisFetchToken !== currentExploreArtistToken) return;
            targetContainer.innerHTML = `
            <div class="search-artist-albums-view">
              <div class="search-subview-head d-flex align-items-center justify-content-between mb-3">
                <button type="button" class="search-back-btn" id="backToSearchCatalogBtn">
                  <i class="bi-chevron-left" aria-hidden="true"></i> <span>${backLabel}</span>
                </button>
                <div class="d-flex align-items-center gap-2 min-w-0">
                  <span class="fw-semibold text-truncate" style="color: var(--ink);">${escapeHtml(artistName)}</span>
                  <span class="small" style="color: var(--ink2);">· Studio Albums</span>
                </div>
              </div>
              <div class="text-center py-5 text-muted">
                <div class="mt-loader mb-2" role="status"><i></i><i></i><i></i><span class="visually-hidden">Loading…</span></div>
                <div>Loading studio albums for ${escapeHtml(artistName)}…</div>
              </div>
            </div>
            `;

            targetContainer.querySelector('#backToSearchCatalogBtn')?.addEventListener('click', goBackFromArtistAlbums);
        }, 120);

        try {
            const albums = await getArtistAlbums(artistMbid);
            clearTimeout(spinnerTimer);
            if (thisFetchToken !== currentExploreArtistToken) return;

            if (!albums || albums.length === 0) {
                targetContainer.innerHTML = `
                <div class="search-artist-albums-view">
                  <div class="search-subview-head d-flex align-items-center justify-content-between mb-3">
                    <button type="button" class="search-back-btn" id="backToSearchCatalogBtn">
                      <i class="bi-chevron-left" aria-hidden="true"></i> <span>${backLabel}</span>
                    </button>
                  </div>
                  <div class="text-center py-4 text-muted">No studio albums found for ${escapeHtml(artistName)}.</div>
                </div>`;
                targetContainer.querySelector('#backToSearchCatalogBtn')?.addEventListener('click', goBackFromArtistAlbums);
                return;
            }

            const songs = (await folderLibrarySongs()) ?? [];
            const existingAlbumKeys = new Set(songs.map(s => {
                if (s.albumMbid) return `mbid:${s.albumMbid}`;
                return `${(s.artist || '').toLowerCase().trim()}:::${(s.album || '').toLowerCase().trim()}`;
            }));
            const artistLower = artistName.toLowerCase().trim();

            let html = `
            <div class="search-artist-albums-view">
              <div class="search-subview-head d-flex align-items-center justify-content-between mb-3">
                <button type="button" class="search-back-btn" id="backToSearchCatalogBtn">
                  <i class="bi-chevron-left" aria-hidden="true"></i> <span>${backLabel}</span>
                </button>
                <div class="search-subview-title">
                  <span class="search-subview-name">${escapeHtml(artistName)}</span>
                  <span class="search-subview-sub">${albums.length} ${albums.length === 1 ? 'release' : 'releases'} · albums first, then EPs and singles</span>
                </div>
              </div>
              <div class="search-stream-list">
            `;

            // Albums first, then EPs, singles and other types; release order within each group.
            const isPlainAlbum = a => !a.primaryType || /^album$/i.test(a.primaryType);
            const orderedAlbums = [...albums.filter(isPlainAlbum), ...albums.filter(a => !isPlainAlbum(a))];
            for (const alb of orderedAlbums) {
                const isInLib = existingAlbumKeys.has(`mbid:${alb.id}`) || existingAlbumKeys.has(`${artistLower}:::${(alb.title || '').toLowerCase().trim()}`);
                const cover = getSynchronousCachedArtUrl(alb.coverUrl) || alb.coverUrl || getPlaceholderCoverSvg(alb.title);
                html += `
                <div class="search-stream-row search-album-row is-navigable" data-type="artist-album-row" data-album-id="${alb.id}" tabindex="0">
                  <img loading="lazy" decoding="async" src="${cover}" class="shelf-cover flex-shrink-0" style="width: 44px; height: 44px; border-radius: var(--r); object-fit: cover; background: var(--s3);" alt="" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(alb.title)}'">
                  <div class="search-row-meta min-w-0 flex-grow-1">
                    <div class="search-row-title text-truncate">${escapeHtml(alb.title)}</div>
                    <div class="search-row-sub text-truncate">${alb.year ? `${alb.year} · ` : ''}${escapeHtml(alb.primaryType || 'Album')}${isInLib ? ' · <span>In Library</span>' : ''}</div>
                  </div>
                  <div class="search-album-actions d-flex align-items-center gap-2 flex-shrink-0 ms-2">
                    <button type="button" class="btn btn-sm lib-ghost-action view-album-tracks-btn" data-album-id="${alb.id}" data-album-title="${escapeHtml(alb.title)}" title="View tracks">
                      Tracks
                    </button>
                    <button type="button" class="btn btn-sm lib-ghost-action catalog-album-batch-btn" data-album-id="${alb.id}" data-album-title="${escapeHtml(alb.title)}" data-artist-name="${escapeHtml(artistName)}" data-year="${alb.year || ''}" aria-label="Add tabs for this album">
                      Add tabs
                    </button>
                  </div>
                </div>
                `;
            }

            html += `
              </div>
            </div>
            `;

            targetContainer.innerHTML = html;
            hydrateCachedImages(targetContainer);

            targetContainer.querySelector('#backToSearchCatalogBtn')?.addEventListener('click', goBackFromArtistAlbums);

            targetContainer.querySelectorAll('.catalog-album-batch-btn').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    withButtonBusy(btn, 'Opening…', () => openAddTabsForAlbum({
                        id: btn.dataset.albumId,
                        title: btn.dataset.albumTitle,
                        artist: btn.dataset.artistName,
                        year: btn.dataset.year
                    }, btn));
                });
            });

            targetContainer.querySelectorAll('.view-album-tracks-btn').forEach(btn => {
                btn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const albId = btn.dataset.albumId;
                    const alb = albums.find(a => a.id === albId);
                    await exploreAlbumTracklist(albId, targetContainer, { mbid: artistMbid, name: artistName, fromLibrary }, alb ? {
                        title: alb.title,
                        artist: artistName,
                        year: alb.year,
                        coverUrl: alb.coverUrl,
                        primaryType: alb.primaryType
                    } : null);
                });
            });

            targetContainer.querySelectorAll('.search-stream-row[data-type="artist-album-row"]').forEach(row => {
                row.addEventListener('click', (e) => {
                    if (e.target.closest('button, a')) return;
                    const albId = row.dataset.albumId;
                    const alb = albums.find(a => a.id === albId);
                    if (albId) exploreAlbumTracklist(albId, targetContainer, { mbid: artistMbid, name: artistName, fromLibrary }, alb ? {
                        title: alb.title,
                        artist: artistName,
                        year: alb.year,
                        coverUrl: alb.coverUrl,
                        primaryType: alb.primaryType
                    } : null);
                });
            });
        } catch (err) {
            clearTimeout(spinnerTimer);
            if (thisFetchToken !== currentExploreArtistToken) return;
            targetContainer.innerHTML = `
            <div class="search-artist-albums-view">
              <div class="search-subview-head d-flex align-items-center justify-content-between mb-3">
                <button type="button" class="search-back-btn" id="backToSearchCatalogBtn">
                  <i class="bi-chevron-left" aria-hidden="true"></i> <span>${backLabel}</span>
                </button>
              </div>
              <div class="text-danger py-4 text-center">Failed to load studio albums: ${escapeHtml(err.message)}</div>
            </div>`;
            targetContainer.querySelector('#backToSearchCatalogBtn')?.addEventListener('click', goBackFromArtistAlbums);
        }
    };
    currentArtistAlbumsViewHandler = viewArtistCatalogAlbums;

    // Sections run songs, albums, artists, each drawn once it has rows, so the results fill in as each search answers.
    // titleFirst: the query named an artist and a title ("king nothing metallica"): one artist and fewer albums are shown
    // done: which searches have answered. All three sections are always drawn: one still waiting shows a Searching line,
    // one that answered with nothing says so. failed: the catalog could not be reached.
    const renderCatalogTier = (catalogSongs, catalogAlbums, catalogArtists, rawQuery, ownedAlbumKeys = new Set(), { titleFirst = false, done = { songs: true, albums: true, artists: true }, failed = false } = {}) => {
        const catalogContainer = filterResults.querySelector('#libSearchCatalogResults');
        const statusSlot = filterResults.querySelector('#libSearchCatalogStatus');
        if (!catalogContainer) return;

        if (statusSlot && !failed) {
            statusSlot.innerHTML = '';
            statusSlot.style.display = 'none';
        }

        // Exact-name artists lead; partial-name matches trail the albums and songs
        const { lead: leadArtists, rest: weakArtists } = splitCatalogArtists(catalogArtists, rawQuery);
        const artistRow = (art) => `
            <div class="search-stream-row is-navigable" data-type="catalog-artist" data-artist-id="${art.id}" data-artist-name="${escapeHtml(art.name)}" tabindex="0">
              <div class="search-row-meta min-w-0 flex-grow-1">
                <div class="search-row-title text-truncate">${escapeHtml(art.name)} <span class="text-muted fw-normal" style="font-size: 13px;">(${escapeHtml(art.type || 'Artist')})</span></div>
                <div class="search-row-sub text-truncate">${escapeHtml([art.disambiguation, art.country, art.lifeSpan].filter(Boolean).join(' · ') || 'Artist')}</div>
              </div>
              <button type="button" class="btn btn-sm lib-ghost-action catalog-artist-albums-btn flex-shrink-0 ms-2" data-artist-id="${art.id}" data-artist-name="${escapeHtml(art.name)}" aria-label="View albums">Albums</button>
            </div>
            `;

        const artistsHtml = leadArtists.slice(0, titleFirst ? 1 : 3).map(artistRow).join('');
        let albumsHtml = '';
        let songsHtml = '';

        for (const alb of catalogAlbums.slice(0, titleFirst ? 3 : 5)) {
            albumsHtml += `
            <div class="search-stream-row is-navigable" data-type="catalog-album" tabindex="0">
              <div class="search-row-meta min-w-0 flex-grow-1">
                <div class="search-row-title text-truncate">${escapeHtml(alb.title)} (Album)</div>
                <div class="search-row-sub text-truncate">${escapeHtml(alb.artist)}${alb.year ? ` · ${alb.year}` : ''}${alb.trackCount ? ` · ${alb.trackCount} tracks` : ''}</div>
              </div>
              <button type="button" class="btn btn-sm lib-ghost-action view-album-tracks-btn flex-shrink-0 ms-2" data-album-id="${alb.id}" data-album-title="${escapeHtml(alb.title)}" data-artist-name="${escapeHtml(alb.artist)}" data-year="${alb.year || ''}" title="View tracks">Tracks</button>
              ${ownedAlbumKeys.has(`${cleanTrackTitleForMatching(alb.artist)}___${cleanTrackTitleForMatching(alb.title)}`)
                ? '<span class="text-muted small flex-shrink-0 ms-2">In library</span>'
                : albumAddButton(alb, `data-album-id="${alb.id}" data-album-title="${escapeHtml(alb.title)}" data-artist-name="${escapeHtml(alb.artist)}" data-year="${alb.year || ''}"`)}
            </div>
            `;
        }

        for (const song of catalogSongs.slice(0, 10)) {
            songsHtml += `
            <div class="search-stream-row is-navigable" data-type="catalog-song" tabindex="0">
              <div class="search-row-meta min-w-0 flex-grow-1">
                <div class="search-row-title text-truncate">${escapeHtml(song.title)}</div>
                <div class="search-row-sub text-truncate">${escapeHtml(song.artist)}${song.album ? ` · ${escapeHtml(song.album)}` : ''}${song.year ? ` · ${song.year}` : ''}</div>
              </div>
              ${song.albumMbid && song.album ? `<button type="button" class="btn btn-sm lib-ghost-action catalog-song-album-btn flex-shrink-0 ms-2" data-album-id="${song.albumMbid}" data-album-title="${escapeHtml(song.album)}" data-artist-name="${escapeHtml(song.artist)}" data-year="${song.year || ''}" title="View the album's tracks">Album</button>` : ''}
              <button type="button" class="btn btn-sm lib-ghost-action catalog-song-get-tab-btn flex-shrink-0 ms-2" data-song-id="${song.id}" aria-label="Add tab">Add tab</button>
            </div>
            `;
        }

        const weakHtml = weakArtists.slice(0, 2).map(artistRow).join('');

        const section = (title, rows, isDone, emptyText) => `
        <div class="search-stream-section">
          <div class="search-stream-section-title">${title}</div>
          ${rows ? `<div class="search-stream-list">${rows}</div>`
            : !isDone ? `<div class="search-stream-empty-text text-muted py-2 px-3 d-flex align-items-center gap-2" role="status"><span class="search-catalog-pulse-dot"></span><span>Searching…</span></div>`
            : `<div class="search-stream-empty-text text-muted py-2 px-3">${failed ? 'Not available' : emptyText}</div>`}
        </div>`;
        const none = (what) => `No ${what} found for "${escapeHtml(rawQuery)}"`;
        const html = section('Songs', songsHtml, done.songs, none('songs'))
            + section('Albums', albumsHtml, done.albums, none('albums'))
            + section('Artists', artistsHtml + weakHtml, done.artists, none('artists'));

        // Results arrive in stages: fade in only the first paint, later ones replace it in place
        const firstPaint = !catalogContainer.dataset.painted;
        catalogContainer.dataset.painted = '1';
        catalogContainer.innerHTML = html;
        hydrateCachedImages(catalogContainer);
        if (firstPaint) {
            catalogContainer.style.opacity = '0';
            catalogContainer.style.transition = 'opacity var(--dur-fast, 150ms) ease';
            requestAnimationFrame(() => {
                catalogContainer.style.opacity = '1';
            });
        }

        // Wire catalog action buttons
        catalogContainer.querySelectorAll('.catalog-artist-albums-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                viewArtistCatalogAlbums(btn.dataset.artistId, btn.dataset.artistName, filterResults, rawQuery);
            });
        });

        catalogContainer.querySelectorAll('.search-stream-row[data-type="catalog-artist"]').forEach(row => {
            row.addEventListener('click', (e) => {
                if (e.target.closest('button, a')) return;
                row.querySelector('.catalog-artist-albums-btn')?.click();
            });
        });

        catalogContainer.querySelectorAll('.catalog-album-batch-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                withButtonBusy(btn, 'Opening…', () => openAddTabsForAlbum({
                    id: btn.dataset.albumId,
                    title: btn.dataset.albumTitle,
                    artist: btn.dataset.artistName,
                    year: btn.dataset.year
                }, btn));
            });
        });

        catalogContainer.querySelectorAll('.view-album-tracks-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                await exploreAlbumTracklist(btn.dataset.albumId, filterResults, null, {
                    title: btn.dataset.albumTitle,
                    artist: btn.dataset.artistName,
                    year: btn.dataset.year
                });
            });
        });

        catalogContainer.querySelectorAll('.catalog-song-album-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                await exploreAlbumTracklist(btn.dataset.albumId, filterResults, null, {
                    title: btn.dataset.albumTitle,
                    artist: btn.dataset.artistName,
                    year: btn.dataset.year
                });
            });
        });

        catalogContainer.querySelectorAll('.catalog-song-get-tab-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                // The whole catalog answer: the album id (the cover), track, disc and length go into the song with it
                const song = catalogSongs.find(s => String(s.id) === btn.dataset.songId);
                withButtonBusy(btn, 'Opening…', () => openAddTabForSong(song));
            });
        });

        // A song row opens the same dialog from anywhere on it; an album row opens its tracks
        catalogContainer.querySelectorAll('.search-stream-row[data-type="catalog-song"], .search-stream-row[data-type="catalog-album"]').forEach(row => {
            row.addEventListener('click', (e) => {
                if (e.target.closest('button, a')) return;
                row.querySelector('.catalog-song-get-tab-btn, .view-album-tracks-btn')?.click();
            });
        });
    };

    const runCatalogSearch = async (rawQuery, matchingSongs, allOwnedSongs) => {
        if (!filterResults || filterResults.style.display === 'none') return;
        const statusSlot = filterResults.querySelector('#libSearchCatalogStatus');
        const catalogContainer = filterResults.querySelector('#libSearchCatalogResults');
        if (!catalogContainer || !statusSlot) return;

        if (!navigator.onLine) {
            statusSlot.innerHTML = `<span class="text-muted">Offline · Showing local library results only</span>`;
            statusSlot.style.display = 'flex';
            catalogContainer.innerHTML = '';
            return;
        }

        if (rawQuery.length < 3) {
            statusSlot.innerHTML = '';
            statusSlot.style.display = 'none';
            catalogContainer.innerHTML = '';
            return;
        }

        statusSlot.innerHTML = '';
        statusSlot.style.display = 'none';

        if (searchAbortController) searchAbortController.abort();
        searchAbortController = new AbortController();
        const signal = searchAbortController.signal;

        try {
            // MusicBrainz answers about one request a second, one after another, so the order asked is the order answered:
            // the artist (a small answer, and it tells the ranking which artist the query names), then songs, then albums.
            // Each answer is painted as it lands instead of waiting for all three.
            const settled = (p) => p.then(v => (Array.isArray(v) ? v : []), () => []);
            const artistsP = settled(searchMusicBrainz(rawQuery, 'artist', { signal }));
            const songsP = settled(searchMusicBrainz(rawQuery, 'song', { signal }));
            const albumsP = settled(searchMusicBrainz(rawQuery, 'album', { signal }));

            albumsAdded.clear();   // this search reads the library afresh
            const cleanOwnedKeys = new Set(allOwnedSongs.map(s => `${cleanTrackTitleForMatching(s.artist)}___${cleanTrackTitleForMatching(s.title)}`));
            // An album the library already has songs of reads In library; its Tracks list adds what is missing
            const ownedAlbumKeys = new Set(allOwnedSongs.filter(s => s.album).map(s => `${cleanTrackTitleForMatching(s.artist)}___${cleanTrackTitleForMatching(s.album)}`));

            // Every section is there from the start, each saying it is searching until its answer lands
            renderCatalogTier([], [], [], rawQuery, ownedAlbumKeys, { done: { songs: false, albums: false, artists: false } });

            // Real artist first (exact name, then popularity); tribute/same-name acts are demoted
            const rankedArtists = rankCatalogArtists(await artistsP, rawQuery);
            // "king nothing metallica": the query may name an artist and a title. That is only a guess (a band called
            // "Nothing" would split "nothing else matters"), so it waits for the songs to confirm it before it changes anything.
            const guess = splitArtistFromQuery(rawQuery, rankedArtists);
            let remoteSongs = [];
            if (guess) {
                remoteSongs = await songsP;
                if (signal.aborted) return;
            }
            const intent = confirmArtistIntent(guess, remoteSongs) ? guess : null;
            const topArtist = intent ? intent.artist : (rankedArtists[0] || null);
            const rest = intent ? intent.rest : '';
            const catalogArtists = intent ? [intent.artist] : rankedArtists;

            const paint = (remoteSongs, remoteAlbums, doneSongs, doneAlbums) => {
                if (signal.aborted) return;
                const catalogSongs = rankCatalogSongs(remoteSongs, rawQuery, topArtist, rest).filter(s => !cleanOwnedKeys.has(`${cleanTrackTitleForMatching(s.artist)}___${cleanTrackTitleForMatching(s.title)}`));
                const catalogAlbums = rankCatalogAlbums(remoteAlbums, rawQuery, topArtist, rest);
                renderCatalogTier(catalogSongs, catalogAlbums, catalogArtists, rawQuery, ownedAlbumKeys, { titleFirst: !!intent, done: { songs: doneSongs, albums: doneAlbums, artists: true } });
            };

            if (!guess) paint([], [], false, false);
            remoteSongs = await songsP;
            paint(remoteSongs, [], true, false);
            paint(remoteSongs, await albumsP, true, true);
        } catch (err) {
            if (err.name === 'AbortError') return;
            console.warn('[Master Search] Catalog query error:', err);
            statusSlot.innerHTML = `<span class="text-muted">Unable to reach the MusicBrainz Catalog</span>`;
            statusSlot.style.display = 'flex';
            renderCatalogTier([], [], [], rawQuery, new Set(), { failed: true });
        }
    };

    const runLocalFilter = () => {
        const rawQuery = (filterInput.value || '').trim();
        const query = rawQuery.toLowerCase();
        libraryFilterQuery = filterInput.value || '';
        if (clearBtn) clearBtn.style.display = query.length > 0 ? 'inline-flex' : 'none';

        if (!query) {
            if (searchAbortController) searchAbortController.abort();
            if (browseContent) browseContent.style.display = 'block';
            if (filterResults) {
                filterResults.style.display = 'none';
                filterResults.innerHTML = '';
            }
            activeNavIndex = -1;
            return;
        }

        if (browseContent) browseContent.style.display = 'none';
        if (!filterResults) return;
        filterResults.style.display = 'block';

        const matchingSongs = [];
        const allOwnedSongs = [];
        const artistsList = context.artists || [];
        const queryWords = query.split(/\s+/).filter(Boolean);
        const wordsMatch = (...fields) => {
            if (queryWords.length < 2) return false;
            const hay = fields.map(f => String(f || '').toLowerCase()).join(' ');
            return queryWords.every(w => hay.includes(w));
        };

        for (const art of artistsList) {
            if (Array.isArray(art.songs)) {
                for (const s of art.songs) {
                    const songObj = { ...s, artist: s.artist || art.name, album: s.album || '' };
                    allOwnedSongs.push(songObj);
                    if (isHideNoTabSongsEnabled() && !songHasTabs(s)) continue;
                    const titleMatch = (s.title || '').toLowerCase().includes(query);
                    const artistMatch = (art.name || '').toLowerCase().includes(query);
                    const tabMatch = (s.tabOptions && s.tabOptions.some(t => (t.name || '').toLowerCase().includes(query))) || songTuningSearchText(s).includes(query);
                    if (titleMatch || artistMatch || tabMatch || wordsMatch(songObj.title, art.name, songObj.album)) {
                        matchingSongs.push(songObj);
                    }
                }
            }
            if (Array.isArray(art.albums)) {
                for (const alb of art.albums) {
                    const albTitle = alb.title || alb.name || '';
                    if (Array.isArray(alb.songs)) {
                        for (const s of alb.songs) {
                            const songObj = { ...s, artist: s.artist || art.name, album: s.album || albTitle, coverUrl: s.coverUrl || alb.coverUrl || null };
                            allOwnedSongs.push(songObj);
                            if (isHideNoTabSongsEnabled() && !songHasTabs(s)) continue;
                            const titleMatch = (s.title || '').toLowerCase().includes(query);
                            const artistMatch = (art.name || '').toLowerCase().includes(query);
                            const tabMatch = (s.tabOptions && s.tabOptions.some(t => (t.name || '').toLowerCase().includes(query))) || songTuningSearchText(s).includes(query);
                            if (titleMatch || artistMatch || tabMatch || wordsMatch(songObj.title, art.name, songObj.album)) {
                                matchingSongs.push(songObj);
                            }
                        }
                    }
                }
            }
        }

        // Songs with a tab lead; the order within each group stays as found
        matchingSongs.sort((a, b) => Number(songHasTabs(b)) - Number(songHasTabs(a)));

        let html = `
        <div class="search-stream-section" id="libLocalSearchSection">
          <div class="search-stream-section-title">
            <span>In your library</span>
            ${matchingSongs.length > 0 ? `<span class="search-stream-count">· ${matchingSongs.length}</span>` : ''}
          </div>
          ${matchingSongs.length > 0 ? `
            <div class="search-stream-list" id="libLocalSearchResultsList">
              ${matchingSongs.slice(0, 10).map(s => {
                const hasTabs = songHasTabs(s);
                const tuningDisplay = visibleTuningLabel(s, s.tabOptions?.[0]?.tuning || s.tuning || '');
                return `
                <div class="search-stream-row is-navigable" data-type="local-song" data-song-id="${s.id}" tabindex="0">
                  ${hasTabs ? `
                  <button type="button" class="btn btn-sm btn-theme-icon play-default-tab-btn flex-shrink-0" data-song-id="${s.id}" title="Play ${escapeHtml(s.title)}">
                    <i class="bi-play-fill fs-5"></i>
                  </button>
                  ` : ''}
                  <div class="search-row-meta min-w-0 flex-grow-1">
                    <div class="search-row-title text-truncate">${escapeHtml(s.title)}</div>
                    <div class="search-row-sub text-truncate">
                      ${escapeHtml(s.artist || '')}${s.album ? ` · ${escapeHtml(s.album)}` : ''}${tuningDisplay ? ` · ${escapeHtml(tuningDisplay)}` : ''}
                    </div>
                  </div>
                  <button type="button" class="btn btn-sm lib-ghost-action show-in-library-btn flex-shrink-0" data-song-id="${escapeHtml(s.id)}">Show in library</button>
                  ${hasTabs ? `
                  <button type="button" class="btn btn-sm lib-ghost-action play-default-tab-btn flex-shrink-0" data-song-id="${s.id}">Play</button>
                  ` : `
                  <button type="button" class="btn btn-sm lib-ghost-action local-song-find-tab-btn flex-shrink-0" data-song-id="${s.id}" data-title="${escapeHtml(s.title)}" data-artist="${escapeHtml(s.artist || '')}" data-album="${escapeHtml(s.album || '')}">Add tab</button>
                  `}
                </div>
                `;
              }).join('')}
            </div>
          ` : `
            <div class="search-stream-empty-text text-muted py-2 px-3">No local songs match "${escapeHtml(rawQuery)}"</div>
          `}
        </div>

        <div class="search-stream-section" id="libTuningSearch" hidden></div>

        <div class="search-stream-section" id="libClasstabSearch" hidden></div>

        <div class="search-catalog-status-slot" id="libSearchCatalogStatus">
          ${!navigator.onLine ? `Offline · Showing local library results only` : ''}
        </div>

        <div class="search-catalog-results" id="libSearchCatalogResults"></div>

        <div class="search-stream-section" id="libCustomSongSection">
          <div class="search-stream-section-title">Custom Music</div>
          <div class="search-stream-list">
            <div class="search-stream-row is-navigable" id="libCustomSongRow" role="button" tabindex="0">
              <div class="search-row-meta min-w-0 flex-grow-1">
                <div class="search-row-title text-truncate">Add "${escapeHtml(rawQuery)}" as a custom song</div>
                <div class="search-row-sub text-truncate">Add it as custom music</div>
              </div>
              <button type="button" class="btn btn-sm lib-ghost-action flex-shrink-0 ms-2" id="libCustomSongBtn">Add song</button>
            </div>
          </div>
        </div>
        `;

        filterResults.innerHTML = html;

        const customSongRow = filterResults.querySelector('#libCustomSongRow');
        customSongRow?.addEventListener('click', () => startAddCustomSong(rawQuery));
        customSongRow?.addEventListener('keydown', (e) => {
            if (e.target !== customSongRow) return;
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); startAddCustomSong(rawQuery); }
        });

        renderTuningSearchSection(filterResults.querySelector('#libTuningSearch'), rawQuery, (key) => {
            pushLibraryNavigationState();
            libraryBrowseMode = 'tunings';
            selectedTuning = key;
            tuningsArtistFilter = '';
            activeLibraryPane = 'songs';
            libraryFilterQuery = '';
            updateUrl('tunings', null, false);
            renderLibraryBrowseView(container);
        });
        renderClasstabSearchSection(filterResults.querySelector('#libClasstabSearch'), rawQuery);

        // Wire song row play actions
        setupSongRowActions(filterResults);

        filterResults.querySelectorAll('.show-in-library-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                withButtonBusy(btn, 'Opening…', () => showSongInLibrary(btn.dataset.songId));
            });
        });

        // Wire local song find tab buttons
        filterResults.querySelectorAll('.local-song-find-tab-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                withButtonBusy(btn, 'Opening…', () => openAddTabForSong({
                    id: btn.dataset.songId,
                    librarySongId: btn.dataset.songId,
                    title: btn.dataset.title,
                    artist: btn.dataset.artist,
                    album: btn.dataset.album
                }));
            });
        });

        // Wire local song row click
        filterResults.querySelectorAll('.search-stream-row[data-type="local-song"]').forEach(row => {
            row.addEventListener('click', (e) => {
                if (e.target.closest('button, a, input')) return;
                const playBtn = row.querySelector('.play-default-tab-btn');
                const findBtn = row.querySelector('.local-song-find-tab-btn');
                if (playBtn) playBtn.click();
                else if (findBtn) findBtn.click();
            });
        });

        // Trigger catalog query debounce
        clearTimeout(catalogTimer);
        catalogTimer = setTimeout(() => {
            runCatalogSearch(rawQuery, matchingSongs, allOwnedSongs);
        }, 450);
    };

    filterInput.addEventListener('input', () => {
        clearTimeout(localTimer);
        localTimer = setTimeout(runLocalFilter, 50);
    });

    clearBtn?.addEventListener('click', () => {
        filterInput.value = '';
        runLocalFilter();
        filterInput.focus();
    });

    // Keyboard navigation
    filterInput.addEventListener('keydown', (e) => {
        if (!filterResults || filterResults.style.display === 'none') return;
        const rows = Array.from(filterResults.querySelectorAll('.search-stream-row.is-navigable'));

        if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (!rows.length) return;
            activeNavIndex = (activeNavIndex + 1) % rows.length;
            rows.forEach((r, idx) => r.classList.toggle('is-selected', idx === activeNavIndex));
            rows[activeNavIndex]?.scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (!rows.length) return;
            activeNavIndex = activeNavIndex <= 0 ? rows.length - 1 : activeNavIndex - 1;
            rows.forEach((r, idx) => r.classList.toggle('is-selected', idx === activeNavIndex));
            rows[activeNavIndex]?.scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'Enter') {
            e.preventDefault();
            if (activeNavIndex >= 0 && activeNavIndex < rows.length) {
                const selectedRow = rows[activeNavIndex];
                const primaryBtn = selectedRow.querySelector('.catalog-song-get-tab-btn, .view-album-tracks-btn, .catalog-album-batch-btn, .catalog-artist-albums-btn, .local-song-find-tab-btn, .play-default-tab-btn');
                if (primaryBtn) primaryBtn.click();
                else selectedRow.click();
            } else {
                // If local matches exist, trigger top local song action
                const topLocalBtn = filterResults.querySelector('#libLocalSearchResultsList .play-default-tab-btn, #libLocalSearchResultsList .local-song-find-tab-btn');
                if (topLocalBtn) {
                    topLocalBtn.click();
                }
            }
        } else if (e.key === 'Escape') {
            e.preventDefault();
            filterInput.value = '';
            runLocalFilter();
            filterInput.blur();
        }
    });

    // Initial query if any
    if (libraryFilterQuery && !filterInput.value && libraryBrowseMode === 'artists') {
        filterInput.value = libraryFilterQuery;
        runLocalFilter();
    }
}

// Tuning results in the library search: tunings in the library by name or notes ("Drop D", "DADGAD", "D A D G A D"); a row opens it in Tunings
async function renderTuningSearchSection(slot, rawQuery, openTuning) {
    if (!slot) return;
    let groups;
    try {
        groups = (await getLibraryTuningsHierarchy()).tunings || [];
    } catch { return; }
    if (!slot.isConnected) return;
    if (isHideNoTabSongsEnabled()) groups = groups.map(g => ({ ...g, songs: (g.songs || []).filter(songHasTabs) })).filter(g => g.songs.length > 0);
    const hits = groups.filter(g => tuningMatchesQuery(g, rawQuery)).slice(0, 8);
    if (!hits.length) return;
    slot.innerHTML = `
      <div class="search-stream-section-title"><span>Tunings</span><span class="search-stream-count">· ${hits.length}</span></div>
      <div class="search-stream-list">
        ${hits.map((g, i) => `<div class="search-stream-row is-navigable" data-tuning-hit="${i}" tabindex="0">
          <div class="search-row-meta min-w-0 flex-grow-1"><div class="search-row-title text-truncate">${escapeHtml(g.name || g.notes)}</div>
          <div class="search-row-sub text-truncate">${escapeHtml(g.notes || '')} · ${formatCount(g.songs.length, 'song')}</div></div>
          <button type="button" class="btn btn-sm lib-ghost-action flex-shrink-0 ms-2" data-tuning-hit="${i}">Open</button></div>`).join('')}
      </div>`;
    slot.hidden = false;
    slot.addEventListener('click', (e) => {
        const el = e.target.closest('[data-tuning-hit]');
        if (el) openTuning(hits[Number(el.dataset.tuningHit)].key);
    });
    slot.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.matches('.search-stream-row')) e.target.click();
    });
}

// Classical tab results in the library search: pieces and composers from the installed archive (nothing when there is none)
async function renderClasstabSearchSection(slot, rawQuery) {
    if (!slot) return;
    let res;
    try {
        res = await (await import('./classtab/search.js')).searchClasstab(rawQuery);
    } catch { return; }
    if (!res || !slot.isConnected || !res.total) return;
    const { nameParts } = await import('./classtab/catalog.js');
    const nameHtml = (name) => { const p = nameParts(name); return `${escapeHtml(p.before)}${p.key ? `<b>${escapeHtml(p.key)}</b>` : ''}${escapeHtml(p.after)}`; };
    const pin = (on) => (on ? '<i class="bi-pin-angle-fill" aria-label="Pinned"></i> ' : '');
    slot.innerHTML = `
      <div class="search-stream-section-title"><span>Classical tab browser</span><span class="search-stream-count">· ${res.total.toLocaleString()}</span></div>
      <div class="search-stream-list">
        ${res.composers.map((c) => `<div class="search-stream-row is-navigable" data-ct-composer="${escapeHtml(c.name)}" tabindex="0">
          <div class="search-row-meta min-w-0 flex-grow-1"><div class="search-row-title text-truncate">${pin(c.pinned)}${nameHtml(c.name)}</div>
          <div class="search-row-sub text-truncate">Composer · ${c.count.toLocaleString()} ${c.count === 1 ? 'piece' : 'pieces'}</div></div>
          <button type="button" class="btn btn-sm lib-ghost-action flex-shrink-0 ms-2" data-ct-composer="${escapeHtml(c.name)}">Browse</button></div>`).join('')}
        ${res.pieces.map((m, i) => `<div class="search-stream-row is-navigable" data-ct-piece="${i}" tabindex="0">
          <div class="search-row-meta min-w-0 flex-grow-1"><div class="search-row-title text-truncate">${pin(m.pinned)}${escapeHtml(m.piece.title)}</div>
          <div class="search-row-sub text-truncate">${escapeHtml(m.composer.name)}</div></div>
          ${m.songId ? `<button type="button" class="btn btn-sm lib-ghost-action flex-shrink-0" data-ct-show="${i}">Show in library</button>` : ''}
          <button type="button" class="btn btn-sm lib-ghost-action flex-shrink-0" data-ct-open="${i}">Open</button></div>`).join('')}
        ${res.total > res.pieces.length ? `<div class="search-stream-row is-navigable" data-ct-all tabindex="0"><div class="search-row-meta flex-grow-1"><div class="search-row-title">See all ${res.total.toLocaleString()} in Classical tab</div></div></div>` : ''}
      </div>`;
    slot.hidden = false;
    const goTool = async (query) => {
        const { requestClasstabView } = await import('./classtab/classtabTool.js');
        const { openToolOnNextRender } = await import('./utils/toolsPage.js');
        requestClasstabView({ query });
        openToolOnNextRender('classtab');
        libraryFilterQuery = '';
        await goLibraryTab('tools');
    };
    const open = async (i) => {
        try {
            const m = res.pieces[i];
            await (await import('./classtab/classtabTool.js')).openPiece(m.piece, m.composer);
        } catch (err) { showToast(err?.message || 'Could not open that piece.', 'error'); }
    };
    slot.addEventListener('click', (e) => {
        const showBtn = e.target.closest('[data-ct-show]');
        if (showBtn) { showSongInLibrary(res.pieces[Number(showBtn.dataset.ctShow)].songId); return; }
        const openBtn = e.target.closest('[data-ct-open]');
        if (openBtn) { open(Number(openBtn.dataset.ctOpen)); return; }
        const row = e.target.closest('[data-ct-piece]');
        if (row) { open(Number(row.dataset.ctPiece)); return; }
        const comp = e.target.closest('[data-ct-composer]');
        if (comp) { goTool(comp.dataset.ctComposer); return; }
        if (e.target.closest('[data-ct-all]')) goTool(rawQuery);
    });
    slot.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.matches('.search-stream-row')) e.target.click();
    });
}

function renderArtistCollageHtml(artist) {
    const isCustom = Boolean(artist.isCustom);
    const covers = Array.from(new Set(
        (artist.albums || []).map(a => getSynchronousCachedArtUrl(a.coverUrl) || a.coverUrl).filter(Boolean)
    )).slice(0, 4);

    if (covers.length === 0) {
        if (isCustom) {
            return `<div class="artist-thumbnail artist-thumbnail-empty flex-shrink-0 d-flex align-items-center justify-content-center" style="background: rgba(255, 255, 255, 0.05); border-radius: 50%;"><i class="bi-music-note-list fs-4"></i></div>`;
        }
        return `<img loading="lazy" decoding="async" src="${getPlaceholderCoverSvg(artist.name)}" class="artist-thumbnail flex-shrink-0" alt="${escapeHtml(artist.name)}" draggable="false">`;
    }

    if (covers.length === 1) {
        return `<div class="artist-thumbnail artist-thumbnail-collage artist-collage-1 flex-shrink-0"><img loading="lazy" decoding="async" src="${covers[0]}" class="artist-collage-img" alt="${escapeHtml(artist.name)}" draggable="false" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(artist.name)}'"></div>`;
    }

    if (covers.length === 2) {
        return `
        <div class="artist-thumbnail artist-thumbnail-collage artist-collage-2 flex-shrink-0" title="${escapeHtml(artist.name)}">
          <img loading="lazy" decoding="async" src="${covers[0]}" class="artist-collage-img" alt="" draggable="false" onerror="this.style.display='none'">
          <img loading="lazy" decoding="async" src="${covers[1]}" class="artist-collage-img" alt="" draggable="false" onerror="this.style.display='none'">
        </div>`;
    }

    if (covers.length === 3) {
        return `
        <div class="artist-thumbnail artist-thumbnail-collage artist-collage-3 flex-shrink-0" title="${escapeHtml(artist.name)}">
          <img loading="lazy" decoding="async" src="${covers[0]}" class="artist-collage-img" alt="" draggable="false" onerror="this.style.display='none'">
          <img loading="lazy" decoding="async" src="${covers[1]}" class="artist-collage-img" alt="" draggable="false" onerror="this.style.display='none'">
          <img loading="lazy" decoding="async" src="${covers[2]}" class="artist-collage-img artist-collage-span-2" alt="" draggable="false" onerror="this.style.display='none'">
        </div>`;
    }

    return `
    <div class="artist-thumbnail artist-thumbnail-collage artist-collage-4 flex-shrink-0" title="${escapeHtml(artist.name)}">
      <img loading="lazy" decoding="async" src="${covers[0]}" class="artist-collage-img" alt="" draggable="false" onerror="this.style.display='none'">
      <img loading="lazy" decoding="async" src="${covers[1]}" class="artist-collage-img" alt="" draggable="false" onerror="this.style.display='none'">
      <img loading="lazy" decoding="async" src="${covers[2]}" class="artist-collage-img" alt="" draggable="false" onerror="this.style.display='none'">
      <img loading="lazy" decoding="async" src="${covers[3]}" class="artist-collage-img" alt="" draggable="false" onerror="this.style.display='none'">
    </div>`;
}

function renderPinnedSongTile(song) {
    const artistName = song.artist || '';
    const albumName = song.album || '';
    const subtext = [artistName, albumName].filter(Boolean).join(' • ');
    const coverUrl = getSynchronousCachedArtUrl(song.coverUrl) || song.coverUrl;

    return `
    <div class="library-pinned-card d-flex align-items-center gap-2 p-2 rounded-3 position-relative" 
         data-song-id="${song.id}" 
         data-song-title="${escapeHtml(song.title)}" 
         data-song-artist="${escapeHtml(artistName)}" 
         data-song-album="${escapeHtml(albumName)}"
         role="button"
         tabindex="0">
      
      <div class="pinned-play-badge flex-shrink-0 ${coverUrl ? 'has-cover' : ''}">
        ${coverUrl ? `
          <img loading="lazy" decoding="async" src="${coverUrl}" class="pinned-cover-img" alt="" draggable="false" onerror="this.style.display='none'; this.parentElement.classList.remove('has-cover');">
          <div class="pinned-play-scrim"></div>
        ` : ''}
        <i class="bi-play-fill pinned-play-icon"></i>
      </div>

      <div class="min-w-0 flex-grow-1 pinned-info-zone">
        <div class="fw-bold text-white text-truncate song-title" style="font-size: 0.88rem;">${escapeHtml(song.title)}</div>
        <div class="small text-muted text-truncate song-subtitle" style="font-size: 0.72rem;">${escapeHtml(subtext || 'Unknown Artist')}</div>
      </div>

      <div class="d-flex align-items-center gap-1 flex-shrink-0 ms-1">
        ${(artistName || albumName) ? `
          <button type="button" class="btn btn-sm btn-theme-icon navigate-to-album-btn p-1 px-2" 
                  data-song-id="${song.id}"
                  data-artist-name="${escapeHtml(artistName)}" 
                  data-album-title="${escapeHtml(albumName)}" 
                  title="${albumName ? `Go to album: ${escapeHtml(albumName)}` : `Go to artist: ${escapeHtml(artistName)}`}">
            <i class="bi-folder2-open"></i>
          </button>
        ` : ''}

        <button type="button" class="btn btn-sm btn-theme-icon pin-song-btn text-warning p-1 px-2" 
                data-song-id="${song.id}" 
                title="Unpin">
          <i class="bi-pin-angle-fill"></i>
        </button>
      </div>
    </div>
    `;
}

// Folder title that keys book PDFs; the Custom Music root has no album, so it uses a sentinel the hierarchy treats as root
function getBookFolderTitle() {
    if (selectedAlbum) return selectedAlbum.title;
    if (selectedAlbumFilter && selectedAlbumFilter !== 'all' && selectedAlbumFilter !== 'other') return selectedAlbumFilter;
    if (selectedArtist?.isCustom && selectedFolderPath.length === 0) return 'Custom Music';
    return null;
}

// "p. 152" for a single page, "pp. 152-155" for a range
function formatPageRange(start, end) {
    return start && end && String(start) !== String(end) ? `pp. ${start}\u2013${end}` : `p. ${start || end}`;
}

// Opens a source for a song's tab: the file picker or URL box, Drive, or a web search prefilled with the song
function importTabFromProvider(songId, providerId) {
    if (providerId === 'local' || providerId === 'url') {
        openFromProvider(providerId, { songId });
        return;
    }
    const song = folderLibrarySong(songId);
    if (!song) return;
    openFromProvider(providerId, {
        songId: song.id,
        targetSong: song,
        songName: song.title,
        artist: song.artist,
        query: `${song.artist} ${song.title}`
    });
}

// Pick the whole-album PDF and the page range for a song's tab (new range, or edit the one on `tabId`)
async function openAlbumPdfPagesFor(songId, tabId) {   // the page range of the album's book goes into the song's own song.json
    const song = folderLibrarySong(songId);
    if (!song) return;
    const books = (selectedArtist && selectedAlbum) ? await getAlbumTabOptions(selectedArtist.name, selectedAlbum.title) : [];
    if (!books.length) { showToast('No whole-album PDF found for this album.', 'warning'); return; }
    const existingTab = tabId ? song.tabOptions?.find((t) => t.id === tabId) : (song.tabOptions?.find((t) => t.startPage) || null);
    openSetAlbumPdfPagesModal(song, books, existingTab, { isCustom: Boolean(selectedArtist?.isCustom) });
}

/**
 * The album's books in the folder library: open one, move it (with the songs made from its pages) into another album's Books folder, or remove it.
 * There is no default book (decided 2026-11-28), and a book is not moved onto a song: a song uses a book through a page range.
 */
async function manageFolderBooks(btn, artistName, albumTitle) {
    const lib = getFolderLibrary();
    const { folderAlbumBookTabs } = await import('./folderLibrarySongs.js');
    const books = folderAlbumBookTabs(artistName, albumTitle, lib) || [];
    if (!books.length) { showToast('This album has no book.', 'info'); return; }
    const pathOf = (tabId) => books.find((b) => b.id === tabId)?.folderBookPath || null;
    const here = pathOf(books[0].id).replace(/\/Books\/[^/]+$/, '');
    const anchor = btn.closest('.dropdown')?.querySelector('.dropdown-toggle') || btn;
    const changed = () => { window.dispatchEvent(new CustomEvent('libraryDataChanged')); renderView({ keepScroll: true }); };
    openSongTabPicker({
        anchor,
        song: { id: here, title: albumTitle, tabOptions: books, defaultTabId: null },
        mode: 'list', providers: [], canEditRange: false, noDefault: true,
        isSynced: () => false,
        tabMeta: (t) => (t.pages ? `${t.pages} pages` : ''),
        on: {
            openTab: async (tab) => { if (!(await openLibraryPath(tab.folderBookPath, tab.id, {}, libraryOpenHooks()))) showToast(BOOK_NOT_OPENED, 'error'); },
            makeDefault: () => {},
            removeTab: async (tabId) => { const p = pathOf(tabId); if (p) (await import('./pathMoveDialog.js')).openPathDeleteBook(p, { title: books.find((b) => b.id === tabId).name.replace(/\.pdf$/i, ''), onDeleted: changed }); },
            // the albums of the library, by their folder (a custom folder is its own album), except this one
            listSongs: async () => {
                const seen = new Map();
                for (const v of lib.listSongs()) {
                    if (v.kind === 'book' || /\/Books\//.test(v.path)) continue;
                    const dir = v.path.slice(0, v.path.lastIndexOf('/'));
                    if (dir === here || seen.has(dir) || !dir.includes('/') && dir !== 'Custom Music') continue;
                    const segs = dir.split('/');
                    seen.set(dir, { id: dir, title: segs.length > 1 ? segs.slice(1).join(' / ') : 'Custom Music', artist: segs[0], album: '' });
                }
                return [...seen.values()].sort((a, b) => a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title));
            },
            moveTab: async (tabId, toAlbum) => { const p = pathOf(tabId); if (p) (await import('./pathMoveDialog.js')).openPathMoveBook(p, toAlbum, { title: books.find((b) => b.id === tabId).name.replace(/\.pdf$/i, ''), onMoved: changed }); },
            editRange: () => {}, addFrom: () => {},
        },
    });
}

// "Enter as text": the text is asked for first, so nothing is made until there is some (editableText.js). It is then a .txt in the
// song's folder, known by its name (`file:<name>`) so edits keep its id, and it opens in the reader.
async function addTextTabToSong(songOrEnsure) {
    const { openNewTextTab } = await import('./editableText.js');
    openNewTextTab(async (text) => {
        try {
            // A song not in the library yet is made now, with the text
            const songId = typeof songOrEnsure === 'function' ? (await songOrEnsure())?.id : songOrEnsure;
            if (!songId) return false;
            const view = getFolderLibrary().getSong(songId);
            const title = songId.slice(songId.lastIndexOf('/') + 1).replace(/[\\/:*?"<>|]/g, ' ').trim() || 'Song';
            const out = await getFolderLibrary().addMusic({ path: songId, scores: [{ name: `${title} (text).txt`, data: new TextEncoder().encode(text), label: `${title} (text)`, provenance: makeProvenance({ method: 'authored' }) }], makeDefault: !(view?.scores || []).length });
            if (!out?.ok || !out.added[0]) throw new Error(out?.reason || 'not added');
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
            await openLibraryPath(songId, out.added[0].sha256, {}, libraryOpenHooks());
            return true;
        } catch (err) {
            console.warn('Could not add a text tab:', err);
            showToast('Could not add a text tab', 'error');
            return false;
        }
    });
}

// One panel for adding, choosing and managing a song's tabs, so the row stays one line however many there are
async function toggleSongTabsPicker(anchor, songId, mode, { forceOpen = false } = {}) {
    if (!forceOpen && anchor.getAttribute('aria-expanded') === 'true' && isSongTabPickerOpen()) {
        closeSongTabPicker();
        return;
    }
    const song = folderLibrarySong(songId);
    if (!song) return;
    // "Add tab": the search dialog (songTabFinder.js), not a list of sources
    const addTab = () => openSongTabFinder({ song, anchor, addText: () => addTextTabToSong(songId) });
    if (mode === 'add' || !(song.tabOptions || []).length) { closeSongTabPicker({ restoreFocus: false }); addTab(); return; }
    const providers = getFileProviders().map(p => ({ id: p.id, name: p.name, icon: p.icon, iconColorClass: p.iconColorClass }));
    openSongTabPicker({
        anchor,
        song,
        mode,
        providers,
        canEditRange: true,
        isSynced: (t) => songHasSyncPoints(t.name) || ['original', 'backing', 'solo'].some((slot) => songHasLocalSlot(t.name, slot)) || Boolean(t.syncedAudio),
        tabMeta: (t) => {
            const tuning = (t.tuning && isTuningMatchingInstrument(t.tuning)) ? visibleTuningLabel(song, t.tuning) : '';
            return [(t.startPage && t.endPage) ? formatPageRange(t.startPage, t.endPage) : '', tuning].filter(Boolean).join(' \u00b7 ');
        },
        on: {
            openTab: (tab) => loadSongTab(song, tab),
            makeDefault: async (tabId) => {
                const out = await pathLibrary(songId)?.setDefaultTab(songId, tabId).catch(() => null);   // `defaultTab` in song.json
                if (!out?.ok) { showToast('The default tab was not saved', 'error'); return; }
                markFolderLibraryStale();
                showToast('Set default tab', 'success');
                await renderView({ keepScroll: true });
            },
            editRange: (tab) => openAlbumPdfPagesFor(songId, tab.id),
            addFrom: (providerId) => importTabFromProvider(songId, providerId),
            addText: () => addTextTabToSong(songId),
            addTab
        }
    });
}

function renderSongRow(song, options = {}) {
    if (isHideNoTabSongsEnabled() && !options.forceShow && (!song?.tabOptions || song.tabOptions.length === 0)) {
        return '';
    }
    const pdfPagesNoun = selectedArtist?.isCustom ? 'Book' : 'Album';
    const tabOptions = Array.isArray(song.tabOptions) ? song.tabOptions : [];
    const hasTabs = tabOptions.length > 0;
    // The tabs of a set (the notation and tablature of each part of one pack) are listed as one: the player's Tabs menu has the rest
    const listedTabCount = visibleTabs(song).length;
    const tunings = visibleTuningsForSong(song, Array.isArray(song.tunings) ? song.tunings : []).filter(t => isTuningMatchingInstrument(t));
    const durationText = formatTrackDuration(song.length);
    const isPinned = Boolean(song.pinned);
    const defaultTabId = song.defaultTabId || (tabOptions[0]?.id || null);
    const albumPdfTabs = (options.albumTabs || []).filter(t => (t.name || '').toLowerCase().endsWith('.pdf') || t.isPdf || t.fileType === 'pdf');
        const showTrackNumber = options.showTrackNumber !== undefined ? options.showTrackNumber : !options.showArtistAlbum;

    let trackNumStr = '•';
    if (showTrackNumber) {
        if (typeof song.trackNumber === 'number' || (typeof song.trackNumber === 'string' && /^\d+$/.test(song.trackNumber.trim()))) {
            const num = parseInt(song.trackNumber, 10);
            trackNumStr = num < 10 ? `0${num}` : `${num}`;
        } else if (song.trackNumber) {
            trackNumStr = song.trackNumber;
        }
    }

    // The row's meta describes the song, not each tab: the default tab's tuning, and "+n" when other tabs differ
    const defaultTabOpt = tabOptions.find(t => t.id === defaultTabId) || tabOptions[0] || null;
    const defaultTuning = defaultTabOpt?.tuning && tunings.includes(defaultTabOpt.tuning) ? defaultTabOpt.tuning : null;
    const primaryTuning = defaultTuning || tunings[0] || null;
    const shownTunings = primaryTuning ? [primaryTuning] : [];
    const hiddenTunings = tunings.length - shownTunings.length;
    const tuningChipsHtml = shownTunings.map(t => {
        const info = getTuningInfo(t);
        const label = info?.displayName || t;
        const isStandard = label.toLowerCase().includes('standard');
        const more = hiddenTunings > 0 ? ` (+${hiddenTunings})` : '';
        const title = hiddenTunings > 0 ? ` title="${hiddenTunings} other ${hiddenTunings === 1 ? 'tuning' : 'tunings'}"` : '';
        return `<span class="chip ${isStandard ? '' : 'hot'}"${title}>${escapeHtml(label)}${more}</span>`;
    }).join('');

    const pdfTab = (defaultTabOpt?.startPage && defaultTabOpt?.endPage) ? defaultTabOpt : tabOptions.find(t => t.startPage && t.endPage);
    const pdfChipHtml = pdfTab ? `<span class="chip sec">${formatPageRange(pdfTab.startPage, pdfTab.endPage)}</span>` : '';

    // One tab is the normal state and says nothing; no tab is a plain grey fact; the count of several lives on the row's action
    const multiTabsChipHtml = hasTabs ? '' : `<span class="chip no-tab">No tab yet</span>`;

    const tags = mediaTags(song);
    const hasSyncPoints = tags.mapped;
    const tabFormat = (t) => {
        if (t.isPdf || t.startPage || t.isAlbumRange) return 'PDF';
        const ext = (t.fileType || ((t.name || '').includes('.') ? t.name.split('.').pop() : '')).toLowerCase();
        if (ext === 'pdf') return 'PDF';
        if (ext === 'txt') return 'Text';
        if (/^(gp|gp[3-8]|gpx)$/.test(ext)) return 'GP';
        return '';
    };
    const formats = [...new Set(tabOptions.map(tabFormat).filter(Boolean))];
    // File type, linked audio and whether it is mapped, as plain grey text: "GP · PDF", "Audio file / YouTube", "Mapped"
    // The flags also come from the song record, so a device that has not downloaded the audio shows the same tags
    const hasAudioFile = tags.hasAudioFile
        || Boolean(song.hasSyncedAudio || song.syncedAudioUrl || (song.tabOptions && song.tabOptions.some(t => t.syncedAudio)));
    const audioLabels = [hasAudioFile ? 'Audio file' : '', tags.hasYouTube ? 'YouTube' : '', tags.hasStems ? 'Stems' : ''].filter(Boolean);
    const formatChipHtml = formats.length ? `<span class="chip sec song-format">${escapeHtml(formats.join(' / '))}</span>` : '';
    const audioChipHtml = audioLabels.length ? `<span class="chip sec song-audio">${escapeHtml(audioLabels.join(' / '))}</span>` : '';
    const mappedChipHtml = hasSyncPoints ? `<span class="chip sec song-mapped">Mapped</span>` : '';
    const syncDotHtml = '';

    return `
    <div class="rowwrap library-song-rowwrap ${isPinned ? 'library-song-row-pinned' : ''} ${!hasTabs ? 'no-tab' : ''}">
      <div class="song-row-container">
        <div class="song-row library-song-row ${!hasTabs ? 'no-tab' : ''} ${options.selectable && options.selectedIds?.has(song.id) ? 'is-selected' : ''}" data-song-id="${song.id}" data-song-title="${escapeHtml(song.title)}" data-song-artist="${escapeHtml(song.artist || '')}" role="button" tabindex="0">
          ${options.selectable
            ? `<input type="checkbox" class="form-check-input custom-song-check flex-shrink-0" data-song-id="${song.id}" ${options.selectedIds?.has(song.id) ? 'checked' : ''} aria-label="Select ${escapeHtml(song.title)}">`
            : (trackNumStr === '\u2022' ? (showTrackNumber ? '<span class="num tnum" aria-hidden="true"></span>' : '') : `<span class="num tnum">${trackNumStr}</span>`)
          }
          ${options.showCover ? `<img loading="lazy" decoding="async" class="song-cover" src="${getSynchronousCachedArtUrl(song.coverUrl) || song.coverUrl || getPlaceholderCoverSvg(song.album || song.title || 'Tab')}" alt="" draggable="false" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(song.title || 'Tab')}'">` : ''}
          <span class="t">
            <b>${escapeHtml(song.title)}</b>
            <span class="sub">
              ${options.showArtistAlbum ? ([song.artist, options.hideAlbum ? '' : song.album].filter(Boolean).length ? `<span class="album-label text-truncate">${escapeHtml([song.artist, options.hideAlbum ? '' : song.album].filter(Boolean).join(' · '))}</span>` : '') : (options.showAlbum && song.album ? `<span class="album-label text-truncate">${escapeHtml(song.album)}</span>` : '')}
              ${tuningChipsHtml}
              ${pdfChipHtml}
              ${formatChipHtml}
              ${audioChipHtml}
              ${mappedChipHtml}
              ${multiTabsChipHtml}
              ${syncDotHtml}
            </span>
          </span>
          ${durationText ? `<span class="end tnum">${durationText}</span>` : ''}
          ${hasTabs ? `<button type="button" class="play-default-tab-btn visually-hidden" data-song-id="${song.id}" aria-label="Play ${escapeHtml(song.title)}"></button>` : ''}
        </div>
        <div class="song-actions">
          ${!hasTabs
            ? `<button type="button" class="song-tabs-btn song-tabs-add" data-song-id="${song.id}" data-tabs-mode="add" aria-haspopup="dialog" aria-expanded="false">Add tab</button>`
            : tabOptions.length >= 1
              ? `<button type="button" class="song-tabs-btn" data-song-id="${song.id}" data-tabs-mode="list" aria-haspopup="dialog" aria-expanded="false" aria-label="${listedTabCount === 1 ? '1 tab' : listedTabCount + ' tabs'} for ${escapeHtml(song.title)}. ${listedTabCount === 1 ? 'Open it' : 'Choose one'}">${listedTabCount === 1 ? '1 tab' : listedTabCount + ' tabs'} <span class="song-tabs-chev" aria-hidden="true">\u203a</span></button>`
              : '<span class="song-tabs-spacer" aria-hidden="true"></span>'}
          <button type="button" class="btn btn-sm btn-theme-icon pin-song-btn ${isPinned ? 'text-warning' : 'text-muted'}" data-song-id="${song.id}" title="${isPinned ? 'Unpin song' : 'Pin song'}" aria-label="${isPinned ? 'Unpin song' : 'Pin song'}" aria-pressed="${isPinned}">
            <i class="bi-pin-angle${isPinned ? '-fill' : ''}"></i>
          </button>
          <div class="dropdown">
            <button class="btn btn-sm btn-theme-icon text-muted dropdown-toggle" type="button" data-dropdown-toggle aria-expanded="false" title="Song options" aria-label="Song options">
              <i class="bi-three-dots"></i>
            </button>
            <ul class="dropdown-menu dropdown-menu-end theme-dropdown-menu">
              ${hasTabs ? `<li><button class="dropdown-item small add-to-setlist-btn" data-song-id="${song.id}">Add to setlist</button></li>` : ''}
              ${albumPdfTabs.length > 0 ? (() => {
                const existingPdfTab = tabOptions.find(t => t.isAlbumRange || t.startPage);
                return `${hasTabs ? '<li><hr class="dropdown-divider"></li>' : ''}<li><button class="dropdown-item small set-album-pdf-pages-btn" data-song-id="${song.id}"${existingPdfTab ? ` data-tab-id="${existingPdfTab.id}"` : ''}>${existingPdfTab ? 'Edit' : 'Set'} ${pdfPagesNoun} PDF pages</button></li>`;
              })() : ''}
              <li><button class="dropdown-item small ${song.isCustom ? 'edit-custom-song-btn' : 'edit-song-btn'}" data-song-id="${song.id}">Edit song</button></li>
              ${song.fromFolderLibrary && !song.id.includes('/Books/') ? `<li><button class="dropdown-item small move-song-btn" data-song-id="${song.id}">Move to…</button></li>` : ''}
              <li><button class="dropdown-item small manage-song-files-btn" data-song-id="${song.id}">Manage files</button></li>
              ${song.fromFolderLibrary ? `<li class="folder-files-slot" hidden data-files-path="${escapeHtml(song.id)}"></li>` : ''}
              <li><hr class="dropdown-divider"></li>
              ${song.fromFolderLibrary && songHasTabContent(song) ? `<li><button class="dropdown-item small text-danger delete-song-tabs-btn" data-song-id="${song.id}">Delete all tabs</button></li>` : ''}
              <li><button class="dropdown-item small text-danger delete-song-btn" data-song-id="${song.id}">${song.fromFolderLibrary ? 'Delete song' : 'Remove from library'}</button></li>
            </ul>
          </div>
        </div>
      </div>
    </div>
    `;
}

function getCleanAlbumSongs(songs) {
    const hasCd = (songs || []).some(s => !isDvdOrBlurayMedium(s) && !isVinylOrTapeMedium(s));
    let cleanSongs = (songs || []).filter(s => !isDvdOrBlurayMedium(s) && !(hasCd && isVinylOrTapeMedium(s)));
    return filterInstrumentalBonusDiscs(cleanSongs);
}

/** Collect playable { songId, tabId } entries for an album in medium/track order. */
function getAlbumSetlistItems(songs) {
    const cleanSongs = getCleanAlbumSongs(songs).filter(songHasTabs);
    if (cleanSongs.length === 0) return [];
    const mediaGroups = new Map();
    for (const song of cleanSongs) {
        const medNum = song.mediumNumber || 1;
        if (!mediaGroups.has(medNum)) mediaGroups.set(medNum, []);
        mediaGroups.get(medNum).push(song);
    }
    const ordered = Array.from(mediaGroups.entries())
        .sort((a, b) => a[0] - b[0])
        .flatMap(([, grpSongs]) => grpSongs);
    return ordered.map(song => {
        const tab = (song.defaultTabId && song.tabOptions?.find(t => t.id === song.defaultTabId)) || song.tabOptions?.[0];
        return { songId: song.id, tabId: tab?.id || null };
    });
}

/** The "\u2026" menu of one disc's heading: the album menu's actions that can apply to a part of an album. `songs` are all of the disc's songs. */
function discMenuHtml(albumTitle, discNumber, label, songs) {
    const data = `data-album-title="${escapeHtml(albumTitle)}" data-disc="${discNumber}" data-disc-label="${escapeHtml(label)}"`;
    const item = (cls, text) => `<li><button class="dropdown-item small ${cls}" ${data}>${text}</button></li>`;
    const upper = [
        songs.some(songNeedsTabSearch) ? item('disc-bulk-search-btn', 'Bulk tab search') : '',
        songs.some(songNeedsAudioSearch) ? item('disc-bulk-audio-btn', 'Bulk audio search') : '',
        songs.some(songHasTabs) ? item('disc-add-to-setlist-btn', 'Add to setlist') : '',
    ].join('');
    return `
    <div class="dropdown flex-shrink-0">
      <button class="btn btn-sm btn-theme-icon text-muted dropdown-toggle" type="button" data-dropdown-toggle aria-expanded="false" title="${escapeHtml(label)} options" aria-label="${escapeHtml(label)} options">
        <i class="bi-three-dots"></i>
      </button>
      <ul class="dropdown-menu dropdown-menu-end theme-dropdown-menu">
        ${upper}${upper ? '<li><hr class="dropdown-divider"></li>' : ''}
        ${songs.some(songHasTabContent) ? item('text-danger delete-disc-tabs-btn', 'Delete all tabs') : ''}
        ${item('text-danger delete-disc-btn', 'Delete all songs')}
      </ul>
    </div>`;
}

function renderAlbumSongsList(songs, options = {}) {
    let cleanSongs = getCleanAlbumSongs(songs);
    if (isHideNoTabSongsEnabled()) {
        cleanSongs = cleanSongs.filter(songHasTabs);
    }
    if (!cleanSongs || cleanSongs.length === 0) {
        return `<div class="text-muted p-4 text-center">${isHideNoTabSongsEnabled() ? 'No songs with tabs in this album.' : 'No songs in this album.'}</div>`;
    }

    // Group songs by mediumNumber
    const mediaGroups = new Map();
    for (const song of cleanSongs) {
        const medNum = song.mediumNumber || 1;
        if (!mediaGroups.has(medNum)) {
            mediaGroups.set(medNum, {
                mediumNumber: medNum,
                mediumTitle: song.mediumTitle || '',
                mediumFormat: song.mediumFormat || 'CD',
                songs: []
            });
        }
        const grp = mediaGroups.get(medNum);
        if (!grp.mediumTitle && song.mediumTitle) grp.mediumTitle = song.mediumTitle;
        if (!grp.mediumFormat && song.mediumFormat) grp.mediumFormat = song.mediumFormat;
        grp.songs.push(song);
    }

    const groups = Array.from(mediaGroups.values()).sort((a, b) => a.mediumNumber - b.mediumNumber);

    // If only 1 medium and no specific medium title, render song rows directly
    if (groups.length === 1 && !groups[0].mediumTitle) {
        return groups[0].songs.map(song => renderSongRow(song, options)).join('');
    }

    // Multi-disc / multi-medium rendering
    return groups.map(grp => {
        const formatLabel = grp.mediumFormat || 'CD';
        const discTitle = grp.mediumTitle ? `: ${escapeHtml(grp.mediumTitle)}` : '';
        const headerText = `${formatLabel} ${grp.mediumNumber}${discTitle}`;

        return `
        <div class="library-medium-section mb-2">
          <div class="library-disc-header d-flex align-items-center justify-content-between gap-2">
            <span class="min-w-0">${headerText}<span class="library-disc-count"> \u00b7 ${grp.songs.length} ${grp.songs.length === 1 ? 'track' : 'tracks'}</span></span>
            ${options.discMenuAlbum ? discMenuHtml(options.discMenuAlbum, grp.mediumNumber, `${formatLabel} ${grp.mediumNumber}`, songs.filter(s => (s.mediumNumber || 1) === grp.mediumNumber)) : ''}
          </div>
          <div class="d-flex flex-column gap-2">
            ${grp.songs.map(song => renderSongRow(song, options)).join('')}
          </div>
        </div>
        `;
    }).join('');
}

function setupSongRowActions(container) {
    // Delete Entire Album
    container.querySelectorAll('.delete-album-btn, #deleteAlbumBtn').forEach(deleteAlbumBtn => {
        deleteAlbumBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const albumTitle = deleteAlbumBtn.dataset.albumTitle || selectedAlbum?.title;
            if (!selectedArtist || !albumTitle) return;
            const targetAlb = selectedArtist.albums?.find(a => a.title === albumTitle) || selectedAlbum;
            if (!targetAlb) return;

            // The album's song and book folders go, after a note that says what (bulkRemoveDialog.js)
            const { askDeleteAlbum } = await import('./bulkRemoveDialog.js');
            return askDeleteAlbum(selectedArtist.name, targetAlb.title, { onDone: async () => {
                const leavingAlbum = selectedAlbum?.title === targetAlb.title;
                if (leavingAlbum) selectedAlbum = null;
                if (selectedAlbumFilter === targetAlb.title) selectedAlbumFilter = 'all';
                await renderView({ keepScroll: !leavingAlbum });
            } });
        });
    });

    const redraw = () => renderView({ keepScroll: true });
    // Delete all tabs, keeping the songs: one song, an album, the artist
    container.querySelectorAll('.delete-song-tabs-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const song = folderLibrarySong(btn.dataset.songId);
            if (song) (await import('./bulkRemoveDialog.js')).askDeleteSongTabs(song, { onDone: redraw });
        });
    });
    container.querySelectorAll('.delete-album-tabs-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (selectedArtist) (await import('./bulkRemoveDialog.js')).askDeleteAlbumTabs(selectedArtist.name, btn.dataset.albumTitle, { onDone: redraw });
        });
    });
    // One disc of a multi-disc album: the same actions, over that disc's songs
    const discSongs = (btn) => (selectedArtist?.albums?.find(a => a.title === btn.dataset.albumTitle)?.songs || [])
        .filter(s => (s.mediumNumber || 1) === Number(btn.dataset.disc));
    const discName = (btn) => `${btn.dataset.albumTitle}, ${btn.dataset.discLabel}`;
    container.querySelectorAll('.delete-disc-tabs-btn, .delete-disc-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (!selectedArtist) return;
            const dialogs = await import('./bulkRemoveDialog.js');
            const ask = btn.classList.contains('delete-disc-btn') ? dialogs.askDeleteDisc : dialogs.askDeleteDiscTabs;
            ask(selectedArtist.name, btn.dataset.albumTitle, Number(btn.dataset.disc), discName(btn), { onDone: redraw });
        });
    });
    container.querySelectorAll('.disc-add-to-setlist-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const items = getAlbumSetlistItems(discSongs(btn));
            if (items.length === 0) {
                showToast('No songs with tabs on this disc.', 'info');
                return;
            }
            openAddToSetlistModal({
                title: `${discName(btn)} \u00b7 ${items.length} ${items.length === 1 ? 'song' : 'songs'}`,
                items,
                defaultNewName: discName(btn)
            });
        });
    });
    container.querySelectorAll('.disc-bulk-search-btn, .disc-bulk-audio-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const audio = btn.classList.contains('disc-bulk-audio-btn');
            // Not mapped works with no search provider, so audio search opens anywhere
            if (!audio && !isNative() && !defaultSourceFetches()) {
                showToast(BULK_SEARCH_NEEDS_APP, 'warning');
                return;
            }
            await openBulkSearch(discName(btn), discSongs(btn).map(s => s.id), { mode: audio ? 'audio' : 'tabs' });
        });
    });
    container.querySelectorAll('.delete-artist-tabs-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            (await import('./bulkRemoveDialog.js')).askDeleteArtistTabs(btn.dataset.artistName, { onDone: redraw });
        });
    });
    container.querySelectorAll('.delete-artist-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            (await import('./bulkRemoveDialog.js')).askDeleteArtist(btn.dataset.artistName, { onDone: async (out) => {
                if (out.ok) { selectedArtist = null; selectedAlbum = null; selectedFolderPath = []; selectedAlbumFilter = 'all'; activeLibraryPane = 'list'; }
                await renderView({ keepScroll: out.ok === false });
            } });
        });
    });
    container.querySelectorAll('.artist-bulk-search-btn, .artist-bulk-audio-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const name = btn.dataset.artistName;
            const audio = btn.classList.contains('artist-bulk-audio-btn');
            if (!audio && !isNative() && !defaultSourceFetches()) { showToast(BULK_SEARCH_NEEDS_APP, 'warning'); return; }
            const artist = (await getLibraryHierarchy()).artists.find((a) => a.name === name);
            const songs = [...(artist?.songs || []), ...(artist?.albums || []).flatMap((a) => a.songs || [])];
            await openBulkSearch(name, songs.map((s) => s.id), { mode: audio ? 'audio' : 'tabs' });
        });
    });
    container.querySelectorAll('.explore-artist-albums-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const name = btn.dataset.artistName;
            if (!name || !currentArtistAlbumsViewHandler) return;
            const origHtml = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = '<span class="mt-loader me-1" aria-hidden="true"><i></i><i></i><i></i></span> Looking up...';
            try {
                const artist = (await getLibraryHierarchy()).artists.find((a) => a.name === name) || selectedArtist;
                let artistMbid = artist?.artistMbid
                    || artist?.songs?.find(s => s.artistMbid)?.artistMbid
                    || artist?.albums?.flatMap(a => a.songs || []).find(s => s.artistMbid)?.artistMbid;
                if (!artistMbid) {
                    const results = rankCatalogArtists(await searchMusicBrainz(name, 'artist'), name);
                    artistMbid = results[0]?.id || null;
                }
                if (!artistMbid) {
                    showToast(`Could not find "${name}" in the MusicBrainz Catalog.`, 'warning');
                    btn.innerHTML = origHtml;
                    btn.disabled = false;
                    return;
                }
                viewHistory.push({
                    view: 'library',
                    libraryBrowseMode,
                    selectedArtist,
                    selectedAlbum,
                    selectedAlbumFilter,
                    selectedFolderPath: [...selectedFolderPath],
                    selectedTuning
                });
                const content = document.getElementById('libraryModalContent') || container;
                await currentArtistAlbumsViewHandler(artistMbid, name, content, '');
            } catch (err) {
                console.error('Failed to load artist releases:', err);
                showToast(`Failed to load releases: ${err.message}`, 'error');
                btn.innerHTML = origHtml;
                btn.disabled = false;
            }
        });
    });

    // Add song's default tab to a setlist
    container.querySelectorAll('.add-to-setlist-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const song = folderLibrarySong(btn.dataset.songId);
            const tab = song?.tabOptions && ((song.defaultTabId && song.tabOptions.find(t => t.id === song.defaultTabId)) || song.tabOptions[0]);
            if (song && tab) openAddToSetlistModal({ songId: song.id, tabId: tab.id, title: song.title });
        });
    });

    // Add album's playable songs (in track order) to a setlist
    container.querySelectorAll('.add-album-to-setlist-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const albumTitle = btn.dataset.albumTitle || selectedAlbum?.title;
            const targetAlb = selectedArtist?.albums?.find(a => a.title === albumTitle) || selectedAlbum;
            if (!targetAlb) return;
            const items = getAlbumSetlistItems(targetAlb.songs);
            if (items.length === 0) {
                showToast('No songs with tabs in this album.', 'info');
                return;
            }
            openAddToSetlistModal({
                title: `${targetAlb.title} \u00b7 ${items.length} ${items.length === 1 ? 'song' : 'songs'}`,
                items,
                defaultNewName: targetAlb.title
            });
        });
    });

    // Toggle Pin Song
    container.querySelectorAll('.pin-song-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const songId = btn.dataset.songId;
            const { pinned, ok } = await togglePinSongChecked(songId);
            if (ok) showToast(pinned ? 'Song pinned' : 'Song unpinned', 'info');
            await renderView({ keepScroll: true });
        });
    });

    // Navigate to Album / Folder from Pinned Song Tile
    container.querySelectorAll('.navigate-to-album-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const songId = btn.dataset.songId;
            const artistName = btn.dataset.artistName;
            const albumTitle = btn.dataset.albumTitle;

            const hierarchy = await getLibraryHierarchy();
            const artists = hierarchy.artists || [];

            const targetArtist = artists.find(a => a.name === artistName) ||
                                 artists.find(a => (a.songs && a.songs.some(s => s.id === songId)) ||
                                                  (a.albums && a.albums.some(al => al.songs && al.songs.some(s => s.id === songId))));
            if (targetArtist) {
                selectedArtist = targetArtist;
                if (albumTitle) {
                    selectedAlbum = targetArtist.albums?.find(a => a.title === albumTitle || a.name === albumTitle || a.folderPath === albumTitle) || null;
                    selectedFolderPath = selectedAlbum ? (selectedAlbum.folderPath && selectedAlbum.isCustom ? selectedAlbum.folderPath.split('/') : [selectedAlbum.title || selectedAlbum.name]) : [];
                } else {
                    selectedAlbum = null;
                    selectedFolderPath = [];
                }
                await renderLibraryBrowseView(container);
            }
        });
    });

    // Pinned Card Click -> Play Default Tab or Jump to Album
    container.querySelectorAll('.library-pinned-card').forEach(card => {
        card.addEventListener('click', async (e) => {
            if (e.target.closest('.navigate-to-album-btn') || e.target.closest('.pin-song-btn')) return;
            const songId = card.dataset.songId;
            const song = folderLibrarySong(songId);
            if (song && song.tabOptions?.length > 0) {
                const targetTab = (song.defaultTabId && song.tabOptions.find(t => t.id === song.defaultTabId)) || song.tabOptions[0];
                await loadSongTab(song, targetTab);
            } else if (song) {
                const artistName = card.dataset.songArtist;
                const albumTitle = card.dataset.songAlbum;
                const hierarchy = await getLibraryHierarchy();
                const artists = hierarchy.artists || [];
                const targetArtist = artists.find(a => a.name === artistName);
                if (targetArtist) {
                    selectedArtist = targetArtist;
                    selectedAlbum = targetArtist.albums?.find(a => a.title === albumTitle || a.name === albumTitle) || null;
                    selectedFolderPath = selectedAlbum ? [selectedAlbum.title || selectedAlbum.name] : [];
                    await renderLibraryBrowseView(container);
                } else {
                    showToast('No tab attached to this song yet', 'info');
                }
            }
        });
    });

    // Play default tab
    container.querySelectorAll('.play-default-tab-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const songId = btn.dataset.songId;
            const song = folderLibrarySong(songId);
            if (song && song.tabOptions?.length > 0) {
                const targetTab = (song.defaultTabId && song.tabOptions.find(t => t.id === song.defaultTabId)) || song.tabOptions[0];
                await withButtonBusy(btn, btn.classList.contains('btn-theme-icon') ? '' : 'Opening…', () => loadSongTab(song, targetTab));
            }
        });
    });

    // Tab picker: "Add tab" (no tabs), "n tabs" (several) and add, choose and manage
    container.querySelectorAll('.song-tabs-btn').forEach(btn => {
        btn.addEventListener('click', (e) => { e.stopPropagation(); toggleSongTabsPicker(btn, btn.dataset.songId, btn.dataset.tabsMode); });
    });

    // Set Album PDF page range for song
    container.querySelectorAll('.set-album-pdf-pages-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            openAlbumPdfPagesFor(btn.dataset.songId, btn.dataset.tabId);
        });
    });

    // Create songs from page ranges of a whole-book PDF in a custom folder
    container.querySelector('#addSongsFromBookPdfBtn')?.addEventListener('click', async () => {
        const folderTitle = getBookFolderTitle();
        if (!selectedArtist || !folderTitle) return;
        const albumTabs = await getAlbumTabOptions(selectedArtist.name, folderTitle);
        const bookPdfs = albumTabs.filter(t => (t.name || '').toLowerCase().endsWith('.pdf') || t.fileType === 'pdf');
        openBookPdfSongsModal(selectedArtist.name, { title: folderTitle === 'Custom Music' && !selectedAlbum ? '' : folderTitle }, bookPdfs);
    });

    // Batch Find Tabs from Library Album Block
    container.querySelectorAll('.batch-album-find-tabs-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const albumTitle = btn.dataset.albumTitle;
            const artistName = btn.dataset.artistName;
            const targetAlb = selectedArtist?.albums?.find(a => a.title === albumTitle) || selectedAlbum;
            if (targetAlb) handleAddAlbumBatch({ ...targetAlb, artist: artistName, title: albumTitle }, btn);
        });
    });

    container.querySelectorAll('.batch-album-audio-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const albumTitle = btn.dataset.albumTitle;
            const targetAlb = selectedArtist?.albums?.find(a => a.title === albumTitle) || selectedAlbum;
            if (targetAlb) await openBulkSearch(albumTitle, (targetAlb.songs || []).map((s) => s.id), { mode: 'audio' });
        });
    });

    // Explore Tracklist from Library Album Detail View
    container.querySelectorAll('.explore-album-tracklist-btn, #exploreLibAlbumTracklistBtn').forEach(exploreLibBtn => {
        exploreLibBtn.addEventListener('click', async () => {
            const albumTitle = exploreLibBtn.dataset.albumTitle || selectedAlbum?.title;
            const targetAlb = selectedArtist?.albums?.find(a => a.title === albumTitle) || selectedAlbum;
            if (!selectedArtist || !targetAlb) return;
            const artistName = selectedArtist.name;
            const releaseGroupMbid = targetAlb.albumMbid || targetAlb.songs?.find(s => s.albumMbid)?.albumMbid || null;

            // Save library view state to viewHistory
            viewHistory.push({
                view: 'library',
                libraryBrowseMode,
                selectedArtist,
                selectedAlbum: targetAlb,
                selectedAlbumFilter,
                selectedFolderPath: [...selectedFolderPath],
                selectedTuning
            });

            // The menu closes on the click, so the loading view is drawn at once; an album with no id is looked up from inside it
            const content = document.getElementById('libraryModalContent') || container;
            await exploreAlbumTracklist(releaseGroupMbid, content, null, {
                title: targetAlb.title,
                artist: artistName,
                year: targetAlb.year,
                coverUrl: targetAlb.coverUrl,
                resolveMbid: async () => {
                    const results = await searchMusicBrainz(`${artistName} ${targetAlb.title}`, 'album');
                    const match = results.find(r => (r.title || '').toLowerCase() === targetAlb.title.toLowerCase()) || results[0];
                    return match?.id || null;
                }
            });
        });
    });

    // Album Tabs Actions
    container.querySelectorAll('.import-album-tab-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            const folderTitle = btn.dataset.albumTitle || getBookFolderTitle();
            if (!selectedArtist || !folderTitle) return;
            openFromProvider(btn.dataset.providerId, {
                isAlbumTab: true,
                artistName: selectedArtist.name,
                albumTitle: folderTitle,
                artist: selectedArtist.name,
                songName: folderTitle,
                query: `${selectedArtist.name} ${folderTitle}`
            });
        });
    });

    container.querySelectorAll('.play-album-tab-chip-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            if (e.target.closest('.remove-album-tab-chip-btn')) return;
            e.stopPropagation();
            const folderTitle = btn.dataset.albumTitle || getBookFolderTitle();
            if (!selectedArtist || !folderTitle) return;
            const tabId = btn.dataset.tabId;
            const albumTabs = await getAlbumTabOptions(selectedArtist.name, folderTitle);
            const tab = albumTabs.find(t => t.id === tabId);
            if (tab) {
                await loadSongTab({
                    title: selectedAlbum ? selectedAlbum.title : (btn.dataset.albumTitle || tab.name || folderTitle),
                    artist: selectedArtist.name,
                    album: folderTitle,
                    coverUrl: selectedAlbum?.coverUrl
                }, tab);
            }
        });
    });

    container.querySelectorAll('.remove-album-tab-chip-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const folderTitle = getBookFolderTitle();
            if (!selectedArtist || !folderTitle) return;
            const tabId = btn.dataset.tabId;
            // Removing a book removes its folder, with the songs made from its pages (the note names them)
            const { folderAlbumBookTabs } = await import('./folderLibrarySongs.js');
            const tab = (folderAlbumBookTabs(selectedArtist.name, folderTitle) || []).find((t) => t.id === tabId);
            if (!tab?.folderBookPath) { showToast(BOOKS_NOT_CHANGED, 'info'); return; }
            const { openPathDeleteBook } = await import('./pathMoveDialog.js');
            await openPathDeleteBook(tab.folderBookPath, { title: tab.name.replace(/\.pdf$/i, ''), onDeleted: () => { window.dispatchEvent(new CustomEvent('libraryDataChanged')); renderView({ keepScroll: true }); } });
        });
    });


    // Manage an album's books: open, remove, or move to another album
    container.querySelectorAll('.manage-album-tabs-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (!selectedArtist) return;
            await manageFolderBooks(btn, selectedArtist.name, btn.dataset.albumTitle);
        });
    });

    // The song's files: every tab, audio file, video and set of sync points, to move or delete
    container.querySelectorAll('.manage-song-files-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const { openPathFilesDialog } = await import('./pathFilesDialog.js');
            openPathFilesDialog(btn.dataset.songId, { onChanged: () => renderView({ keepScroll: true }) });
        });
    });

    // Edit a catalog song's title, artist, album and track number (in Edit Mode)
    container.querySelectorAll('.edit-song-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const { openPathEditSong } = await import('./pathMoveDialog.js');
            openPathEditSong(btn.dataset.songId, { onSaved: () => window.dispatchEvent(new CustomEvent('libraryDataChanged')) });
        });
    });

    // Edit an artist's name (moving or merging its folder)
    container.querySelectorAll('.edit-artist-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const artistName = btn.dataset.artistName;
            if (!artistName) return;
            const { openPathEditArtist } = await import('./pathMoveDialog.js');
            openPathEditArtist(artistName, {
                onSaved: ({ artist } = {}) => {
                    if (artist && selectedArtist?.name === artistName) {
                        selectedArtist = { ...selectedArtist, name: artist, artistMbid: null };
                        selectedAlbumFilter = 'all';
                    }
                    window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                },
            });
        });
    });

    // Edit an album's title, artist and year for all its songs (in Edit Mode)
    container.querySelectorAll('.edit-album-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (!selectedArtist) return;
            const oldTitle = btn.dataset.albumTitle;
            const oldArtist = selectedArtist.name;
            const { openPathEditAlbum } = await import('./pathMoveDialog.js');
            openPathEditAlbum(
                { artistName: oldArtist, albumTitle: oldTitle },
                { onSaved: ({ artist, album } = {}) => {
                    if (selectedAlbum?.title === oldTitle) selectedAlbum = null;
                    if (selectedAlbumFilter === oldTitle) selectedAlbumFilter = artist && artist !== oldArtist ? 'all' : (album || 'all');
                    window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                } }
            );
        });
    });

    // Edit a custom song (in Edit Mode)
    container.querySelectorAll('.edit-custom-song-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const { openPathEditSong } = await import('./pathMoveDialog.js');   // the edit moves the song folder
            await openPathEditSong(btn.dataset.songId, { onSaved: () => window.dispatchEvent(new CustomEvent('libraryDataChanged')) });
        });
    });

    // Move a song to a Custom Music folder or an Artist/Album
    container.querySelectorAll('.move-song-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const { openPathMoveSongs } = await import('./pathMoveBulk.js');
            await openPathMoveSongs([btn.dataset.songId], {
                currentFolder: selectedFolderPath.join('/'),
                onMoved: () => window.dispatchEvent(new CustomEvent('libraryDataChanged'))
            });
        });
    });

    // Delete song from library (in Edit Mode)
    container.querySelectorAll('.delete-song-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const songId = btn.dataset.songId;
            // Deleting a song deletes its folder, after a note that says what goes (pathMoveDialog.js)
            const { openPathDelete } = await import('./pathMoveDialog.js');
            return openPathDelete(songId, { onDeleted: async () => {
                const hierarchy = await getLibraryHierarchy();   // as below: leave an album or artist that has no songs left
                const currentArtist = hierarchy.artists.find(a => a.name === selectedArtist?.name);
                const currentAlbum = currentArtist?.albums.find(a => a.title === selectedAlbum?.title);
                let selectionChanged = false;
                if (selectedAlbum && (!currentAlbum || currentAlbum.songs.length === 0)) { selectedAlbum = null; selectionChanged = true; }
                if (!currentArtist || (currentArtist.songs.length === 0 && currentArtist.albums.length === 0)) { selectedArtist = null; selectedAlbum = null; selectedFolderPath = []; selectionChanged = true; }
                await renderView({ keepScroll: !selectionChanged });
            } });
        });
    });

    // Import Tab with Provider (Local, Drive, Web Search)
    container.querySelectorAll('.import-tab-provider-btn').forEach(btn => {
        btn.addEventListener('click', () => importTabFromProvider(btn.dataset.songId, btn.dataset.providerId));
    });

    // Drag & Drop tab files onto individual song rows
    container.querySelectorAll('.library-song-row').forEach(row => {
        const songId = row.dataset.songId;
        if (!songId) return;

        // Click row's empty space (outside actions) to play default tab, or toggle selection in select mode
        const handleRowClick = async (e) => {
            if (e.target.closest('button, .tab-row, .dropdown, a, input')) return;
            if (customSelectMode && selectedArtist?.isCustom && row.closest('#libSongsList')) {
                const cb = row.querySelector('.custom-song-check');
                if (cb) {
                    cb.checked = !cb.checked;
                    cb.dispatchEvent(new MouseEvent('click', { bubbles: false, shiftKey: e.shiftKey }));
                }
                return;
            }
            const song = folderLibrarySong(songId);
            if (song && song.tabOptions?.length > 0) {
                const targetTab = (song.defaultTabId && song.tabOptions.find(t => t.id === song.defaultTabId)) || song.tabOptions[0];
                await loadSongTab(song, targetTab);
            } else if (song) {
                // Nothing to play: pressing the row asks where the tab comes from
                const addBtn = row.closest('.library-song-rowwrap')?.querySelector('.song-tabs-add');
                if (addBtn) toggleSongTabsPicker(addBtn, songId, 'add');
            }
        };
        row.addEventListener('click', handleRowClick);
        const rowWrap = row.closest('.library-song-rowwrap');
        if (rowWrap && !rowWrap._hasSongRowClickListener) {
            rowWrap._hasSongRowClickListener = true;
            rowWrap.addEventListener('click', (e) => {
                if (e.target.closest('.library-song-row')) return;
                handleRowClick(e);
            });
        }

        row.addEventListener('dragenter', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!canAcceptTabDrop(e)) {
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
                return;
            }
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
            row.classList.add('song-drop-active');
        });

        row.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!canAcceptTabDrop(e)) {
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
                row.classList.remove('song-drop-active');
                return;
            }
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
            if (!row.classList.contains('song-drop-active')) {
                row.classList.add('song-drop-active');
            }
        });

        row.addEventListener('dragleave', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!row.contains(e.relatedTarget)) {
                row.classList.remove('song-drop-active');
            }
        });

        row.addEventListener('drop', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            row.classList.remove('song-drop-active');

            const files = Array.from(e.dataTransfer?.files || []);
            if (files.length === 0) return;

            let addedCount = 0;
            for (const file of files) {
                const ok = await attachFileToSong(file, songId);
                if (ok) addedCount++;
            }

            if (addedCount > 0) {
                await renderView({ keepScroll: true });
            }
        });
    });

    // Drag & Drop tab files onto album detail page container (auto-matches song)
    const albumDetailView = container.querySelector('.album-detail-view');
    if (albumDetailView && selectedAlbum) {
        albumDetailView.addEventListener('dragenter', (e) => {
            e.preventDefault();
            if (!canAcceptTabDrop(e)) {
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
                return;
            }
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        });

        albumDetailView.addEventListener('dragover', (e) => {
            e.preventDefault();
            if (!canAcceptTabDrop(e)) {
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
                return;
            }
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        });

        albumDetailView.addEventListener('drop', async (e) => {
            if (e.target.closest('.library-song-row')) return;
            e.preventDefault();
            e.stopPropagation();

            const files = Array.from(e.dataTransfer?.files || []);
            if (files.length === 0) return;

            let addedCount = 0;
            for (const file of files) {
                if (isMpakFile(file)) {
                    try {
                        const matchedSong = matchSongInAlbum(selectedAlbum.songs, file.name);
                        // Onto its song's folder, or a song of its own in this album
                        if (matchedSong) { if (await attachFileToSong(file, matchedSong.id)) addedCount++; continue; }
                        const { addMpakFileAsSong } = await import('./folderLibraryAdd.js');
                        const out = await addMpakFileAsSong(file, selectedAlbum.isCustom ? { isCustom: true, folderPath: selectedAlbum.folderPath || null } : { artist: selectedArtist?.name, album: selectedAlbum.title || selectedAlbum.name });
                        if (!out?.ok) throw new Error('Could not add .mpak song file');
                        showToast(`Added "${file.name}" to library`, 'success');
                        addedCount++;
                    } catch (err) {
                        showToast(err?.message || 'Could not add .mpak song file', 'error');
                    }
                    continue;
                }
                const matchedSong = matchSongInAlbum(selectedAlbum.songs, file.name);
                if (matchedSong) {
                    const ok = await attachFileToSong(file, matchedSong.id);
                    if (ok) addedCount++;
                } else if (selectedAlbum.songs?.length > 0) {
                    const ok = await attachFileToSong(file, selectedAlbum.songs[0].id);
                    if (ok) addedCount++;
                } else {
                    if (!(await isSupportedTabFile(file))) {
                        showToast(`"${file.name}" is not a supported tab file (.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak)`, 'warning');
                    }
                }
            }

            if (addedCount > 0) {
                await renderView({ keepScroll: true });
            }
        });
    }

    gamepadManager.onLibraryViewRendered();
}

/** Adds a tab file to a song's folder */
async function attachFileToSong(file, songId) {
    if (!file) return false;
    return (await import('./fileProviders.js')).attachTabToSong(file, { id: songId });
}

/**
 * Match a tab file name against songs in an album
 */
function matchSongInAlbum(songs, fileName) {
    if (!Array.isArray(songs) || songs.length === 0) return null;

    const base = fileName.replace(/\.[^/.]+$/, '').trim();
    const cleanBase = matchKey(base.replace(/^(\d+[\s.-]+|track\s*\d+[\s.-]+|\d+-\d+[\s.-]+)/i, ''), ' ');

    // 1. Direct match
    for (const song of songs) {
        const cleanTitle = matchKey(song.title, ' ');
        if (cleanTitle && (cleanTitle === cleanBase || cleanBase.includes(cleanTitle) || cleanTitle.includes(cleanBase))) {
            return song;
        }
    }

    // 2. Word overlap match
    const baseWords = cleanBase.split(' ').filter(w => w.length >= 3);
    if (baseWords.length > 0) {
        let bestMatch = null;
        let maxOverlap = 0;
        for (const song of songs) {
            const cleanTitle = foldForMatching(song.title);
            let overlap = 0;
            for (const w of baseWords) {
                if (cleanTitle.includes(w)) overlap++;
            }
            if (overlap > maxOverlap) {
                maxOverlap = overlap;
                bestMatch = song;
            }
        }
        if (maxOverlap > 0) return bestMatch;
    }

    return songs.length === 1 ? songs[0] : null;
}

/** Open a library song's tab by id (null tabId = default tab), optionally as part of a setlist. */
const libraryOpenHooks = () => ({
    beforeLoad: () => closeLibraryModal(true),
    onFail: () => { if (!getCurrentFile()) openLibraryModal(); },
});

export async function openLibraryTab(songId, tabId = null, setlistContext = {}) {
    if (!pathLibrary(songId)) return false;
    return openLibraryPath(songId, tabId, setlistContext, libraryOpenHooks());
}

/** Load a song's tab into the viewer: a song opens from its folder, an album book opens as its PDF, whole. */
async function loadSongTab(song, tabOption, setlistContext = {}) {
    if (pathLibrary(song?.id)) return openLibraryTab(song.id, tabOption?.id ?? null, setlistContext);
    const book = tabOption?.folderBookPath;
    const opened = book ? await openLibraryTab(book, tabOption.id, setlistContext) : false;
    if (!opened) showToast(book ? BOOK_NOT_OPENED : `Could not open "${song?.title || tabOption?.name}"`, 'error');
    return opened;
}

async function exploreAlbumTracklist(releaseGroupMbid, container, parentArtist = null, albumPreload = null) {
    if (parentArtist) {
        searchSubView = {
            type: 'tracks',
            releaseGroupMbid,
            fromView: 'library',
            parentArtistMbid: parentArtist.mbid,
            parentArtistName: parentArtist.name,
            parentFromLibrary: Boolean(parentArtist.fromLibrary),
            albumPreload
        };
    } else {
        searchSubView = { type: 'tracks', releaseGroupMbid, fromView: 'library', albumPreload };
    }
    const targetContainer = container;
    const thisFetchToken = ++currentExploreTracklistToken;

    const preloadTitle = albumPreload?.title || '';
    const preloadArtist = albumPreload?.artist || parentArtist?.name || '';
    const preloadYear = albumPreload?.year || '';
    const preloadCover = getSynchronousCachedArtUrl(albumPreload?.coverUrl) || albumPreload?.coverUrl || (preloadTitle ? getPlaceholderCoverSvg(preloadTitle) : '');

    const goBackToAlbumsOrParent = () => {
        currentExploreTracklistToken++;
        if (parentArtist?.mbid && currentArtistAlbumsViewHandler) {
            searchSubView = null;
            currentArtistAlbumsViewHandler(parentArtist.mbid, parentArtist.name, targetContainer, libraryFilterQuery);
        } else if (targetContainer.id === 'libFilteredSearchResults') {
            searchSubView = null;
            document.querySelector('#libFilterInput')?.dispatchEvent(new Event('input'));
        } else {
            handleBack();
        }
    };

    targetContainer.innerHTML = `
    <div class="search-artist-albums-view">
      <div class="search-subview-head d-flex align-items-center justify-content-between mb-3">
        <button type="button" class="search-back-btn" id="cancelFetchTracklistBtn">
          <i class="bi-chevron-left" aria-hidden="true"></i> <span>Albums</span>
        </button>
      </div>

      ${preloadTitle ? `
      <!-- Album Header Banner (Preloaded) -->
      <div class="d-flex align-items-center gap-3 p-3 mb-3" style="background: var(--s1); border-radius: var(--r-card);">
        <img loading="lazy" decoding="async" src="${preloadCover}" class="album-header-cover flex-shrink-0" style="width: 56px; height: 56px; border-radius: var(--r-control); object-fit: cover; background: var(--s3);" alt="${escapeHtml(preloadTitle)}" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(preloadTitle)}'">
        <div class="min-w-0 flex-grow-1">
          <div class="fw-bold text-truncate" style="font-family: var(--font-display, inherit); font-size: 1.15rem; color: var(--ink);">${escapeHtml(preloadTitle)}</div>
          <div class="small text-truncate" style="color: var(--ink2);">
            ${escapeHtml(preloadArtist)}${preloadYear ? ` · ${preloadYear}` : ''}
          </div>
        </div>
      </div>
      ` : ''}

      <div class="text-center py-5 text-muted" id="tracklistLoadingSpinner">
        <div class="mt-loader mb-2" role="status"><i></i><i></i><i></i><span class="visually-hidden">Loading…</span></div>
        <div class="mb-3">Fetching album tracklist…</div>
      </div>
      <div class="search-stream-list" id="albumTracksChecklist" style="display: none;"></div>
    </div>
    `;

    hydrateCachedImages(targetContainer);
    targetContainer.querySelector('#cancelFetchTracklistBtn')?.addEventListener('click', goBackToAlbumsOrParent);

    try {
        if (!releaseGroupMbid) {
            releaseGroupMbid = await albumPreload?.resolveMbid?.();
            if (thisFetchToken !== currentExploreTracklistToken || !targetContainer.isConnected) return;
            if (!releaseGroupMbid) {
                showToast(`Could not find "${preloadTitle}" in the MusicBrainz Catalog.`, 'warning');
                // Back to the album, with nothing left to go forward to
                if (await handleBack()) forwardHistory.pop();
                return;
            }
            if (searchSubView) searchSubView.releaseGroupMbid = releaseGroupMbid;
        }
        const albumData = await getAlbumTracks(releaseGroupMbid);
        if (thisFetchToken !== currentExploreTracklistToken) return;

        if (!albumData || !albumData.tracks || albumData.tracks.length === 0) {
            targetContainer.innerHTML = `
            <div class="search-artist-albums-view">
              <div class="search-subview-head d-flex align-items-center justify-content-between mb-3">
                <button type="button" class="search-back-btn" id="backToAlbumsListBtn">
                  <i class="bi-chevron-left" aria-hidden="true"></i> <span>Albums</span>
                </button>
              </div>
              <div class="text-center py-4 text-muted">No tracklist available for this album.</div>
            </div>`;
            targetContainer.querySelector('#backToAlbumsListBtn')?.addEventListener('click', goBackToAlbumsOrParent);
            return;
        }

        const existingSongs = (await folderLibrarySongs()) ?? [];
        const existingSongMap = new Map();
        for (const s of existingSongs) {
            if (s.recordingMbid) existingSongMap.set(`rec:${s.recordingMbid}`, s);
            existingSongMap.set(`${(s.artist || '').toLowerCase().trim()}:::${(s.title || '').toLowerCase().trim()}`, s);
        }

        const cleanTracks = cleanAlbumTracks(albumData.tracks);

        const repeats = assignRepeatedTracks(cleanTracks, existingSongs, { artist: albumData.artist, album: albumData.title });
        const missingTracks = cleanTracks.filter(t => {
            if (t.repeatedTitle) return !repeats.has(t);
            const inLib = (t.recordingMbid && existingSongMap.has(`rec:${t.recordingMbid}`)) ||
                          (t.id && existingSongMap.has(`rec:${t.id}`)) ||
                          existingSongMap.has(`${(albumData.artist || '').toLowerCase().trim()}:::${(t.title || '').toLowerCase().trim()}`);
            return !inLib;
        });

        const trackSongItem = (track, songId = null) => albumTrackSongItem(albumData, track, songId);
        // Tracks with no tab yet (in the library or not), in track order: what "Add tabs" walks through
        const tracksWithoutTab = cleanTracks.map(t => {
            const song = t.repeatedTitle ? repeats.get(t) : (t.recordingMbid && existingSongMap.get(`rec:${t.recordingMbid}`)) ||
                         (t.id && existingSongMap.get(`rec:${t.id}`)) ||
                         existingSongMap.get(`${(albumData.artist || '').toLowerCase().trim()}:::${(t.title || '').toLowerCase().trim()}`);
            return !song ? trackSongItem(t) : (!songHasTabs(song) ? trackSongItem(t, song.id) : null);
        }).filter(Boolean);

        const allInLib = cleanTracks.length > 0 && missingTracks.length === 0;
        const partialInLib = missingTracks.length > 0 && missingTracks.length < cleanTracks.length;
        const hasAlbumInLibrary = (cleanTracks.length > missingTracks.length) || existingSongs.some(s =>
            (s.albumMbid && (s.albumMbid === albumData.releaseGroupId || s.albumMbid === albumData.releaseId)) ||
            (cleanTitle(s.artist) === cleanTitle(albumData.artist) && cleanTitle(s.album) === cleanTitle(albumData.title))
        );

        const cover = getSynchronousCachedArtUrl(albumData.coverUrl) || albumData.coverUrl || preloadCover || getPlaceholderCoverSvg(albumData.title);

        let addAllBtnHtml = '';
        if (allInLib) {
            // In the library but some without a tab: the way on is a button, not a label that reads as finished
            if (tracksWithoutTab.length) {
                addAllBtnHtml = `
                <button type="button" class="btn btn-sm btn-theme-primary px-3 flex-shrink-0" id="addTabsWalkBtn">
                  Add tabs (${tracksWithoutTab.length})
                </button>
                `;
            } else {
                addAllBtnHtml = `<span class="text-muted small flex-shrink-0">All tracks in library</span>`;
            }
        } else {
            addAllBtnHtml = `
            <button type="button" class="btn btn-sm btn-theme-primary px-3 flex-shrink-0" id="addTabsWalkBtn">
              Add tabs${hasAlbumInLibrary ? ` (${tracksWithoutTab.length})` : ''}
            </button>
            `;
        }

        targetContainer.innerHTML = `
        <div class="search-artist-albums-view">
          <div class="search-subview-head d-flex align-items-center justify-content-between flex-wrap gap-2 mb-3">
            <button type="button" class="search-back-btn" id="backToAlbumsListBtn">
              <i class="bi-chevron-left" aria-hidden="true"></i> <span>Albums</span>
            </button>
            <div class="d-flex align-items-center gap-2 flex-wrap">
              <button type="button" class="btn btn-sm btn-theme-outline px-3 flex-shrink-0 ${hasAlbumInLibrary ? '' : 'd-none'}" id="updateAlbumMetadataBtn" title="Update metadata for this album and its songs in your library">
                Update metadata
              </button>
              <button type="button" class="btn btn-sm btn-theme-outline px-3 flex-shrink-0 ${hasAlbumInLibrary ? '' : 'd-none'}" id="viewAlbumInLibraryBtn">
                View in library
              </button>
              ${addAllBtnHtml}
            </div>
          </div>

          <!-- Album Header Banner (Flat Ground Ladder) -->
          <div class="d-flex align-items-center gap-3 p-3 mb-3" style="background: var(--s1); border-radius: var(--r-card);">
            <img loading="lazy" decoding="async" src="${cover}" class="album-header-cover flex-shrink-0" style="width: 56px; height: 56px; border-radius: var(--r-control); object-fit: cover; background: var(--s3);" alt="${escapeHtml(albumData.title)}" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(albumData.title)}'">
            <div class="min-w-0 flex-grow-1">
              <div class="fw-bold text-truncate" style="font-family: var(--font-display, inherit); font-size: 1.15rem; color: var(--ink);">${escapeHtml(albumData.title)}</div>
              <div class="small text-truncate" style="color: var(--ink2);">
                ${escapeHtml(albumData.artist)}${albumData.year ? ` · ${albumData.year}` : ''} · ${cleanTracks.length} ${cleanTracks.length === 1 ? 'track' : 'tracks'}${albumData.country ? ` · ${escapeHtml(albumData.country)}` : ''}
              </div>
            </div>
          </div>

          <!-- Tracks List -->
          <div class="search-stream-list" id="albumTracksChecklist">
            ${renderAddAlbumTracksList(albumData.tracks, existingSongMap, albumData.artist, albumData.excludedTracks, repeats)}
          </div>
        </div>
        `;

        hydrateCachedImages(targetContainer);
        targetContainer.querySelector('#backToAlbumsListBtn')?.addEventListener('click', goBackToAlbumsOrParent);

        targetContainer.querySelector('#updateAlbumMetadataBtn')?.addEventListener('click', async () => {
            const btn = targetContainer.querySelector('#updateAlbumMetadataBtn');
            if (!btn || btn.disabled) return;
            const origHtml = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = '<span class="mt-loader me-1" aria-hidden="true"><i></i><i></i><i></i></span> Updating…';
            try {
                const stats = await updateFolderAlbumMetadata({ ...albumData, tracks: cleanTracks });
                if (!stats) throw new Error('This device keeps no library');
                if (stats.problems.length) {
                    console.warn('Album metadata:', stats.problems);
                    showToast(`${stats.problems.length} ${stats.problems.length === 1 ? 'song' : 'songs'} could not be updated`, 'warning');
                } else if (stats.updated > 0) {
                    showToast(`Updated metadata for "${albumData.title}" (${stats.updated} ${stats.updated === 1 ? 'song' : 'songs'})`, 'success');
                } else {
                    showToast(`Metadata for "${albumData.title}" is already up to date`, 'info');
                }
                window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                await exploreAlbumTracklist(releaseGroupMbid, container, parentArtist, albumPreload);
            } catch (err) {
                console.error('Failed to update album metadata:', err);
                showToast(`Failed to update metadata: ${err.message}`, 'error');
                btn.innerHTML = origHtml;
                btn.disabled = false;
            }
        });

        targetContainer.querySelector('#viewAlbumInLibraryBtn')?.addEventListener('click', async () => {
            pushLibraryNavigationState();
            const { artist, album } = await findLibraryAlbum(albumData.artist, albumData.title, {
                artistMbid: albumData.artistMbid,
                albumMbid: albumData.releaseGroupId || albumData.releaseId || null,
            });
            await showInArtistPane(artist, album);
        });

        targetContainer.querySelector('#addTabsWalkBtn')?.addEventListener('click', () => {
            // The dialog's other way out: the songs not in the library yet are added now, and tabs come later
            const addAlbumWithoutTabs = allInLib ? null : async () => {
                const tracksToAdd = partialInLib ? missingTracks : albumData.tracks;
                await addAlbumToLibrary(albumData, tracksToAdd);
                showToast(`Added ${tracksToAdd.length} ${tracksToAdd.length === 1 ? 'track' : 'tracks'} to library`, 'success');
                window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                await exploreAlbumTracklist(releaseGroupMbid, container, parentArtist, albumPreload);
            };
            openAddTabsWalk(tracksWithoutTab, document.getElementById('addTabsWalkBtn'), { addAlbum: addAlbumWithoutTabs });
        });

        // Add single track / find tab
        targetContainer.querySelectorAll('.add-single-track-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.dataset.trackIdx, 10);
                const track = albumData.tracks[idx];
                const songItem = albumTrackSongItem(albumData, track, btn.dataset.songId || null);
                // The same dialog as a song result; the track is made in the library only when something is added
                await openAddTabForSong(songItem);
            });
        });

        targetContainer.querySelectorAll('.search-stream-row[data-type="album-track-row"]').forEach(row => {
            row.addEventListener('click', (e) => {
                if (e.target.closest('button, a, input')) return;
                const addBtn = row.querySelector('.add-single-track-btn');
                if (addBtn && !addBtn.disabled) {
                    addBtn.click();
                }
            });
        });

        // A track added from the Add tab dialog changes its row: draw the list again once, while this list is still the one shown
        window.addEventListener('libraryDataChanged', () => {
            if (thisFetchToken === currentExploreTracklistToken && targetContainer.isConnected) exploreAlbumTracklist(releaseGroupMbid, container, parentArtist, albumPreload);
        }, { once: true });

        gamepadManager.onLibraryViewRendered();
    } catch (err) {
        if (thisFetchToken !== currentExploreTracklistToken) return;
        targetContainer.innerHTML = `
        <div class="search-artist-albums-view">
          <div class="search-subview-head d-flex align-items-center justify-content-between mb-3">
            <button type="button" class="search-back-btn" id="backToAlbumsListBtn">
              <i class="bi-chevron-left" aria-hidden="true"></i> <span>Albums</span>
            </button>
          </div>
          <div class="text-danger py-4 text-center">Failed to load tracklist: ${escapeHtml(err.message)}</div>
        </div>`;
        targetContainer.querySelector('#backToAlbumsListBtn')?.addEventListener('click', goBackToAlbumsOrParent);
    }
}

function renderAddAlbumTracksList(tracks, existingSongMap = new Map(), artistName = '', excludedTracks = [], repeats = new Map()) {
    const hasCd = (tracks || []).some(t => !isDvdOrBlurayMedium(t) && !isVinylOrTapeMedium(t));
    let cleanTracks = (tracks || []).filter(t => !isDvdOrBlurayMedium(t) && !(hasCd && isVinylOrTapeMedium(t)));
    cleanTracks = filterInstrumentalBonusDiscs(cleanTracks);
    if (!cleanTracks || cleanTracks.length === 0) return '';

    // Tracks left out of the album (instrumental bonus discs, video and vinyl media) stay visible but grayed out
    const keptTracks = new Set(cleanTracks);
    const leftOut = [
        ...(tracks || []).filter(t => !keptTracks.has(t)).map(t => ({
            ...t,
            excludedReason: isDvdOrBlurayMedium(t) ? 'video' : (isVinylOrTapeMedium(t) ? 'vinyl' : 'instrumental')
        })),
        ...(excludedTracks || [])
    ];

    const mediaGroups = new Map();
    const addToGroup = (t, idx, excluded) => {
        const medNum = t.mediumNumber || 1;
        if (!mediaGroups.has(medNum)) {
            mediaGroups.set(medNum, {
                mediumNumber: medNum,
                mediumTitle: t.mediumTitle || '',
                mediumFormat: t.mediumFormat || 'CD',
                items: []
            });
        }
        const grp = mediaGroups.get(medNum);
        if (!grp.mediumTitle && t.mediumTitle) grp.mediumTitle = t.mediumTitle;
        if (!grp.mediumFormat && t.mediumFormat) grp.mediumFormat = t.mediumFormat;
        grp.items.push({ track: t, idx, excluded });
    };
    cleanTracks.forEach((t, idx) => addToGroup(t, idx, false));
    leftOut.forEach((t, idx) => addToGroup(t, idx, true));
    mediaGroups.forEach(grp => grp.items.sort((a, b) => (a.excluded === b.excluded ? (a.track.trackNumber || 0) - (b.track.trackNumber || 0) : 0)));

    const groups = Array.from(mediaGroups.values()).sort((a, b) => a.mediumNumber - b.mediumNumber);

    const excludedLabels = { instrumental: 'Instrumental', video: 'Video disc', vinyl: 'Vinyl or tape' };

    const renderTrackItem = (t, idx, excluded) => {
        const trackNum = t.trackNumber ? (t.trackNumber < 10 ? `0${t.trackNumber}` : `${t.trackNumber}`) : `${idx + 1}`;
        const durationText = formatTrackDuration(t.length);

        if (excluded) {
            const reason = excludedLabels[t.excludedReason] || 'Excluded';
            return `
            <div class="search-stream-row is-excluded opacity-50" title="Not added: ${escapeHtml(reason)}">
              <span class="search-track-num tnum">${trackNum}</span>
              <div class="search-row-meta min-w-0 flex-grow-1">
                <div class="search-row-title text-truncate text-muted">${escapeHtml(t.title)}</div>
                <div class="search-row-sub text-truncate">${escapeHtml(reason)}</div>
              </div>
            </div>
            `;
        }

        const existingSong = t.repeatedTitle ? repeats.get(t) || null : (t.recordingMbid && existingSongMap.get(`rec:${t.recordingMbid}`)) ||
                             (t.id && existingSongMap.get(`rec:${t.id}`)) ||
                             existingSongMap.get(`${(artistName || '').toLowerCase().trim()}:::${(t.title || '').toLowerCase().trim()}`) || null;

        const isSongInLib = Boolean(existingSong);
        const hasTabInLib = isSongInLib && songHasTabs(existingSong);

        let actionHtml = '';
        if (hasTabInLib) {
            actionHtml = `<span class="text-muted small flex-shrink-0 ms-2">In library</span>`;
        } else if (isSongInLib) {
            actionHtml = `
            <button type="button" class="btn btn-sm lib-ghost-action add-single-track-btn flex-shrink-0 ms-2" data-track-idx="${idx}" data-song-id="${existingSong.id}" aria-label="Add tab">
              Add tab
            </button>
            `;
        } else {
            actionHtml = `
            <button type="button" class="btn btn-sm lib-ghost-action add-single-track-btn flex-shrink-0 ms-2" data-track-idx="${idx}" aria-label="Add tab">
              Add tab
            </button>
            `;
        }

        return `
        <div class="search-stream-row is-navigable" data-type="album-track-row" data-track-idx="${idx}" tabindex="0">
          <span class="search-track-num tnum">${trackNum}</span>
          <div class="search-row-meta min-w-0 flex-grow-1">
            <div class="search-row-title text-truncate">${escapeHtml(t.title)}</div>
            ${durationText ? `<div class="search-row-sub text-truncate">${durationText}</div>` : ''}
          </div>
          ${actionHtml}
        </div>
        `;
    };

    if (groups.length === 1 && !groups[0].mediumTitle) {
        return groups[0].items.map(({ track, idx, excluded }) => renderTrackItem(track, idx, excluded)).join('');
    }

    return groups.map(grp => {
        const formatLabel = grp.mediumFormat || 'CD';
        const discTitle = grp.mediumTitle ? ` · ${escapeHtml(grp.mediumTitle)}` : '';
        const headerText = `${formatLabel} ${grp.mediumNumber}${discTitle}`;
        const keptCount = grp.items.filter(item => !item.excluded).length;

        return `
        <div class="search-stream-section">
          <div class="search-stream-section-title">
            <span>${escapeHtml(headerText)}</span>
            <span class="search-stream-count">· ${keptCount} ${keptCount === 1 ? 'track' : 'tracks'}</span>
          </div>
          ${grp.items.map(({ track, idx, excluded }) => renderTrackItem(track, idx, excluded)).join('')}
        </div>
        `;
    }).join('');
}

// -----------------------------------------------------------------------------
// 3. RECENTS VIEW (Enriched with Library & Metadata, Edit Mode & Individual Delete)
// -----------------------------------------------------------------------------
/** Opens a recent item's tab from its song's folder; opening it from here records nothing. */
export async function openRecentItem(r) {
    if (pathLibrary(r.librarySongId) && await openLibraryPath(r.librarySongId, r.tabId || null, {}, libraryOpenHooks())) return;
    showToast(`File "${r.name}" could not be opened.`, 'warning');
}

// The "Add tab" sources for this client, straight from the provider registry: Web Search and From URL when a library is kept.
// `attrs` ties each row to its song or album.
function addTabProviderItemsHtml(buttonClass, attrs = '') {
    const order = ['local', 'url', 'web-search'];
    const rank = (p) => { const i = order.indexOf(p.id); return i < 0 ? order.length : i; };
    return [...getFileProviders()].sort((a, b) => rank(a) - rank(b)).map((p) => {
        const tint = String(p.icon).startsWith('icon-') ? '' : ` ${p.iconColorClass || ''}`;
        return `<li><button class="dropdown-item small ${buttonClass}" ${attrs} data-provider-id="${escapeHtml(p.id)}"><i class="${escapeHtml(p.icon || 'bi-file-earmark')} me-2${tint}"></i> ${escapeHtml(p.name)}</button></li>`;
    }).join('');
}

let classtabPieceCount = 0;
let classtabUnsub = null;
// Tools page: a rack of instruments. Rows are grouped by what they are for (a gap, no heading) and carry a plain readout
// of real state where there is some; the open tool fills a stage beside the list. Chords, Scales, Circle of fifths, Tuner,
// Metronome, Jam, Classical tab and Open file render in the page.
function renderToolsView(container) {
    const $ = (id) => document.getElementById(id);
    // A readout is a plain note of real state on the right of a row; a tool with nothing real to say has none.
    const stored = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
    const chordsReadout = () => {
        const parts = [];
        const strings = parseInt(stored('majestictab_string_count'), 10);
        const offset = parseInt(stored('majestictab_tuning_offset'), 10);
        const capo = parseInt(stored('majestictab_capo'), 10);
        if (strings === 7 || strings === 8) parts.push(`${strings} strings`);
        if (capo > 0) parts.push(`Capo ${capo}`);
        if (Number.isInteger(offset) && offset !== 0) {
            const count = Math.abs(offset);
            parts.push(`${offset > 0 ? '+' : '\u2212'}${count} semitone${count === 1 ? '' : 's'}`);
        }
        return parts.join(' \u00b7 ');
    };
    const tunerReadout = () => {
        const letters = (pitchCraftTuner?.selectedInstrument?.tuning || []).map((n) => String(n).replace(/\d/g, '')).join(' ');
        return letters === 'E A D G B E' ? 'Standard' : letters;
    };
    const jamReadout = () => {
        if (!$('jamToggleBtn')?.classList.contains('jam-active')) return '';
        const full = ($('jamStatusLabel')?.textContent || '').trim();
        return full.startsWith('Hosting') ? full.replace('Hosting', 'Host') : full.split(' \u00b7 ')[0];
    };
    // Pieces in the installed archive: the catalog is read asynchronously, so the row fills in once it arrives
    const classtabReadout = () => (classtabPieceCount > 0 ? `${classtabPieceCount.toLocaleString()} pieces` : '');
    if (libraryHere()) import('./classtab/archive.js').then(async (m) => {   // a browser keeps no archive (libraryHere.js)
        const set = async () => {
            classtabPieceCount = (await m.getCatalogRecord())?.counts?.pieces || 0;
            const el = document.querySelector('[data-read="classtab"]');
            if (el) el.textContent = classtabReadout();
        };
        await set();
        if (!classtabUnsub) classtabUnsub = m.onArchiveChange(() => { m.getCatalogRecord().then(set); });
    }).catch(() => {});
    // Grouped by what the player is doing, musical tools first: theory, then practice aids, then the Classical tab browser
    // on its own, then actions on the library (getting files in, filling, processing, getting them out). The first tool is
    // the one a wide screen opens, so it must be a musician's tool, not a file picker.
    const tools = [
        { id: 'chords', group: 'theory', title: 'Chord library', readout: chordsReadout },
        { id: 'scales', group: 'theory', title: 'Scales' },
        { id: 'circle', group: 'theory', title: 'Circle of fifths' },
        { id: 'tuner', group: 'practice', title: 'Tuner', readout: tunerReadout },
        { id: 'metronome', group: 'practice', title: 'Metronome', readout: () => `${metronome.bpm} bpm`, watch: ['metroBpm'] }
    ];
    if ($('jamToggleBtn') && $('jamPill') && $('jamPill').style.display !== 'none') tools.push({ id: 'jam', group: 'practice', title: 'Jam', readout: jamReadout, watch: ['jamStatusLabel'] });
    // Over web access Import files and the bulk tools add to the library, so each is listed only while the computer allows changes
    const webChanges = isWebRemote() ? { available: () => window.__MT_REMOTE__.allowsChanges() } : {};
    // A browser (libraryHere.js) has no Classical tab browser and no library tools: it stores no archive, and Open is its home screen
    tools.push(
        ...(libraryHere() ? [
            // Web access: the archive download runs in the desktop app
            ...(isWebRemote() ? [] : [{
                id: 'classtab',
                group: 'classtab',
                title: 'Classical tab browser',
                readout: classtabReadout,
                attribution: {
                    label: 'classtab.org',
                    prefix: 'for ',
                    url: CLASSTAB_HOME
                }
            }]),
            { id: 'openfile', group: 'library', title: 'Open file' },
            { id: 'bulkimport', group: 'library', title: 'Import files', readout: bulkImportReadout, ...webChanges },
            { id: 'bulkexport', group: 'library', title: 'Export files', readout: bulkExportReadout },
            { id: 'missingtabs', group: 'bulk', title: 'Bulk tab search', readout: missingTabsReadout, ...webChanges },
            { id: 'missingaudio', group: 'bulk', title: 'Bulk audio search', readout: missingAudioReadout, ...webChanges },
            // Listed once this build says it can split (stemSplit.js)
            { id: 'bulkstems', group: 'bulk', title: 'Bulk separation', readout: bulkStemsReadout, available: async () => Boolean(await canSplit()) },
        ] : [])
    );
    if (libraryHere()) import('./bulkFill/missingTabsTool.js').then((m) => m.refreshMissingTabsCount()).catch(() => {});
    if (libraryHere()) canSplit().then(async (info) => { if (info) await refreshBulkStemsCount(); }).catch(() => {});
    renderToolsPage(container, { tools, escapeHtml });
}

function recentRowHtml(r) {
            const cover = getSynchronousCachedArtUrl(r.coverUrl) || r.coverUrl || getPlaceholderCoverSvg(r.songTitle || r.name);
            const tunings = visibleTuningsForSong({ hiddenTunings: r.hiddenTunings }, Array.isArray(r.tunings) ? r.tunings : []).filter(t => isTuningMatchingInstrument(t));
            const timeAgo = formatTimeAgo(r.openedAt);

            const tabLabel = r.tabName || r.fileName || ((r.name && r.name !== r.songTitle) ? r.name : '');
            const isPdf = Boolean((r.fileName || r.name || '').toLowerCase().endsWith('.pdf') || r.startPage);

            // One quiet line: who, where you stopped, what tuning, how long ago. The file name lives in the tooltip.
            const meta = [
                [r.artist || 'Unknown artist', r.album].filter(Boolean).join(', '),
                r.lastBar && r.totalBars ? `${(r.positionUnit === 'page' || /\.(pdf|txt)$/i.test(r.fileName || r.name || '')) ? 'page' : 'bar'} ${r.lastBar} of ${r.totalBars}` : '',
                ...tunings.map(t => getTuningInfo(t)?.displayName || t),
                timeAgo
            ].filter(Boolean).join(' \u00b7 ');
            const rowTitle = [tabLabel, isPdf && r.startPage ? `p. ${r.startPage}${r.endPage && r.endPage !== r.startPage ? `-${r.endPage}` : ''}` : ''].filter(Boolean).join(' ');

            return `
            <div class="library-row-card recent-row d-flex align-items-center gap-3 open-recent-row ${isRecentsEditMode ? '' : 'library-row-clickable'}" data-recent-id="${escapeHtml(r.id)}" data-recent='${escapeHtml(JSON.stringify(r))}' ${isRecentsEditMode ? '' : 'role="button" tabindex="0"'}>
              <img loading="lazy" decoding="async" src="${cover}" class="artist-thumbnail flex-shrink-0" style="width: 48px; height: 48px;" alt="" draggable="false" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(r.songTitle || r.name)}'">
              <div class="min-w-0 flex-grow-1">
                <h6 class="mb-0 fw-bold text-white text-truncate">${escapeHtml(r.songTitle || r.name)}</h6>
                <div class="small text-truncate tnum">${escapeHtml(meta)}</div>
              </div>
              <div class="recent-row-actions d-flex align-items-center flex-shrink-0">
                ${isRecentsEditMode ? `
                  <button class="btn btn-sm btn-theme-danger delete-recent-item-btn" data-recent-id="${escapeHtml(r.id)}" aria-label="Remove from recents" title="Remove from recents">
                    <i class="bi-trash"></i>
                  </button>
                ` : `
                  <button class="btn btn-sm btn-theme-icon add-recent-to-setlist-btn" data-song-id="${escapeHtml(r.librarySongId)}" data-tab-id="${escapeHtml(r.tabId || '')}" data-title="${escapeHtml(r.songTitle || r.name)}" aria-label="Add to setlist" title="Add to setlist">
                    <i class="bi-collection-play"></i>
                  </button>
                `}
              </div>
            </div>
            `;
}

function bindRecentRows(container, rerender) {
    container.querySelector('#toggleRecentsEditBtn')?.addEventListener('click', () => {
        isRecentsEditMode = !isRecentsEditMode;
        rerender();
    });

    container.querySelectorAll('.delete-recent-item-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const id = btn.dataset.recentId;
            // Edits this device's own recents file only
            const out = await removeFolderRecent(id).catch(() => null);
            if (!out) { showToast('The item was not removed', 'error'); return; }
            const gone = out.entry;
            showToast(out.stillShown ? 'Removed here. Another device still lists it.' : 'Removed item from recents', 'info', 6000, null, gone ? {
                label: 'Undo',
                onClick: async () => { await restoreFolderRecents([gone]); await rerender(); }
            } : null);
            await rerender();
        });
    });

    const clearBtn = container.querySelector('#clearRecentsBtn');
    clearBtn?.addEventListener('click', async () => {
        if (clearBtn.dataset.confirming === 'true') {
            // Empties this device's own recents file only
            const out = await clearFolderRecents().catch(() => null);
            if (!out) { showToast('The history was not cleared', 'error'); return; }
            isRecentsEditMode = false;
            const was = out.entries;
            showToast(out.stillShown ? 'Cleared here. Other devices still list items.' : 'Cleared recent history', 'info', 6000, null, was.length ? {
                label: 'Undo',
                onClick: async () => { await restoreFolderRecents(was); await rerender(); }
            } : null);
            await rerender();
        } else {
            clearBtn.dataset.confirming = 'true';
            clearBtn.innerHTML = '<i class="bi-exclamation-circle me-1"></i> Confirm Clear All?';
            setTimeout(() => {
                if (clearBtn.dataset.confirming === 'true') {
                    clearBtn.dataset.confirming = 'false';
                    clearBtn.innerHTML = '<i class="bi-trash"></i> <span>Clear History</span>';
                }
            }, 4000);
        }
    });

    container.querySelectorAll('.add-recent-to-setlist-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const song = folderLibrarySong(btn.dataset.songId);
            const tabId = (btn.dataset.tabId && song?.tabOptions?.some(t => t.id === btn.dataset.tabId))
                ? btn.dataset.tabId
                : ((song?.defaultTabId && song.tabOptions.find(t => t.id === song.defaultTabId)) || song?.tabOptions?.[0])?.id;
            if (song && tabId) openAddToSetlistModal({ songId: song.id, tabId, title: btn.dataset.title || song.title });
            else showToast('This song has no tab to add.', 'info');
        });
    });

    container.querySelectorAll('.open-recent-row[role="button"]').forEach(btn => {
        const openRecent = () => openRecentItem(JSON.parse(btn.dataset.recent));
        // The whole row opens the tab; the setlist button inside it does not
        btn.addEventListener('click', (e) => {
            if (e.target.closest('button, a')) return;
            openRecent();
        });
        btn.addEventListener('keydown', (e) => {
            if (e.target !== btn) return;
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openRecent();
            }
        });
    });

}

async function renderRecentsView(container) {
    const recents = (await folderRecents(15) ?? []);

    if (recents.length === 0) {
        container.innerHTML = `
        <div class="library-page-container">
          ${libraryHeaderHtml({ activeTab: 'recents', searchId: 'recentsFilterInput', clearId: 'recentsFilterClearBtn', placeholder: 'Search recent songs...', searchLabel: 'Search recent songs', searchDisabled: true })}
          ${libraryEmptyStateHtml({
            icon: 'bi-clock-history',
            title: 'No recent tabs yet',
            message: 'Files and tabs you open will appear here with rich metadata and artwork.',
            actionsHtml: `<button class="btn btn-sm btn-theme-primary px-4" id="recentsEmptyOpenBtn"><i class="bi-folder2-open me-1"></i> Open File</button>`
          })}
        </div>
        `;
        container.querySelector('#recentsEmptyOpenBtn')?.addEventListener('click', () => switchView('openFile'));
        return;
    }

    container.innerHTML = `
    <div class="library-page-container recents-view">
      ${libraryHeaderHtml({ activeTab: 'recents', searchId: 'recentsFilterInput', clearId: 'recentsFilterClearBtn', placeholder: 'Search recent songs...', searchLabel: 'Search recent songs' })}

      ${libraryListToolbarHtml({
        count: `${recents.length} recent ${recents.length === 1 ? 'song' : 'songs'}`,
        actionsHtml: `${isRecentsEditMode ? `
            <button class="btn btn-sm btn-theme-danger p-1 px-3 d-flex align-items-center gap-1" id="clearRecentsBtn" title="Clear all recent history">
              <i class="bi-trash"></i> <span>Clear History</span>
            </button>
            <button class="btn btn-sm btn-theme-primary p-1 px-3 d-flex align-items-center gap-1" id="toggleRecentsEditBtn" title="Done editing">
              <i class="bi-check-lg"></i> <span>Done</span>
            </button>
          ` : `
            <button class="btn btn-sm btn-theme-outline p-1 px-3 d-flex align-items-center gap-1" id="toggleRecentsEditBtn" title="Edit recents list">
              <i class="bi-pencil"></i> <span>Edit</span>
            </button>
          `}`
      })}

      <div class="d-flex flex-column gap-2" id="recentsList">
        ${recents.map(recentRowHtml).join('')}
      </div>
    </div>
    `;

    bindListFilter(container, { inputId: 'recentsFilterInput', clearId: 'recentsFilterClearBtn', rowSelector: '#recentsList .library-row-card' });
    bindRecentRows(container, () => renderRecentsView(container));

    hydrateCachedImages(container);
    gamepadManager.onLibraryViewRendered();
}

// -----------------------------------------------------------------------------
// UTILITIES
// -----------------------------------------------------------------------------
function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatTimeAgo(timestamp) {
    if (!timestamp) return '';
    const diff = Math.floor((Date.now() - timestamp) / 1000);
    if (diff < 60) return 'Just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
}

/**
 * Custom music flow: the "Add custom music" dialog, then the "Add a tab" picker when the song has no file yet.
 * Used by the search row, the Custom Music "+" and the empty-library list.
 */
export async function startAddCustomSong(initialTitle = '', folderPath = '') {
    const { openCustomMusicModal } = await import('./customMusicModal.js');
    let folders = [];
    try {
        const hierarchy = await getLibraryHierarchy();
        const custom = (hierarchy.artists || []).find(a => a.isCustom);
        folders = [...new Set((custom?.albums || []).map(al => (al.folderPath || al.title || '').trim()).filter(Boolean))].sort();
    } catch (_) { /* suggestions only */ }
    openCustomMusicModal({
        initialTitle,
        folderPath,
        folders,
        onSaved: async ({ song, hasTab }) => {
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
            if (!song?.id || hasTab) return;
            // The page redraws on the change; open the picker once the search bar is back to anchor it
            await new Promise(r => setTimeout(r, 150));
            const anchor = document.querySelector('#libFilterInput');
            if (anchor) await toggleSongTabsPicker(anchor, song.id, 'add', { forceOpen: true });
        }
    });
}

/**
 * Displays a themed input modal for text prompts (such as editing tuning names)
 */
export function openThemedInputModal({
    title = 'Input',
    subtitle = '',
    icon = 'bi-pencil-square',
    inputLabel = '',
    placeholder = '',
    initialValue = '',
    confirmText = 'Save',
    onConfirm = () => {}
} = {}) {
    let modal = document.getElementById('themedInputModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'themedInputModal';
        modal.className = 'theme-modal-backdrop';
        document.body.appendChild(modal);
    }

    modal.innerHTML = `
    <div class="theme-modal-card" style="max-width: 440px; width: 90%;">
      <div class="theme-modal-header">
        <div class="theme-modal-title-group">
          <div class="theme-modal-titles">
            <h5 class="modal-title mb-0 fs-6 fw-bold text-white">${escapeHtml(title)}</h5>
            ${subtitle ? `<div class="small text-muted" style="font-size: 0.78rem;">${escapeHtml(subtitle)}</div>` : ''}
          </div>
        </div>
        <div class="theme-modal-actions">
          <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" id="themedInputCloseBtn" aria-label="Close">
            <i class="bi-x-lg"></i>
          </button>
        </div>
      </div>
      <form id="themedInputForm">
        <div class="theme-modal-body p-3">
          ${inputLabel ? `<label class="form-label small text-white-50 mb-2">${escapeHtml(inputLabel)}</label>` : ''}
          <input type="text" class="form-control" id="themedInputField" value="${escapeHtml(initialValue || '')}" placeholder="${escapeHtml(placeholder || '')}" autocomplete="off" required>
        </div>
        <div class="d-flex justify-content-end gap-2 p-3 pt-0 border-0">
          <button type="button" class="btn btn-sm btn-theme-outline px-3" id="themedInputCancelBtn">Cancel</button>
          <button type="submit" class="btn btn-sm btn-theme-primary px-4" id="themedInputConfirmBtn">${escapeHtml(confirmText)}</button>
        </div>
      </form>
    </div>
    `;

    const inputField = modal.querySelector('#themedInputField');
    const form = modal.querySelector('#themedInputForm');
    const closeBtn = modal.querySelector('#themedInputCloseBtn');
    const cancelBtn = modal.querySelector('#themedInputCancelBtn');

    const closeModal = () => {
        modal.classList.remove('show');
        modal.style.display = 'none';
        document.removeEventListener('keydown', handleKeyDown);
    };

    const handleKeyDown = (e) => {
        if (e.key === 'Escape') {
            closeModal();
        }
    };

    closeBtn?.addEventListener('click', closeModal);
    cancelBtn?.addEventListener('click', closeModal);
    modal.onclick = (e) => {
        if (e.target === modal) closeModal();
    };

    form?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const value = (inputField?.value || '').trim();
        if (value) {
            closeModal();
            await onConfirm(value);
        }
    });

    document.addEventListener('keydown', handleKeyDown);
    modal.style.display = 'flex';
    modal.classList.add('show');
    setTimeout(() => {
        if (inputField) {
            inputField.focus();
            inputField.select();
        }
    }, 50);
}

/**
 * Themed dialog to configure start and end page range from an album-level PDF for a specific track.
 */
export function openSetAlbumPdfPagesModal(song, albumPdfTabs = [], existingTab = null, { isCustom = false } = {}) {
    const pdfPagesNoun = isCustom ? 'Book' : 'Album';
    if (!albumPdfTabs || albumPdfTabs.length === 0) {
        showToast('No whole-album PDF found for this album.', 'warning');
        return;
    }

    let modal = document.getElementById('themedAlbumPdfModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'themedAlbumPdfModal';
        modal.className = 'theme-modal-backdrop';
        document.body.appendChild(modal);
    }

    const isEdit = Boolean(existingTab);
    const selectedSourceId = (existingTab && albumPdfTabs.find(t => t.id === existingTab.id)?.id) || albumPdfTabs[0].id;
    const initialTab = albumPdfTabs.find(t => t.id === selectedSourceId) || albumPdfTabs[0];
    const initialStart = existingTab?.startPage || 1;
    const initialEnd = existingTab?.endPage || initialStart;
    const initialName = existingTab?.name || '';

    modal.innerHTML = `
    <div class="theme-modal-card" style="max-width: 480px; width: 90%;">
      <div class="theme-modal-header">
        <div class="theme-modal-title-group">
          <div class="theme-modal-titles">
            <h5 class="modal-title mb-0 fs-6 fw-bold text-white">${isEdit ? 'Edit' : 'Set'} ${pdfPagesNoun} PDF pages</h5>
            <div class="small text-muted" style="font-size: 0.78rem;">${escapeHtml(song.title)}</div>
          </div>
        </div>
        <div class="theme-modal-actions">
          <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" id="themedAlbumPdfCloseBtn" aria-label="Close">
            <i class="bi-x-lg"></i>
          </button>
        </div>
      </div>
      <form id="themedAlbumPdfForm">
        <div class="theme-modal-body p-3 d-flex flex-column gap-3">
          ${albumPdfTabs.length > 1 ? `
            <div>
              <label class="form-label small text-white-50 mb-1">Album PDF Source</label>
              <select class="form-select form-select-sm" id="albumPdfSourceSelect">
                ${albumPdfTabs.map((t) => `<option value="${escapeHtml(t.id)}" ${t.id === selectedSourceId ? 'selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}
              </select>
            </div>
          ` : `
            <div>
              <label class="form-label small text-white-50 mb-1">Album PDF Source</label>
              <div class="small text-white fw-semibold"><i class="bi-file-earmark-pdf text-warning me-1"></i>${escapeHtml(initialTab.name)}</div>
            </div>
          `}
          <div class="row g-2">
            <div class="col-6">
              <label class="form-label small text-white-50 mb-1">Start Page</label>
              <input type="number" class="form-control" id="albumPdfStartPage" min="1" step="1" value="${initialStart}" required>
            </div>
            <div class="col-6">
              <label class="form-label small text-white-50 mb-1">End Page</label>
              <input type="number" class="form-control" id="albumPdfEndPage" min="1" step="1" value="${initialEnd}" required>
            </div>
          </div>
          <div>
            <label class="form-label small text-white-50 mb-1">Tab Name (optional)</label>
            <input type="text" class="form-control" id="albumPdfTabName" value="${escapeHtml(initialName)}" placeholder="${escapeHtml(initialTab.name)} (pp. ${initialStart}-${initialEnd})">
          </div>
        </div>
        <div class="d-flex justify-content-end gap-2 p-3 pt-0 border-0">
          <button type="button" class="btn btn-sm btn-theme-outline px-3" id="themedAlbumPdfCancelBtn">Cancel</button>
          <button type="submit" class="btn btn-sm btn-theme-primary px-4" id="themedAlbumPdfConfirmBtn">${isEdit ? 'Save Changes' : 'Save Tab Range'}</button>
        </div>
      </form>
    </div>
    `;

    const form = modal.querySelector('#themedAlbumPdfForm');
    const closeBtn = modal.querySelector('#themedAlbumPdfCloseBtn');
    const cancelBtn = modal.querySelector('#themedAlbumPdfCancelBtn');
    const sourceSelect = modal.querySelector('#albumPdfSourceSelect');
    const startInput = modal.querySelector('#albumPdfStartPage');
    const endInput = modal.querySelector('#albumPdfEndPage');
    const nameInput = modal.querySelector('#albumPdfTabName');

    const updateNamePlaceholder = () => {
        const selId = sourceSelect ? sourceSelect.value : selectedSourceId;
        const selTab = albumPdfTabs.find(t => t.id === selId) || initialTab;
        const s = parseInt(startInput.value, 10) || 1;
        const e = parseInt(endInput.value, 10) || s;
        nameInput.placeholder = `${selTab.name} (pp. ${s}-${e})`;
    };

    startInput.addEventListener('input', () => {
        if (parseInt(endInput.value, 10) < parseInt(startInput.value, 10)) {
            endInput.value = startInput.value;
        }
        updateNamePlaceholder();
    });
    endInput.addEventListener('input', updateNamePlaceholder);
    sourceSelect?.addEventListener('change', updateNamePlaceholder);

    const closeModal = () => {
        modal.classList.remove('show');
        modal.style.display = 'none';
        document.removeEventListener('keydown', handleKeyDown);
    };

    const handleKeyDown = (e) => {
        if (e.key === 'Escape') closeModal();
    };

    closeBtn?.addEventListener('click', closeModal);
    cancelBtn?.addEventListener('click', closeModal);
    modal.onclick = (e) => {
        if (e.target === modal) closeModal();
    };

    form?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const selId = sourceSelect ? sourceSelect.value : selectedSourceId;
        const selTab = albumPdfTabs.find(t => t.id === selId) || initialTab;
        const startPage = parseInt(startInput.value, 10) || 1;
        const endPage = parseInt(endInput.value, 10) || startPage;
        const customName = (nameInput.value || '').trim() || `${selTab.name} (pp. ${startPage}-${endPage})`;

        // A tab of the song naming the book's PDF and the pages
        try {
            const { folderBookPdfSha } = await import('./folderLibrarySongs.js');
            const sha = await folderBookPdfSha(selTab);
            const out = sha ? await getFolderLibrary().setBookPages(song.id, sha, { startPage, endPage, label: customName }) : null;
            if (!out?.ok) throw new Error(out?.reason || 'the book PDF could not be read');
            closeModal();
            showToast(`${isEdit ? 'Updated' : 'Saved'} PDF page range for ${song.title}`, 'success');
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        } catch (err) {
            console.warn('Could not save the page range:', err);
            showToast('Could not save the page range', 'error');
        }
        await renderView();
    });

    document.addEventListener('keydown', handleKeyDown);
    modal.style.display = 'flex';
    modal.classList.add('show');
    setTimeout(() => {
        if (startInput) {
            startInput.focus();
            startInput.select();
        }
    }, 50);
}



/**
 * Themed dialog to split a whole-book PDF in a custom folder into songs, one per page range.
 */
export function openBookPdfSongsModal(artistName, album, bookPdfs = []) {
    if (!bookPdfs.length) {
        showToast('Attach a book PDF to this folder first.', 'warning');
        return;
    }

    let modal = document.getElementById('themedBookPdfSongsModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'themedBookPdfSongsModal';
        modal.className = 'theme-modal-backdrop';
        document.body.appendChild(modal);
    }

    const rowHtml = (title = '', start = '', end = '') => `
      <div class="book-pdf-song-row d-flex align-items-center gap-2">
        <input type="text" class="form-control form-control-sm book-pdf-title" placeholder="Song title" value="${escapeHtml(title)}">
        <input type="number" class="form-control form-control-sm book-pdf-start flex-shrink-0" min="1" step="1" placeholder="From" value="${start}" style="width: 76px;">
        <input type="number" class="form-control form-control-sm book-pdf-end flex-shrink-0" min="1" step="1" placeholder="To" value="${end}" style="width: 76px;">
        <button type="button" class="btn btn-sm btn-theme-icon book-pdf-remove-row flex-shrink-0" title="Remove row"><i class="bi-x-lg"></i></button>
      </div>`;

    modal.innerHTML = `
    <div class="theme-modal-card" style="max-width: 560px; width: 92%;">
      <div class="theme-modal-header">
        <div class="theme-modal-title-group">
          <div class="theme-modal-titles">
            <h5 class="modal-title mb-0 fs-6 fw-bold text-white">Set book PDF pages</h5>
            <div class="small text-muted" style="font-size: 0.78rem;">${escapeHtml(album.title || artistName)}</div>
          </div>
        </div>
        <div class="theme-modal-actions">
          <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" id="bookPdfCloseBtn" aria-label="Close"><i class="bi-x-lg"></i></button>
        </div>
      </div>
      <form id="bookPdfSongsForm">
        <div class="theme-modal-body p-3 d-flex flex-column gap-3">
          <div>
            <label class="form-label small text-white-50 mb-1">Book PDF</label>
            ${bookPdfs.length > 1 ? `
              <select class="form-select form-select-sm" id="bookPdfSourceSelect">
                ${bookPdfs.map(t => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`).join('')}
              </select>
            ` : `<div class="small text-white fw-semibold"><i class="bi-file-earmark-pdf text-warning me-1"></i>${escapeHtml(bookPdfs[0].name)}</div>`}
          </div>
          <div>
            <div class="d-flex gap-2 small text-white-50 mb-1"><span class="flex-grow-1">Song</span><span style="width: 76px;">First page</span><span style="width: 76px;">Last page</span><span style="width: 31px;"></span></div>
            <div class="d-flex flex-column gap-2" id="bookPdfRows">${rowHtml()}</div>
            <button type="button" class="btn btn-sm btn-theme-outline mt-2 d-inline-flex align-items-center gap-1" id="bookPdfAddRowBtn"><i class="bi-plus-lg"></i> <span>Add Song</span></button>
          </div>
        </div>
        <div class="d-flex justify-content-end gap-2 p-3 pt-0 border-0">
          <button type="button" class="btn btn-sm btn-theme-outline px-3" id="bookPdfCancelBtn">Cancel</button>
          <button type="submit" class="btn btn-sm btn-theme-primary px-4">Save Songs</button>
        </div>
      </form>
    </div>
    `;

    const form = modal.querySelector('#bookPdfSongsForm');
    const rowsEl = modal.querySelector('#bookPdfRows');

    const closeModal = () => {
        modal.classList.remove('show');
        modal.style.display = 'none';
        document.removeEventListener('keydown', handleKeyDown);
    };
    const handleKeyDown = (e) => { if (e.key === 'Escape') closeModal(); };

    modal.querySelector('#bookPdfCloseBtn')?.addEventListener('click', closeModal);
    modal.querySelector('#bookPdfCancelBtn')?.addEventListener('click', closeModal);
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };

    modal.querySelector('#bookPdfAddRowBtn')?.addEventListener('click', () => {
        // Next song most likely starts right after the previous one ends
        const lastEnd = parseInt(Array.from(rowsEl.querySelectorAll('.book-pdf-end')).pop()?.value, 10);
        rowsEl.insertAdjacentHTML('beforeend', rowHtml('', lastEnd ? lastEnd + 1 : '', ''));
        rowsEl.lastElementChild.querySelector('.book-pdf-title')?.focus();
    });

    rowsEl.addEventListener('click', (e) => {
        const rm = e.target.closest('.book-pdf-remove-row');
        if (!rm) return;
        if (rowsEl.children.length > 1) rm.closest('.book-pdf-song-row').remove();
    });

    rowsEl.addEventListener('input', (e) => {
        if (!e.target.classList.contains('book-pdf-start')) return;
        const endInput = e.target.closest('.book-pdf-song-row').querySelector('.book-pdf-end');
        if (!endInput.value || parseInt(endInput.value, 10) < parseInt(e.target.value, 10)) endInput.value = e.target.value;
    });

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const srcId = modal.querySelector('#bookPdfSourceSelect')?.value || bookPdfs[0].id;
        const source = bookPdfs.find(t => t.id === srcId) || bookPdfs[0];
        const entries = [];
        for (const row of rowsEl.querySelectorAll('.book-pdf-song-row')) {
            const title = row.querySelector('.book-pdf-title').value.trim();
            const startPage = parseInt(row.querySelector('.book-pdf-start').value, 10);
            if (!title && !startPage) continue; // untouched row
            const endPage = parseInt(row.querySelector('.book-pdf-end').value, 10) || startPage;
            if (!title || !startPage || endPage < startPage) {
                showToast('Each song needs a title and a valid page range.', 'warning');
                return;
            }
            entries.push({ title, startPage, endPage });
        }
        if (!entries.length) {
            showToast('Add at least one song.', 'warning');
            return;
        }

        // Each song is a slice: a folder inside the book naming its pages
        try {
            const { folderBookPdfSha } = await import('./folderLibrarySongs.js');
            const sha = await folderBookPdfSha(source);
            if (!sha) throw new Error('the book PDF could not be read');
            const out = await getFolderLibrary().addSlices(source.folderBookPath, sha, entries.map((x) => ({ ...x, tuning: source.tuning || null })));
            if (!out?.added.length) throw new Error(out?.failed?.[0]?.reason || 'not added');
            closeModal();
            showToast(`Added ${out.added.length} ${out.added.length === 1 ? 'song' : 'songs'} from ${source.name}`, out.failed.length ? 'warning' : 'success');
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
            await renderView();
        } catch (err) {
            console.warn('Could not add songs from the book:', err);
            showToast('Could not add those songs', 'error');
        }
    });

    document.addEventListener('keydown', handleKeyDown);
    modal.style.display = 'flex';
    modal.classList.add('show');
    setTimeout(() => modal.querySelector('.book-pdf-title')?.focus(), 50);
}
