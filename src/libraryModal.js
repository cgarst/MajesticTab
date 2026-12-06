// libraryModal.js
// Artwork-rich MusicBrainz-powered Tab Library Page aligned to themes.

import { librarySyncButtonHtml } from './librarySyncStatus.js';
import { initNativeTabBar, setNativeTabActive, syncNativeSearch, focusNativeSearch } from './nativeTabBar.js';
import { mountSettingsPage, parkSettingsPage } from './utils/settingsPage.js';
import { setDropdownViewportInsets } from './utils/floating.js';
import {
    getLibraryHierarchy, getLibraryTuningsHierarchy,
    saveSongToLibrary, addAlbumToLibrary, deleteSongFromLibrary,
    deleteAlbumFromLibrary, getSongById, addTabOptionToSong, updateTabOptionOnSong, moveTabOptionToSong, getAllSongs, setDefaultTabOption,
    togglePinSongChecked, toggleArtistPinnedChecked, isArtistPinned, getAlbumTabOptions, addTabOptionToAlbum, removeTabOptionFromAlbum, setDefaultAlbumTabOption, getAlbumTabSongId,
    getRecents as getLegacyRecents, clearRecents, deleteRecentItem, getRecentItem, restoreRecentItem, addRecentOpened, updateRecentPosition,
    updateAlbumMetadataInLibrary, cleanTitle
} from './libraryStore.js';
import { retargetSetlistTab } from './setlistStore.js';
import {
    searchMusicBrainz, getArtistAlbums, getAlbumTracks,
    getPlaceholderCoverSvg, isDvdOrBlurayMedium, isVinylOrTapeMedium,
    filterInstrumentalBonusDiscs, hydrateCachedImages, getSynchronousCachedArtUrl,
    cleanTrackTitleForMatching
} from './musicbrainz.js';
import { rankCatalogArtists, rankCatalogAlbums, rankCatalogSongs, splitCatalogArtists } from './catalogRank.js';
import { getStoredFile, saveStoredFile } from './fileStore.js';
import { loadFile, getCurrentFile } from './main.js';
import { openFromProvider, getFileProviders, openLibraryPath } from './fileProviders.js';
import { cloudStateHtml } from './folderFilesMenu.js';
import { getTarget, targetLabel, syncProviderNames } from './syncBackend.js';
/** The sync location's name for the song rows' cloud icon ("Google Drive"). */
const cloudName = () => { try { return targetLabel(getTarget()); } catch { return 'your cloud'; } };
import { pathLibrary, getFolderLibrary } from './folderLibraryPath.js';
import { folderRecents, removeFolderRecent, clearFolderRecents, restoreFolderRecents } from './folderLibraryRecents.js';
import { folderLibrarySong, markFolderLibraryStale, BOOK_NOT_OPENED, BOOKS_NOT_CHANGED } from './folderLibrarySongs.js';
import { renderOpenFileView } from './openFileModal.js';
import { libraryHere } from './libraryHere.js';
import { renderSetlistsView, openAddToSetlistModal } from './setlistUi.js';
import { detectFileMetadata, getTuningInfo, tuningMatchesQuery, setCustomTuningName, isTuningMatchingInstrument, visibleTuningsForSong, visibleTuningLabel } from './utils/tuningUtils.js';
import { renderTuningBarsSvg } from './utils/tuningVisual.js';
import { updateGlobalAudioControls } from './utils/navigationUtils.js';
import { isSupportedTabFile, canAcceptTabDrop } from './utils/fileHandlingUtils.js';
import { isMpakFile, saveMpakToLibrary } from './mpak.js';
import { mediaTags } from './songLibraryTags.js';
import { showToast } from './utils/toast.js';
import { scoreOptionsState, pauseSynthPlayer } from './gpProcessor/gpPlayer.js';
import { pauseYouTube } from './soundPlayer.js';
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
import { visibleTabs, setOf } from './tabSets.js';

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
import { missingTabsReadout } from './bulkFill/missingTabsTool.js';
import { bulkImportReadout } from './bulkImport/bulkImportTool.js';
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
            searchSubView = null;
            const filterInput = document.querySelector('#libFilterInput');
            if (filterInput) filterInput.dispatchEvent(new Event('input'));
            else await renderLibraryModal();
            return true;
        }
        if (searchSubView && searchSubView.type === 'tracks' && searchSubView.parentArtistMbid) {
            const pMbid = searchSubView.parentArtistMbid;
            const pName = searchSubView.parentArtistName;
            searchSubView = null;
            const filterResults = document.querySelector('#libFilteredSearchResults') || document.querySelector('#libraryModalContent');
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
                selectedAlbum = (selectedFolderPath.length > 0 && selectedArtist?.albums)
                    ? (selectedArtist.albums.find(a => (a.folderPath || a.title) === selectedFolderPath.join('/')) || null)
                    : null;
                await renderView();
                if (poppedFolder) {
                    const card = Array.from(document.querySelectorAll('#libraryModalContent .album-card')).find(el => el.dataset.albumTitle === poppedFolder || el.dataset.folderName === poppedFolder);
                    if (card) gamepadManager.setNavFocus(card);
                }
                return true;
            }
            if (selectedAlbum) {
                const prevAlbumTitle = currentState.selectedAlbum?.title || currentState.selectedAlbum?.name || '';
                selectedAlbum = null;
                await renderView();
                if (prevAlbumTitle) {
                    const card = Array.from(document.querySelectorAll('#libraryModalContent .album-card')).find(el => el.dataset.albumTitle === prevAlbumTitle);
                    if (card) gamepadManager.setNavFocus(card);
                }
                return true;
            }
            if (selectedArtist && (window.innerWidth >= 1000 || activeLibraryPane === 'songs')) {
                const prevArtistName = currentState.selectedArtist?.name || '';
                selectedArtist = null;
                selectedFolderPath = [];
                activeLibraryPane = 'list';
                await renderView();
                if (prevArtistName) {
                    const card = Array.from(document.querySelectorAll('#libraryModalContent .artist-card')).find(el => el.dataset.artistName === prevArtistName);
                    if (card) gamepadManager.setNavFocus(card);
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
    // Leaving a tab keeps where you were in it, for Resume
    import('./gpProcessor/gpPlayer.js').then((m) => m.savePlaybackPosition(true)).catch(() => {});
    import('./main.js').then((m) => m.savePdfReadingPosition?.(true)).catch(() => {});
    import('./textProcessor/textHandler.js').then((m) => m.saveTextReadingPosition?.(true)).catch(() => {});
    // Going back to the library stops whatever song is playing
    pauseSynthPlayer();
    pauseRealAudio();
    pauseYouTube();
    pauseAudioFile();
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
    const modeButtons = document.getElementById('modeButtons');
    const globalAudio = document.getElementById('globalAudioControls');
    const audioSourcePill = document.getElementById('audioSourcePill');
    const navButtons = document.getElementById('navButtons');
    const brandText = document.getElementById('brand-text');
    const songBreadcrumb = document.getElementById('songBreadcrumb');

    if (modeButtons) modeButtons.style.display = 'none';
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

        // Restore top bar for Song Mode
        const modeButtons = document.getElementById('modeButtons');
        const navButtons = document.getElementById('navButtons');
        const brandText = document.getElementById('brand-text');
        const songBreadcrumb = document.getElementById('songBreadcrumb');
        const songTitleEl = document.getElementById('topBarSongTitle');

        if (modeButtons) modeButtons.style.display = currentOpen ? 'flex' : 'none';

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
 * Navigate directly to an album inside the library
 */
export async function navigateToAlbumInLibrary(artistName, albumTitle) {
    await openLibraryModal('library');
    libraryBrowseMode = 'artists';
    activeView = 'library';
    // Leave the global search and any catalog sub-view behind
    libraryFilterQuery = '';
    searchSubView = null;
    const hierarchy = await getLibraryHierarchy();
    const targetArtist = (hierarchy.artists || []).find(a => cleanTrackTitleForMatching(a.name) === cleanTrackTitleForMatching(artistName));
    if (targetArtist) {
        selectedArtist = targetArtist;
        const targetAlbum = (targetArtist.albums || []).find(al => cleanTrackTitleForMatching(al.title || al.name) === cleanTrackTitleForMatching(albumTitle));
        selectedAlbum = targetAlbum || null;
        selectedFolderPath = selectedAlbum ? (selectedAlbum.folderPath && selectedAlbum.isCustom ? selectedAlbum.folderPath.split('/') : [selectedAlbum.title || selectedAlbum.name]) : [];
    } else {
        selectedArtist = null;
        selectedAlbum = null;
        selectedFolderPath = [];
    }
    activeLibraryPane = 'songs';
    const container = document.getElementById('libraryModalContent') || document.getElementById('libraryPage');
    if (container) {
        await renderLibraryBrowseView(container);
    }
}

/**
 * Handle 1-click single song fulfillment: creates library song shell and opens a web search pre-targeted
 */
export async function handleGetTabSingleSong(songItem, { addOnly = false, navigate = false } = {}) {
    if (!songItem) return;
    const title = songItem.title || '';
    const artist = songItem.artist || '';

    // Check if song already exists in library
    let targetSong = songItem.id ? await getSongById(songItem.id) : null;
    if (!targetSong) {
        const hierarchy = await getLibraryHierarchy();
        for (const art of hierarchy.artists || []) {
            if (cleanTrackTitleForMatching(art.name) === cleanTrackTitleForMatching(artist)) {
                for (const s of art.songs || []) {
                    if (cleanTrackTitleForMatching(s.title) === cleanTrackTitleForMatching(title)) {
                        targetSong = s;
                        break;
                    }
                }
                if (!targetSong) {
                    for (const alb of art.albums || []) {
                        for (const s of alb.songs || []) {
                            if (cleanTrackTitleForMatching(s.title) === cleanTrackTitleForMatching(title)) {
                                targetSong = s;
                                break;
                            }
                        }
                        if (targetSong) break;
                    }
                }
            }
            if (targetSong) break;
        }
    }

    if (!targetSong && getFolderLibrary()?.enabled) {   // folder library: a song with no tab yet is its folder with song.json
        const { songMetaOf } = await import('./folderLibraryAdd.js');
        const out = await getFolderLibrary().addMusic({ song: songMetaOf({ title, artist, album: songItem.album || '', recordingMbid: songItem.recordingMbid || songItem.id || '', artistMbid: songItem.artistMbid || '', year: songItem.year || null, trackNumber: songItem.trackNumber || null }) });
        if (!out?.ok) { showToast(`Could not add "${title}" to the library`, 'error'); return null; }
        targetSong = folderLibrarySong(out.path);
        window.dispatchEvent(new CustomEvent('libraryDataChanged'));
    }
    if (!targetSong) {
        targetSong = await saveSongToLibrary({
            title,
            artist,
            album: songItem.album || '',
            recordingMbid: songItem.recordingMbid || songItem.id || '',
            artistMbid: songItem.artistMbid || '',
            coverUrl: songItem.coverUrl || null,
            year: songItem.year || null,
            length: songItem.length || null
        });
        window.dispatchEvent(new CustomEvent('libraryDataChanged'));
    }

    if (addOnly) {
        showToast(`Added "${title}" to library`, 'success');
        if (navigate) await navigateToAlbumInLibrary(targetSong?.artist || artist, targetSong?.album || songItem.album || '');
        return targetSong;
    }

    if (isNative()) {
        const query = `${artist} ${title}`;
        await openWebSearch({
            targetSong,
            artist,
            songName: title,
            query
        });
    } else {
        // The default search provider decides: a service fetches the file here, any other opens a browser tab.
        const fetches = defaultSourceFetches();
        await openWebSearch({ targetSong, artist, songName: title, query: `${artist} ${title}` });
        if (!fetches) showToast('Waiting for downloaded tab — drop it here when finished', 'info');
    }
}

/**
 * Adds an album to the library, links tabs the library already has to its tracks, and opens a web search for the first
 * track still without a tab
 */
export async function handleAddAlbumBatch(albumItem, btnEl, { addOnly = false, navigate = false } = {}) {
    if (!albumItem) return;
    const albumTitle = albumItem.title || albumItem.name || '';
    const artistName = albumItem.artist || albumItem.artistName || '';

    if (btnEl) {
        btnEl.disabled = true;
        btnEl.textContent = 'Preparing...';
    }

    try {
        const hierarchy = await getLibraryHierarchy();
        let artistObj = (hierarchy.artists || []).find(a => cleanTrackTitleForMatching(a.name) === cleanTrackTitleForMatching(artistName));
        let albumObj = artistObj?.albums?.find(al => cleanTrackTitleForMatching(al.title || al.name) === cleanTrackTitleForMatching(albumTitle));

        // If album does not exist in library, fetch tracks and add album
        if (!albumObj) {
            let albumData = null;
            const releaseGroupMbid = albumItem.id || albumItem.releaseGroupMbid || albumItem.albumMbid;
            if (releaseGroupMbid) {
                try {
                    albumData = await getAlbumTracks(releaseGroupMbid);
                } catch (e) {
                    console.warn('[Batch Assistant] Failed to fetch album tracks from MusicBrainz:', e);
                }
            }
            await addAlbumToLibrary({
                title: albumTitle,
                artist: artistName,
                artistMbid: albumData?.artistMbid || albumItem.artistMbid || null,
                releaseGroupId: releaseGroupMbid || albumData?.releaseGroupId || '',
                releaseId: albumData?.releaseId || null,
                year: albumData?.year || albumItem.year || null,
                coverUrl: albumData?.coverUrl || albumItem.coverUrl || null
            }, albumData?.tracks || []);
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
            const updatedHierarchy = await getLibraryHierarchy();
            artistObj = (updatedHierarchy.artists || []).find(a => cleanTrackTitleForMatching(a.name) === cleanTrackTitleForMatching(artistName));
            albumObj = artistObj?.albums?.find(al => cleanTrackTitleForMatching(al.title || al.name) === cleanTrackTitleForMatching(albumTitle));
        }

        if (addOnly) {
            showToast(`Added "${albumTitle}" to library`, 'success');
            if (btnEl) {
                btnEl.textContent = 'In library';
                btnEl.disabled = true;
            }
            if (navigate) await navigateToAlbumInLibrary(artistObj?.name || artistName, albumObj?.title || albumTitle);
            return;
        }

        const albumTracks = albumObj?.songs || [];
        if (albumTracks.length === 0) {
            showToast(`No tracks found for album "${albumTitle}"`, 'warning');
            if (btnEl) {
                btnEl.disabled = false;
                btnEl.textContent = 'Add album';
            }
            return;
        }

        // Pre-flight library scan: match against existing artist songs with tabs
        const existingArtistSongs = [
            ...(artistObj?.songs || []),
            ...(artistObj?.albums || []).flatMap(al => al.songs || [])
        ];

        const queue = albumTracks.map((track, idx) => {
            const cleanTitle = cleanTrackTitleForMatching(track.title);
            let hasTab = songHasTabs(track);
            let alreadyInLib = false;
            let fileName = track.tabOptions?.[0]?.name || null;

            if (!hasTab) {
                const matchSong = existingArtistSongs.find(s => s.id !== track.id && cleanTrackTitleForMatching(s.title) === cleanTitle && songHasTabs(s));
                if (matchSong && matchSong.tabOptions?.[0] && !pathLibrary(track.id)) {   // folder library: a tab is a file in another folder, not linked across songs
                    hasTab = true;
                    alreadyInLib = true;
                    fileName = matchSong.tabOptions[0].name;
                    addTabOptionToSong(track.id, matchSong.tabOptions[0]).catch(() => {});
                }
            } else {
                alreadyInLib = true;
            }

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
        if (btnEl) {
            btnEl.disabled = false;
            btnEl.textContent = 'Add album';
        }
    }
}

const BULK_SEARCH_NEEDS_APP = 'Bulk search needs the MajesticTab desktop or mobile app, or a service as the default search provider (Settings, Web search). On the web, you can add songs individually or drop tab files.';

/** Bulk search of an artist or an album: Fill in missing tabs, listing just their songs that have no tab. */
async function openBulkSearch(label, songIds) {
    (await import('./bulkFill/missingTabsTool.js')).showMissingTabsOf(label, songIds);
    (await import('./utils/toolsPage.js')).openToolOnNextRender('missingtabs');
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
export async function renderLibraryModal() {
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

    await renderView();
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

// // -----------------------------------------------------------------------------
// 1. LIBRARY BROWSER VIEW (Artist > Album > Song / Tunings)
// -----------------------------------------------------------------------------
async function renderLibraryBrowseView(container, { keepScroll = false, keepSongsScroll = false } = {}) {
    const savedScroll = container ? container.scrollTop : 0;
    const savedListPaneScroll = (keepScroll && container) ? (container.querySelector('.pane.list')?.scrollTop || 0) : 0;
    const savedListScroll = (keepScroll && container) ? (container.querySelector('.pane.list .pane-scroll')?.scrollTop || 0) : 0;
    const savedSongsPaneScroll = (keepSongsScroll && container) ? (container.querySelector('.pane.songs')?.scrollTop || 0) : 0;
    const savedSongsScroll = (keepSongsScroll && container) ? (container.querySelector('.pane.songs .pane-scroll')?.scrollTop || 0) : 0;
    if (container) {
        if (!keepScroll) container.scrollTop = 0;
        blurActiveLibraryElement(container);
    }
    syncLibraryBottomNav();
    const hierarchy = await getLibraryHierarchy();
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
    const groupByRowHtml = (extraHtml = '') => artists.length === 0 ? '' : `<div class="lib-groupby-row"><div class="hud-pill-group lib-groupby" role="group" aria-label="Group by">
        <button type="button" class="btn btn-sm ${inTunings ? '' : 'active'}" data-lib-groupby="artists" aria-pressed="${!inTunings}">Artists</button>
        <button type="button" class="btn btn-sm ${inTunings ? 'active' : ''}" data-lib-groupby="tunings" aria-pressed="${inTunings}">Tunings</button>
      </div>${extraHtml}${librarySyncButtonHtml()}</div>`;
    const headerHtml = `
    <div class="library-page-container ${inTunings ? 'tunings-view' : ''}">
      ${libraryHeaderHtml({
        activeTab: 'library',
        searchId: 'libFilterInput',
        clearId: 'libFilterClearBtn',
        placeholder: 'Search your library',
        searchLabel: 'Search library'
    })}
    `;

    if (artists.length === 0) {
        const welcomeTitle = 'Welcome to MajesticTab';
        const welcomeSubtitle = 'Play, practice, and sync guitar tabs.';

        container.innerHTML = headerHtml + libraryListToolbarHtml({}) + `
          <div id="libBrowseContent">
            ${libraryEmptyWelcomeHtml({ title: welcomeTitle, subtitle: welcomeSubtitle })}
          </div>
          <div id="libFilteredSearchResults" style="display: none;"></div>
        </div>
        `;

        bindLibraryToolbarEvents(container);
        // An empty library still searches the catalog and the web
        setupLibraryFilter(container, { hierarchy, artists: [], selectedArtist: null, selectedAlbum: null, selectedTuning: null, pinnedSongs: [] });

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

        makeRowAccessible(container.querySelector('#emptyStateSyncBtn'), async () => {
            try {
                const { openSyncModal } = await import('./syncUi.js');
                await openSyncModal();
            } catch (_) {
                switchView('settings');
            }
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
        const [last] = await getRecents(1);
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
        const tuningsHierarchy = await getLibraryTuningsHierarchy();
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
              message: 'Add songs by importing local tab files or connecting Google Drive.'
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

            const customTopLevel = isCustomArtist && selectedFolderPath.length === 0;
            breadcrumbHtml = customTopLevel ? '' : `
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
                  ${isCustomArtist
                    ? `${currentSubfolders.length > 0 ? `${formatCount(currentSubfolders.length, 'folder')} · ` : ''}${formatBooksSongsLabel(currentBooks, currentSongs.length + currentSubfolders.reduce((acc, f) => acc + f.songsCount, 0))}`
                  : currentSubfolders.length > 0 && currentSongs.length > 0
                    ? `${formatCount(currentSubfolders.length, 'folder')} · ${formatCount(currentSongs.length, 'song')}`
                    : currentSubfolders.length > 0
                      ? formatCount(currentSubfolders.length, 'album')
                      : formatCount(currentSongs.length, 'song')
                  }
                </span>
              </div>
            </div>
            `;

            let shelfHtml = '';
            let detailBodyHtml = '';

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

                const hasAnyAlbumTab = selectedArtist.albums.some(a => (albumTabsMap.get(a.title) || []).length > 0);
                const showArtistEmptyState = totalArtistSongs === 0 && isHideNoTabSongsEnabled() && !hasAnyAlbumTab && selectedAlbumFilter === 'all';

                const albumBlocksHtml = showArtistEmptyState ? '' : albumsToRender.map(alb => {
                    const coverSrc = getSynchronousCachedArtUrl(alb.coverUrl) || alb.coverUrl || getPlaceholderCoverSvg(alb.title);
                    const totalSecs = (alb.songs || []).reduce((acc, s) => acc + (typeof s.length === 'number' ? s.length : 0), 0);
                    const albumDurationText = totalSecs > 0 ? formatTrackDuration(totalSecs) : '';
                    const albTabs = albumTabsMap.get(alb.title) || [];
                    const hasAlbumTabs = albTabs.length > 0;
                    const hasSetlistableSongs = getAlbumSetlistItems(alb.songs).length > 0;

                    return `
                    <div class="album-block" data-album-name="${escapeHtml(alb.title)}">
                      <div class="album-header d-flex align-items-center justify-content-between gap-3">
                        <div class="d-flex align-items-center gap-3 min-w-0">
                          <img src="${coverSrc}" class="album-header-cover flex-shrink-0" alt="" loading="lazy" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(alb.title)}'">
                          <div class="min-w-0">
                            <h4 class="album-header-title text-truncate" title="${escapeHtml(alb.title)}">${escapeHtml(alb.title)}</h4>
                            <div class="album-header-sub tnum">
                              ${alb.year ? `<span>${alb.year}</span><span class="sep">·</span>` : ''}
                              <span>${alb.songs.length} ${alb.songs.length === 1 ? 'track' : 'tracks'}</span>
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
                              ${alb.songs && alb.songs.some(s => !songHasTabs(s)) ? `<li><button class="dropdown-item small batch-album-find-tabs-btn" data-album-title="${escapeHtml(alb.title)}" data-artist-name="${escapeHtml(selectedArtist.name)}" title="Find tabs for missing tracks in this album">Bulk search</button></li>` : ''}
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
                        ${renderAlbumSongsList(alb.songs, { albumTabs: albTabs })}
                      </div>
                    </div>
                    `;
                }).join('');

                let looseSongsBlockHtml = '';
                if ((selectedAlbumFilter === 'all' || selectedAlbumFilter === 'other') && selectedArtist.songs && selectedArtist.songs.length > 0) {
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
                              <span>${selectedArtist.songs.length} ${selectedArtist.songs.length === 1 ? 'track' : 'tracks'}</span>
                            </div>
                          </div>
                        </div>
                      </div>
                      <div class="album-block-tracks library-songs-list">
                        ${renderAlbumSongsList(selectedArtist.songs, { showAlbum: true })}
                      </div>
                    </div>
                    `;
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
                  ${albumBlocksHtml}
                  ${looseSongsBlockHtml}
                  ${emptyHtml}
                </div>
                `;
            } else {
                // Subfolders Grid and/or Songs List (Supports Infinite Layers and Layer 1 Songs)
                let subfoldersHtml = '';
                if (currentSubfolders.length > 0) {
                    subfoldersHtml = `
                    <div class="library-albums-grid mb-3" id="libAlbumsGrid">
                      ${currentSubfolders.map(sub => renderAlbumCard(sub)).join('')}
                    </div>
                    `;
                }

                // Custom folders can hold a whole book PDF that gets split into songs by page range
                let bookPdfHtml = '';
                let folderAlbumTabs = [];
                if (isCustomArtist) {
                    folderAlbumTabs = await getAlbumTabOptions(selectedArtist.name, matchingAlbum ? matchingAlbum.title : 'Custom Music');
                    const bookPdfs = folderAlbumTabs.filter(t => (t.name || '').toLowerCase().endsWith('.pdf') || t.fileType === 'pdf');
                    bookPdfHtml = `
                    <div class="library-book-pdf-bar d-flex flex-wrap align-items-center gap-2 mb-3">
                      <span class="book-row-label">Books</span>
                      ${bookPdfs.map(t => `
                         <span class="book-item d-inline-flex align-items-center">
                           <button type="button" class="play-album-tab-chip-btn album-book-link text-truncate" data-tab-id="${t.id}" title="Open book: ${escapeHtml(t.name)}">${escapeHtml(String(t.name).replace(/\.pdf$/i, ''))}</button>
                           <button class="btn btn-link p-0 text-muted remove-album-tab-chip-btn ms-1" data-tab-id="${t.id}" aria-label="Remove ${escapeHtml(t.name)}" title="Remove book"><i class="bi-x"></i></button>
                         </span>
                       `).join('')}
                      <div class="dropdown flex-shrink-0">
                        <button class="btn btn-sm btn-theme-outline dropdown-toggle" type="button" data-dropdown-toggle aria-expanded="false" title="Attach a whole-book PDF to this folder">Add book</button>
                        <ul class="dropdown-menu dropdown-menu-end theme-dropdown-menu">
                          ${addTabProviderItemsHtml('import-album-tab-btn')}
                        </ul>
                      </div>
                      ${bookPdfs.length > 0 ? `<button class="btn btn-sm btn-theme-outline flex-shrink-0" id="addSongsFromBookPdfBtn" title="Create songs from page ranges of a book PDF">Set book pages</button>` : ''}
                    </div>
                    `;
                }

                let songsHtml = '';
                if (currentSongs.length > 0) {
                    songsHtml = `
                    <div class="library-songs-list d-flex flex-column gap-2" id="libSongsList">
                      ${currentSubfolders.length > 0 ? `<div class="small text-white-50 fw-semibold mb-1"><i class="bi-music-note me-1 text-info"></i>Songs:</div>` : ''}
                      ${renderAlbumSongsList(currentSongs, { albumTabs: folderAlbumTabs, showAlbum: !isCustomArtist, showTrackNumber: Boolean(isCustomArtist) })}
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
                }

                detailBodyHtml = `
                <div class="artist-detail-view">
                  ${bookPdfHtml}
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
            try { recentsList = await getRecents(15); } catch (_) { recentsList = []; }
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
            const artistCardHtml = (artist) => ((pinnedActive || recentsActive) ? renderArtistCard(artist).replace(' aria-current="true"', '') : renderArtistCard(artist));
            const listPaneHtml = `
            <section class="pane list" aria-label="Artists">
              ${groupByRowHtml()}
              ${pinnedGroupHtml}
              ${recentsGroupHtml}
              ${customGroup.map(artistCardHtml).join('')}
              <h3 class="pane-head"><span>Artists <span class="tnum">(${regularArtists.length})</span></span></h3>
              <div class="pane-scroll">
                <div class="library-artists-grid" id="libArtistsGrid">
                  ${regularArtists.map(artistCardHtml).join('')}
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
            const songsPaneHtml = recentsActive ? recentsPaneHtml : pinnedActive ? pinnedPaneHtml : `
            <section class="pane songs" aria-label="Songs">
              ${libraryPaneHeadHtml({
                  backLabel: 'Library',
                  backId: 'paneBackBtn',
                  backAct: 'paneback',
                  countText: `${totalSongsForPane} ${totalSongsForPane === 1 ? 'song' : 'songs'}${!isCustomArtist && selectedArtist.albums.length > 0 ? ` · ${selectedArtist.albums.length} ${selectedArtist.albums.length === 1 ? 'album' : 'albums'}` : ''}`,
                  actionsHtml: `${isCustomArtist ? `<button class="btn btn-sm btn-theme-icon me-1" id="addCustomSongBtn" title="Add custom song" aria-label="Add custom song"><i class="bi-plus-lg" aria-hidden="true"></i></button>` : ''}${!isCustomArtist && selectedArtist ? `<button class="btn btn-sm btn-theme-icon pin-artist-btn me-1 ${isArtistPinnedState ? 'text-warning' : 'text-muted'}" data-artist-name="${escapeHtml(selectedArtist.name)}" title="${isArtistPinnedState ? 'Unpin artist' : 'Pin artist'}"><i class="bi-pin-angle${isArtistPinnedState ? '-fill' : ''}"></i></button>` : ''}`,
                  title: selectedArtist.name,
                  titleActionsHtml: isCustomArtist ? '' : artistMenuHtml(await getLibraryHierarchy(), selectedArtist.name)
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
    container.innerHTML = headerHtml + toolbarHtml + `
      <div id="libBrowseContent">${bodyHtml}</div>
      <div id="libFilteredSearchResults" style="display: none;"></div>
    </div>
    `;

    bindLibraryToolbarEvents(container);

    // Resume opens the newest recent directly
    container.querySelector('#libResumeBtn')?.addEventListener('click', async () => {
        const [latest] = await getRecents(1);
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
        if (getFolderLibrary()?.enabled && isMpakFile(file)) {   // a pack is a song of its own, named by what it carries, not a score file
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
        if (getFolderLibrary()?.enabled) {   // folder library: a song folder under Custom Music with the file in it
            try {
                const meta = await detectFileMetadata(file, file.name).catch(() => null);
                const songTitle = file.name.replace(/\.[^/.]+$/, '').trim();
                const out = await getFolderLibrary().addMusic({ song: { title: songTitle, isCustom: true, folderPath: target.folderPath || null }, scores: [{ name: file.name, data: new Uint8Array(await file.arrayBuffer()), tuning: meta?.tuning || meta?.primaryTuning || null, stringCount: meta?.stringCount || null }] });
                if (!out?.ok) throw new Error(out?.reason || 'not added');
                showToast(`Added "${songTitle}" to Custom Music${target.folderPath ? ' / ' + target.folderPath : ''}`, 'success');
                window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                renderLibraryBrowseView(container);
            } catch (err) {
                console.warn('Could not attach dropped file:', err);
                showToast('Error attaching dropped file', 'error');
            }
            return;
        }
        try {
            const meta = await detectFileMetadata(file, file.name);
            const stored = await saveStoredFile(file, 'local');
            const songTitle = file.name.replace(/\.[^/.]+$/, '').trim();
            const tabOption = {
                id: `tab_local_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
                name: file.name,
                source: 'local',
                providerId: 'local',
                fileStoreId: stored.id,
                fileSize: file.size,
                tunings: meta.tuning ? [meta.tuning] : [],
                stringCount: meta.stringCount || null,
                addedAt: Date.now()
            };
            const song = {
                id: `song_custom_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
                title: songTitle,
                artist: 'Custom Music',
                album: target.folderPath,
                folderPath: target.folderPath,
                isCustom: true,
                tunings: meta.tuning ? [meta.tuning] : [],
                stringCount: meta.stringCount || null,
                tabOptions: [tabOption],
                defaultTabId: tabOption.id,
                addedAt: Date.now()
            };
            await saveSongToLibrary(song);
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
        renderLibraryBrowseView(container);
    });
    container.querySelectorAll('.bc-folder-segment').forEach(btn => {
        btn.addEventListener('click', () => {
            const idx = parseInt(btn.dataset.segmentIndex, 10);
            if (!isNaN(idx)) {
                pushLibraryNavigationState();
                selectedFolderPath = selectedFolderPath.slice(0, idx + 1);
                selectedAlbum = selectedArtist?.albums?.find(a => (a.folderPath || a.title) === selectedFolderPath.join('/')) || null;
                selectedAlbumFilter = selectedAlbum ? selectedAlbum.title : 'all';
                renderLibraryBrowseView(container);
            }
        });
    });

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
    container.querySelectorAll('.album-card').forEach(card => {
        const folderName = card.dataset.folderName || card.dataset.albumTitle;

        card.addEventListener('click', () => {
            clearCardInteractionState(card);
            pushLibraryNavigationState();
            if (selectedArtist?.isCustom) {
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
export function libraryHeaderHtml({ activeTab, searchId, clearId, placeholder, searchLabel, searchDisabled = false }) {
    if (!placeholder || placeholder === 'Search your library') {
        placeholder = 'Search any artist, song, or album';
    }
    return `<div class="lib-view-switch-row">${libraryViewSwitchHtml(activeTab)}</div>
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
            ${songs.some((s) => !songHasTabs(s)) ? item('artist-bulk-search-btn', 'Bulk search') + '<li><hr class="dropdown-divider"></li>' : ''}
            ${hasTabs ? item('text-danger delete-artist-tabs-btn', 'Delete all tabs') : ''}
            ${item('text-danger delete-artist-btn', 'Delete artist')}
          </ul>
        </div>`;
}

// Two-pane songs detail pane header (Artists, Tunings, Setlists, Pinned, Recents)
export function libraryPaneHeadHtml({ backLabel = 'Library', backId = 'paneBackBtn', backAct = '', countText = '', actionsHtml = '', title = '', titleActionsHtml = '' }) {
    const head = `
      <h3 class="pane-head">
        <button class="btn btn-sm btn-ghost in-view-back-btn p-1 px-2" id="${escapeHtml(backId)}" ${backAct ? `data-act="${escapeHtml(backAct)}"` : ''} type="button"><i class="bi-chevron-left"></i> ${escapeHtml(backLabel)}</button>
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
    if (typeof window !== 'undefined' && window.__TAURI__) return '';
    const collapsed = isWebCtaCollapsed();
    return `
    <section class="web-cta-banner${collapsed ? ' is-collapsed' : ''}" id="webCtaBanner" aria-label="Install MajesticTab">
      <div class="web-cta-content">
        ${libraryHere() ? `<div class="web-cta-title">Browser storage is temporary</div>
        <div class="web-cta-desc">Tabs and mappings saved in the browser can be cleared by your system when storage is low or browsing data is cleared. Install MajesticTab for permanent offline storage, local Jam hosting, a secure credential store, and iCloud sync for Apple devices.</div>` : `<div class="web-cta-title">Keep a library in the app</div>
        <div class="web-cta-desc">The web version opens tab files without saving them. Install MajesticTab to keep a library with recordings and mappings, sync it across devices, and host Jam.</div>`}
      </div>
      <div class="web-cta-actions">
        <a href="https://majestictab.zathu.net/#download" target="_blank" rel="noopener noreferrer" class="btn btn-sm btn-theme-primary web-cta-btn">Get the app</a>
        <button type="button" class="web-cta-toggle-btn" id="webCtaToggleBtn" aria-label="${collapsed ? 'Expand banner' : 'Collapse banner'}" aria-expanded="${collapsed ? 'false' : 'true'}">${collapsed ? 'Expand' : 'Collapse'}</button>
      </div>
    </section>`;
}

export function syncWebCtaBanner(page = document.getElementById('libraryPage')) {
    if (!page) return;
    if (typeof window !== 'undefined' && window.__TAURI__) {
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

// Welcomes and handholds new users when the library is empty
export function libraryEmptyWelcomeHtml({ title, subtitle }) {
    const names = syncProviderNames();
    const syncDesc = `Bring in a library you already keep in ${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
    return `
    <div class="empty-welcome-container" role="region" aria-label="Welcome and getting started">
      ${librarySyncButtonHtml()}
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

          <div class="empty-action-row" id="emptyStateBulkImportBtn" role="button" tabindex="0" aria-label="Bulk import a folder of tabs: Scan and auto-match an entire directory of .gp*, PDF, text, or .mpak files">
            <div class="empty-action-icon flex-shrink-0" aria-hidden="true">
              <i class="bi-folder-symlink"></i>
            </div>
            <div class="empty-action-content">
              <div class="empty-action-title">Bulk import a folder of tabs</div>
              <div class="empty-action-desc">Scan and auto-match an entire directory of .gp*, PDF, text, or .mpak files</div>
            </div>
            <i class="bi-chevron-right empty-action-chevron flex-shrink-0" aria-hidden="true"></i>
          </div>

          <div class="empty-action-row" id="emptyStateSyncBtn" role="button" tabindex="0" aria-label="Sync with cloud storage: ${syncDesc}">
            <div class="empty-action-icon flex-shrink-0" aria-hidden="true">
              <i class="bi-arrow-repeat"></i>
            </div>
            <div class="empty-action-content">
              <div class="empty-action-title">Sync with cloud storage</div>
              <div class="empty-action-desc">${syncDesc}</div>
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

    container.querySelectorAll('[data-lib-sync]').forEach(b => b.addEventListener('click', () => import('./syncUi.js').then(m => m.openSyncModal())));
}

// "5 songs", "1 album": count plus its unit, lowercase, plural unless exactly 1
function formatCount(n, unit) {
    return `${n} ${n === 1 ? unit : `${unit}s`}`;
}

// "2 books · 5 songs" for custom music spaces
function formatBooksSongsLabel(books, songs) {
    return `${formatCount(books, 'book')} · ${formatCount(songs, 'song')}`;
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
    const cover = getSynchronousCachedArtUrl(album.coverUrl) || album.coverUrl || (isCustom ? null : getPlaceholderCoverSvg(title));
    const hideNoTabs = isHideNoTabSongsEnabled();
    const songCount = Array.isArray(album.songs)
        ? (hideNoTabs ? album.songs.filter(songHasTabs).length : album.songs.length)
        : (album.songsCount || 0);
    const year = album.year;
    return `
    <div class="library-card album-card p-3" data-artist-name="${escapeHtml(artistName)}" data-album-title="${escapeHtml(title)}" data-folder-name="${escapeHtml(title)}" role="button" tabindex="0">
      <div class="album-card-body d-flex min-w-0">
        <div class="album-cover-container">
          ${cover
              ? `<img loading="lazy" decoding="async" src="${cover}" class="album-cover-img" alt="${escapeHtml(title)}" draggable="false" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(title)}'">`
              : `<i class="bi-folder2 fs-1 text-info opacity-75"></i>`
          }
          ${year ? `<span class="badge badge-theme-year position-absolute bottom-0 end-0 m-2 album-year-badge">${year}</span>` : ''}
        </div>
        <div class="album-card-content min-w-0 flex-grow-1">
          <h6 class="mb-1 fw-bold text-white text-truncate" title="${escapeHtml(title)}">${escapeHtml(title)}</h6>
          <div class="small text-muted text-truncate">${artistName ? `<span class="fw-semibold text-white-50">${escapeHtml(artistName)}</span> · ` : ''}${year ? `${year} · ` : ''}${album.isCustom ? formatBooksSongsLabel(album.booksCount ?? (album.tabOptions ? album.tabOptions.length : 0), songCount) : formatCount(songCount, 'song')}</div>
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

    // 1. Song List View (Album Detail - specifically #libSongsList)
    if (context.selectedAlbum) {
        const applyAlbumFilter = () => {
            const rawQuery = (filterInput.value || '').trim();
            const query = rawQuery.toLowerCase();
            if (clearBtn) clearBtn.style.display = query.length > 0 ? 'inline-flex' : 'none';
            container.querySelectorAll('.library-filter-empty-msg').forEach(el => el.remove());
            const songsList = container.querySelector('#libSongsList');
            if (songsList) {
                const songRows = songsList.querySelectorAll('.library-song-row');
                let visibleCount = 0;
                songRows.forEach(row => {
                    const title = (row.dataset.songTitle || '').toLowerCase();
                    const artist = (row.dataset.songArtist || '').toLowerCase();
                    const matches = !query || title.includes(query) || artist.includes(query);
                    row.style.display = matches ? '' : 'none';
                    if (matches) visibleCount++;
                });
                if (visibleCount === 0 && query) {
                    const emptyMsg = document.createElement('div');
                    emptyMsg.className = 'library-filter-empty-msg text-center py-4 text-muted';
                    emptyMsg.innerHTML = `<i class="bi-search fs-3 mb-2 d-block text-white-50"></i>No songs match "${escapeHtml(query)}"`;
                    songsList.appendChild(emptyMsg);
                }
            }
        };
        filterInput.addEventListener('input', applyAlbumFilter);
        clearBtn?.addEventListener('click', () => {
            filterInput.value = '';
            applyAlbumFilter();
            filterInput.focus();
        });
        return;
    }

    const viewArtistCatalogAlbums = async (artistMbid, artistName, targetContainer, originalQuery) => {
        searchSubView = { type: 'artist-albums', artistMbid, artistName, originalQuery, fromView: 'library' };
        const thisFetchToken = ++currentExploreArtistToken;

        const spinnerTimer = setTimeout(() => {
            if (thisFetchToken !== currentExploreArtistToken) return;
            targetContainer.innerHTML = `
            <div class="search-artist-albums-view">
              <div class="search-subview-head d-flex align-items-center justify-content-between mb-3">
                <button type="button" class="search-back-btn" id="backToSearchCatalogBtn">
                  <i class="bi-chevron-left" aria-hidden="true"></i> <span>Search</span>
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

            targetContainer.querySelector('#backToSearchCatalogBtn')?.addEventListener('click', () => {
                searchSubView = null;
                runLocalFilter();
            });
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
                      <i class="bi-chevron-left" aria-hidden="true"></i> <span>Search</span>
                    </button>
                  </div>
                  <div class="text-center py-4 text-muted">No studio albums found for ${escapeHtml(artistName)}.</div>
                </div>`;
                targetContainer.querySelector('#backToSearchCatalogBtn')?.addEventListener('click', () => {
                    searchSubView = null;
                    runLocalFilter();
                });
                return;
            }

            const songs = await getAllSongs();
            const existingAlbumKeys = new Set(songs.map(s => {
                if (s.albumMbid) return `mbid:${s.albumMbid}`;
                return `${(s.artist || '').toLowerCase().trim()}:::${(s.album || '').toLowerCase().trim()}`;
            }));
            const artistLower = artistName.toLowerCase().trim();

            let html = `
            <div class="search-artist-albums-view">
              <div class="search-subview-head d-flex align-items-center justify-content-between mb-3">
                <button type="button" class="search-back-btn" id="backToSearchCatalogBtn">
                  <i class="bi-chevron-left" aria-hidden="true"></i> <span>Search</span>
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
                    <div class="search-row-sub text-truncate">${alb.year ? `${alb.year} · ` : ''}${escapeHtml(alb.primaryType || 'Album')}${isInLib ? ' · <span class="text-info">In Library</span>' : ''}</div>
                  </div>
                  <div class="search-album-actions d-flex align-items-center gap-2 flex-shrink-0 ms-2">
                    <button type="button" class="btn btn-sm lib-ghost-action view-album-tracks-btn" data-album-id="${alb.id}" data-album-title="${escapeHtml(alb.title)}" title="View tracks">
                      Tracks
                    </button>
                    <button type="button" class="btn btn-sm lib-ghost-action catalog-album-batch-btn" data-album-id="${alb.id}" data-album-title="${escapeHtml(alb.title)}" data-artist-name="${escapeHtml(artistName)}" data-year="${alb.year || ''}" aria-label="Add album">
                      Add album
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

            targetContainer.querySelector('#backToSearchCatalogBtn')?.addEventListener('click', () => {
                searchSubView = null;
                runLocalFilter();
            });

            targetContainer.querySelectorAll('.catalog-album-batch-btn').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    handleAddAlbumBatch({
                        id: btn.dataset.albumId,
                        title: btn.dataset.albumTitle,
                        artist: btn.dataset.artistName,
                        year: btn.dataset.year
                    }, btn, { addOnly: true, navigate: true });
                });
            });

            targetContainer.querySelectorAll('.view-album-tracks-btn').forEach(btn => {
                btn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const albId = btn.dataset.albumId;
                    const alb = albums.find(a => a.id === albId);
                    await exploreAlbumTracklist(albId, targetContainer, { mbid: artistMbid, name: artistName }, alb ? {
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
                    if (albId) exploreAlbumTracklist(albId, targetContainer, { mbid: artistMbid, name: artistName }, alb ? {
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
                  <i class="bi-chevron-left" aria-hidden="true"></i> <span>Search</span>
                </button>
              </div>
              <div class="text-danger py-4 text-center">Failed to load studio albums: ${escapeHtml(err.message)}</div>
            </div>`;
            targetContainer.querySelector('#backToSearchCatalogBtn')?.addEventListener('click', () => {
                searchSubView = null;
                runLocalFilter();
            });
        }
    };
    currentArtistAlbumsViewHandler = viewArtistCatalogAlbums;

    const renderCatalogTier = (catalogSongs, catalogAlbums, catalogArtists, rawQuery) => {
        const catalogContainer = filterResults.querySelector('#libSearchCatalogResults');
        const statusSlot = filterResults.querySelector('#libSearchCatalogStatus');
        if (!catalogContainer) return;

        if (catalogArtists.length === 0 && catalogSongs.length === 0 && catalogAlbums.length === 0) {
            if (statusSlot) {
                statusSlot.innerHTML = `<span class="text-muted">No music catalog matches found for "${escapeHtml(rawQuery)}"</span>`;
                statusSlot.style.display = 'flex';
            }
            catalogContainer.innerHTML = '';
            return;
        }

        if (statusSlot) {
            statusSlot.innerHTML = '';
            statusSlot.style.display = 'none';
        }

        const sectionTitle = isNative() ? 'From the music catalog and web' : 'From the music catalog';
        let html = `
        <div class="search-stream-section">
          <div class="search-stream-section-title">${sectionTitle}</div>
          <div class="search-stream-list">
        `;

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

        // Render catalog artists (Bands)
        for (const art of leadArtists.slice(0, 3)) html += artistRow(art);

        // Render catalog albums
        for (const alb of catalogAlbums.slice(0, 5)) {
            html += `
            <div class="search-stream-row is-navigable" data-type="catalog-album" tabindex="0">
              <div class="search-row-meta min-w-0 flex-grow-1">
                <div class="search-row-title text-truncate">${escapeHtml(alb.title)} (Album)</div>
                <div class="search-row-sub text-truncate">${escapeHtml(alb.artist)}${alb.year ? ` · ${alb.year}` : ''}${alb.trackCount ? ` · ${alb.trackCount} tracks` : ''}</div>
              </div>
              <button type="button" class="btn btn-sm lib-ghost-action view-album-tracks-btn flex-shrink-0 ms-2" data-album-id="${alb.id}" data-album-title="${escapeHtml(alb.title)}" data-artist-name="${escapeHtml(alb.artist)}" data-year="${alb.year || ''}" title="View tracks">Tracks</button>
              <button type="button" class="btn btn-sm lib-ghost-action catalog-album-batch-btn flex-shrink-0 ms-2" data-album-id="${alb.id}" data-album-title="${escapeHtml(alb.title)}" data-artist-name="${escapeHtml(alb.artist)}" data-year="${alb.year || ''}" aria-label="Add album">Add album</button>
            </div>
            `;
        }

        // Render catalog songs
        for (const song of catalogSongs.slice(0, 10)) {
            html += `
            <div class="search-stream-row is-navigable" data-type="catalog-song" tabindex="0">
              <div class="search-row-meta min-w-0 flex-grow-1">
                <div class="search-row-title text-truncate">${escapeHtml(song.title)}</div>
                <div class="search-row-sub text-truncate">${escapeHtml(song.artist)}${song.album ? ` · ${escapeHtml(song.album)}` : ''}${song.year ? ` · ${song.year}` : ''}</div>
              </div>
              <button type="button" class="btn btn-sm lib-ghost-action catalog-song-get-tab-btn flex-shrink-0 ms-2" data-song-id="${song.id}" data-title="${escapeHtml(song.title)}" data-artist="${escapeHtml(song.artist)}" data-album="${escapeHtml(song.album || '')}" data-year="${song.year || ''}" data-recording-mbid="${song.recordingMbid || song.id || ''}" aria-label="Add song">Add song</button>
            </div>
            `;
        }

        for (const art of weakArtists.slice(0, 2)) html += artistRow(art);

        html += `
          </div>
        </div>
        `;

        catalogContainer.innerHTML = html;
        hydrateCachedImages(catalogContainer);
        catalogContainer.style.opacity = '0';
        catalogContainer.style.transition = 'opacity var(--dur-fast, 150ms) ease';
        requestAnimationFrame(() => {
            catalogContainer.style.opacity = '1';
        });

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
                handleAddAlbumBatch({
                    id: btn.dataset.albumId,
                    title: btn.dataset.albumTitle,
                    artist: btn.dataset.artistName,
                    year: btn.dataset.year
                }, btn, { addOnly: true, navigate: true });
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

        catalogContainer.querySelectorAll('.catalog-song-get-tab-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                handleGetTabSingleSong({
                    id: btn.dataset.songId,
                    title: btn.dataset.title,
                    artist: btn.dataset.artist,
                    album: btn.dataset.album,
                    year: btn.dataset.year,
                    recordingMbid: btn.dataset.recordingMbid
                }, { addOnly: true, navigate: true });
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

        statusSlot.innerHTML = `<span class="search-catalog-pulse-dot"></span><span>Searching music catalog…</span>`;
        statusSlot.style.display = 'flex';

        if (searchAbortController) searchAbortController.abort();
        searchAbortController = new AbortController();
        const signal = searchAbortController.signal;

        try {
            const [songsRes, albumsRes, artistsRes] = await Promise.allSettled([
                searchMusicBrainz(rawQuery, 'song', { signal }),
                searchMusicBrainz(rawQuery, 'album', { signal }),
                searchMusicBrainz(rawQuery, 'artist', { signal })
            ]);

            if (signal.aborted) return;

            const remoteSongs = songsRes.status === 'fulfilled' && Array.isArray(songsRes.value) ? songsRes.value : [];
            const remoteAlbums = albumsRes.status === 'fulfilled' && Array.isArray(albumsRes.value) ? albumsRes.value : [];
            const remoteArtists = artistsRes.status === 'fulfilled' && Array.isArray(artistsRes.value) ? artistsRes.value : [];

            // Real artist first (exact name, then popularity); tribute/same-name acts are demoted
            const catalogArtists = rankCatalogArtists(remoteArtists, rawQuery);
            const topArtist = catalogArtists[0] || null;

            // Deduplicate against user's owned songs
            const cleanOwnedKeys = new Set(allOwnedSongs.map(s => `${cleanTrackTitleForMatching(s.artist)}___${cleanTrackTitleForMatching(s.title)}`));
            const catalogSongs = rankCatalogSongs(remoteSongs, rawQuery, topArtist).filter(s => !cleanOwnedKeys.has(`${cleanTrackTitleForMatching(s.artist)}___${cleanTrackTitleForMatching(s.title)}`));
            const catalogAlbums = rankCatalogAlbums(remoteAlbums, rawQuery, topArtist);

            renderCatalogTier(catalogSongs, catalogAlbums, catalogArtists, rawQuery);
        } catch (err) {
            if (err.name === 'AbortError') return;
            console.warn('[Master Search] Catalog query error:', err);
            statusSlot.innerHTML = `<span class="text-muted">Unable to reach music catalog</span>`;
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

        for (const art of artistsList) {
            if (Array.isArray(art.songs)) {
                for (const s of art.songs) {
                    const songObj = { ...s, artist: s.artist || art.name, album: s.album || '' };
                    allOwnedSongs.push(songObj);
                    if (isHideNoTabSongsEnabled() && !songHasTabs(s)) continue;
                    const titleMatch = (s.title || '').toLowerCase().includes(query);
                    const artistMatch = (art.name || '').toLowerCase().includes(query);
                    const tabMatch = (s.tabOptions && s.tabOptions.some(t => (t.name || '').toLowerCase().includes(query))) || songTuningSearchText(s).includes(query);
                    if (titleMatch || artistMatch || tabMatch) {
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
                            if (titleMatch || artistMatch || tabMatch) {
                                matchingSongs.push(songObj);
                            }
                        }
                    }
                }
            }
        }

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
                  ${hasTabs ? `
                  <button type="button" class="btn btn-sm btn-theme-outline play-default-tab-btn flex-shrink-0 ms-2" data-song-id="${s.id}">Play</button>
                  ` : `
                  <button type="button" class="btn btn-sm lib-ghost-action local-song-find-tab-btn flex-shrink-0 ms-2" data-song-id="${s.id}" data-title="${escapeHtml(s.title)}" data-artist="${escapeHtml(s.artist || '')}" data-album="${escapeHtml(s.album || '')}">Find tab</button>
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
          ${!navigator.onLine ? `Offline · Showing local library results only` : (rawQuery.length >= 3 ? `<span class="search-catalog-pulse-dot"></span><span>Searching music catalog…</span>` : '')}
        </div>

        <div class="search-catalog-results" id="libSearchCatalogResults"></div>

        <div class="search-stream-section" id="libCustomSongSection">
          <div class="search-stream-list">
            <div class="search-stream-row is-navigable" id="libCustomSongRow" role="button" tabindex="0">
              <div class="search-row-meta min-w-0 flex-grow-1">
                <div class="search-row-title text-truncate">Add "${escapeHtml(rawQuery)}" as a custom song</div>
                <div class="search-row-sub text-truncate">Not in the catalog? Add it yourself, then attach a tab</div>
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

        // Wire local song find tab buttons
        filterResults.querySelectorAll('.local-song-find-tab-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                handleGetTabSingleSong({
                    id: btn.dataset.songId,
                    title: btn.dataset.title,
                    artist: btn.dataset.artist,
                    album: btn.dataset.album
                });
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
                const primaryBtn = selectedRow.querySelector('.catalog-song-get-tab-btn, .catalog-album-batch-btn, .catalog-artist-albums-btn, .local-song-find-tab-btn, .play-default-tab-btn');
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
          <button type="button" class="btn btn-sm btn-theme-outline flex-shrink-0 ms-2" data-ct-open="${i}">Open</button></div>`).join('')}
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
            return `<div class="artist-thumbnail artist-thumbnail-empty flex-shrink-0 d-flex align-items-center justify-content-center" style="background: rgba(255, 255, 255, 0.05); border-radius: 50%;"><i class="bi-music-note-list text-info fs-4"></i></div>`;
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
            <i class="bi-folder2-open text-info"></i>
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
    // @googleDrive:begin
    if (providerId === 'google-drive') {
        getSongById(songId).then(song => {
            openFromProvider('google-drive', {
                songId,
                targetSong: song,
                songName: song?.title,
                artist: song?.artist,
                query: song ? `${song.artist} ${song.title}` : ''
            });
        }).catch(() => {
            openFromProvider('google-drive', { songId });
        });
        return;
    }
    // @googleDrive:end
    getSongById(songId).then(song => {
        if (!song) return;
        openFromProvider(providerId, {
            songId: song.id,
            targetSong: song,
            songName: song.title,
            artist: song.artist,
            query: `${song.artist} ${song.title}`
        });
    });
}

// Pick the whole-album PDF and the page range for a song's tab (new range, or edit the one on `tabId`)
async function openAlbumPdfPagesFor(songId, tabId) {
    if (pathLibrary(songId)) {   // folder library: the page range of the album's book goes into the song's own song.json
        const song = folderLibrarySong(songId);
        if (!song) return;
        const { folderAlbumBookTabs } = await import('./folderLibrarySongs.js');
        const books = (selectedArtist && selectedAlbum) ? folderAlbumBookTabs(selectedArtist.name, selectedAlbum.title) || [] : [];
        if (!books.length) { showToast('No whole-album PDF found for this album.', 'warning'); return; }
        const existingTab = tabId ? song.tabOptions?.find((t) => t.id === tabId) : (song.tabOptions?.find((t) => t.startPage) || null);
        openSetAlbumPdfPagesModal(song, books, existingTab, { isCustom: Boolean(selectedArtist?.isCustom) });
        return;
    }
    const song = await getSongById(songId);
    if (!song) return;
    const albumTabs = (selectedArtist && selectedAlbum)
        ? await getAlbumTabOptions(selectedArtist.name, selectedAlbum.title)
        : [];
    let albumPdfTabs = albumTabs.filter(t => (t.name || '').toLowerCase().endsWith('.pdf') || t.isPdf || t.fileType === 'pdf');
    const existingTab = tabId ? song.tabOptions?.find(t => t.id === tabId) : (song.tabOptions?.find(t => t.isAlbumRange || t.startPage) || null);
    if (albumPdfTabs.length === 0 && existingTab?.fileStoreId) {
        albumPdfTabs = [{
            id: existingTab.fileStoreId,
            name: existingTab.name?.replace(/\s*\(pp\.\s*\d+-\d+\)/, '') || 'Album PDF',
            fileStoreId: existingTab.fileStoreId,
            relativePath: existingTab.relativePath,
            fileType: 'pdf'
        }];
    }
    if (albumPdfTabs.length === 0) {
        showToast('No whole-album PDF found for this album.', 'warning');
        return;
    }
    openSetAlbumPdfPagesModal(song, albumPdfTabs, existingTab, { isCustom: Boolean(selectedArtist?.isCustom) });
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
            openTab: async (tab) => { if (!(await openLibraryPath(tab.folderBookPath, tab.id, {}, { beforeLoad: () => closeLibraryModal() }))) showToast(BOOK_NOT_OPENED, 'error'); },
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

// "Enter as text": an empty .txt tab the player types into. It opens at once, and the reader asks for the text until there is some.
async function addTextTabToSong(songId) {
    if (pathLibrary(songId)) {   // folder library: an empty .txt in the song's folder, known by its name (`file:<name>`) so edits keep its id; it opens at once
        try {
            const view = getFolderLibrary().getSong(songId);
            const title = songId.slice(songId.lastIndexOf('/') + 1).replace(/[\\/:*?"<>|]/g, ' ').trim() || 'Song';
            const out = await getFolderLibrary().addMusic({ path: songId, scores: [{ name: `${title} (text).txt`, data: new TextEncoder().encode('\n'), label: `${title} (text)` }], makeDefault: !(view?.scores || []).length });
            if (!out?.ok || !out.added[0]) throw new Error(out?.reason || 'not added');
            window.dispatchEvent(new CustomEvent('libraryDataChanged'));
            await openLibraryPath(songId, out.added[0].sha256, {}, { beforeLoad: () => closeLibraryModal() });
        } catch (err) {
            console.warn('Could not add a text tab:', err);
            showToast('Could not add a text tab', 'error');
        }
        return;
    }
    try {
        const song = await getSongById(songId);
        if (!song) return;
        const taken = new Set((song.tabOptions || []).map(t => t.name));
        const base = `${String(song.title || 'Song').replace(/[\\/:*?"<>|]/g, ' ').trim() || 'Song'} (text)`;
        let name = `${base}.txt`;
        for (let n = 2; taken.has(name); n++) name = `${base} ${n}.txt`;
        const file = new File(['\n'], name, { type: 'text/plain' });
        const stored = await saveStoredFile(file, 'local', { editableText: true });
        const option = await addTabOptionToSong(songId, {
            name, providerId: 'local', relativePath: name, fileStoreId: stored.id,
            fileType: 'txt', editableText: true, isDefault: !(song.tabOptions || []).length
        });
        window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        const fresh = await getSongById(songId);
        const tab = fresh?.tabOptions?.find(t => t.id === option?.id) || fresh?.tabOptions?.find(t => t.fileStoreId === stored.id);
        if (fresh && tab) await loadSongTab(fresh, tab);
    } catch (err) {
        console.warn('Could not add a text tab:', err);
        showToast('Could not add a text tab', 'error');
    }
}

// One panel for adding, choosing and managing a song's tabs, so the row stays one line however many there are
async function toggleSongTabsPicker(anchor, songId, mode, { forceOpen = false } = {}) {
    if (!forceOpen && anchor.getAttribute('aria-expanded') === 'true' && isSongTabPickerOpen()) {
        closeSongTabPicker();
        return;
    }
    const song = await getPlayableSong(songId);   // a folder library song is read from the folder library, not the old records
    if (!song) return;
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
                const lib = pathLibrary(songId);
                if (lib) {   // folder library: `defaultTab` in the song's song.json
                    const out = await lib.setDefaultTab(songId, tabId).catch(() => null);
                    if (!out?.ok) { showToast('The default tab was not saved', 'error'); return; }
                    markFolderLibraryStale();
                } else await setDefaultTabOption(songId, tabId);
                showToast('Set default tab', 'success');
                await renderView({ keepScroll: true });
            },
            editRange: (tab) => openAlbumPdfPagesFor(songId, tab.id),
            addFrom: (providerId) => importTabFromProvider(songId, providerId),
            addText: () => addTextTabToSong(songId)
        }
    });
}

/** Recents: the folder library's (merged across devices) else the old store, unchanged. */
const getRecents = async (limit) => (await folderRecents(limit)) ?? getLegacyRecents(limit);
/** A song to play or add to a setlist: a path id (folder library) is read from the folder library, any other id from the old records. */
const getPlayableSong = (id) => (pathLibrary(id) ? Promise.resolve(folderLibrarySong(id)) : getSongById(id));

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
        <div class="song-row library-song-row ${!hasTabs ? 'no-tab' : ''}" data-song-id="${song.id}" data-song-title="${escapeHtml(song.title)}" data-song-artist="${escapeHtml(song.artist || '')}" role="button" tabindex="0">
          ${trackNumStr === '\u2022' ? (showTrackNumber ? '<span class="num tnum" aria-hidden="true"></span>' : '') : `<span class="num tnum">${trackNumStr}</span>`}
          ${options.showCover ? `<img loading="lazy" decoding="async" class="song-cover" src="${getSynchronousCachedArtUrl(song.coverUrl) || song.coverUrl || getPlaceholderCoverSvg(song.album || song.title || 'Tab')}" alt="" draggable="false" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(song.title || 'Tab')}'">` : ''}
          <span class="t">
            <b>${escapeHtml(song.title)}</b>
            <span class="sub">
              ${song.fromFolderLibrary ? cloudStateHtml(song.filesState, cloudName()) : ''}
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

export function renderSongList(songs, options = {}) {
    return renderAlbumSongsList(songs, options);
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
          <div class="library-disc-header">${headerText}<span class="library-disc-count"> \u00b7 ${grp.songs.length} ${grp.songs.length === 1 ? 'track' : 'tracks'}</span></div>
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

            if (getFolderLibrary()?.enabled) {   // folder library: the album's song and book folders go, after a note that says what (bulkRemoveDialog.js)
                const { askDeleteAlbum } = await import('./bulkRemoveDialog.js');
                return askDeleteAlbum(selectedArtist.name, targetAlb.title, { onDone: async () => {
                    const leavingAlbum = selectedAlbum?.title === targetAlb.title;
                    if (leavingAlbum) selectedAlbum = null;
                    if (selectedAlbumFilter === targetAlb.title) selectedAlbumFilter = 'all';
                    await renderView({ keepScroll: !leavingAlbum });
                } });
            }

            if (deleteAlbumBtn.dataset.confirming === 'true') {
                const songIds = (targetAlb.songs || []).map(s => s.id);
                await deleteAlbumFromLibrary(selectedArtist.name, targetAlb.title, songIds);
                // Deleting a row from the artist's album list leaves the view as it is; leaving the deleted album's own page does not
                const leavingAlbum = selectedAlbum?.title === albumTitle;
                if (leavingAlbum) selectedAlbum = null;
                if (selectedAlbumFilter === albumTitle) selectedAlbumFilter = 'all';
                await renderView({ keepScroll: !leavingAlbum });
            } else {
                deleteAlbumBtn.dataset.confirming = 'true';
                const origHtml = deleteAlbumBtn.innerHTML;
                deleteAlbumBtn.textContent = 'Press again to delete';
                setTimeout(() => {
                    if (deleteAlbumBtn.dataset.confirming === 'true') {
                        deleteAlbumBtn.dataset.confirming = 'false';
                        deleteAlbumBtn.innerHTML = origHtml;
                    }
                }, 4000);
            }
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
    container.querySelectorAll('.artist-bulk-search-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const name = btn.dataset.artistName;
            if (!isNative() && !defaultSourceFetches()) { showToast(BULK_SEARCH_NEEDS_APP, 'warning'); return; }
            const artist = (await getLibraryHierarchy()).artists.find((a) => a.name === name);
            const songs = [...(artist?.songs || []), ...(artist?.albums || []).flatMap((a) => a.songs || [])];
            await openBulkSearch(name, songs.filter((s) => !songHasTabs(s)).map((s) => s.id));
        });
    });

    // Add song's default tab to a setlist
    container.querySelectorAll('.add-to-setlist-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const song = await getPlayableSong(btn.dataset.songId);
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
            const song = await getPlayableSong(songId);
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
            const song = await getPlayableSong(songId);
            if (song && song.tabOptions?.length > 0) {
                const targetTab = (song.defaultTabId && song.tabOptions.find(t => t.id === song.defaultTabId)) || song.tabOptions[0];
                await loadSongTab(song, targetTab);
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
            if (targetAlb) {
                handleAddAlbumBatch({ ...targetAlb, artist: artistName, title: albumTitle }, btn);
            }
        });
    });

    // Explore Tracklist from Library Album Detail View
    container.querySelectorAll('.explore-album-tracklist-btn, #exploreLibAlbumTracklistBtn').forEach(exploreLibBtn => {
        exploreLibBtn.addEventListener('click', async () => {
            const albumTitle = exploreLibBtn.dataset.albumTitle || selectedAlbum?.title;
            const targetAlb = selectedArtist?.albums?.find(a => a.title === albumTitle) || selectedAlbum;
            if (!selectedArtist || !targetAlb) return;
            const origHtml = exploreLibBtn.innerHTML;
            exploreLibBtn.disabled = true;
            exploreLibBtn.innerHTML = '<span class="mt-loader me-1" aria-hidden="true"><i></i><i></i><i></i></span> Looking up...';

            try {
                let releaseGroupMbid = targetAlb.albumMbid || targetAlb.songs?.find(s => s.albumMbid)?.albumMbid;
                if (!releaseGroupMbid) {
                    const q = `${selectedArtist.name} ${targetAlb.title}`;
                    const results = await searchMusicBrainz(q, 'album');
                    const match = results.find(r => (r.title || '').toLowerCase() === targetAlb.title.toLowerCase()) || results[0];
                    if (match) {
                        releaseGroupMbid = match.id;
                    }
                }

                if (!releaseGroupMbid) {
                    showToast(`Could not find "${targetAlb.title}" on MusicBrainz.`, 'warning');
                    exploreLibBtn.innerHTML = origHtml;
                    exploreLibBtn.disabled = false;
                    return;
                }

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

                searchSubView = { type: 'tracks', releaseGroupMbid, fromView: 'library' };
                const content = document.getElementById('libraryModalContent') || container;
                await exploreAlbumTracklist(releaseGroupMbid, content, false);
            } catch (err) {
                console.error('Failed to explore album tracklist:', err);
                showToast(`Failed to load tracklist: ${err.message}`, 'error');
                exploreLibBtn.innerHTML = origHtml;
                exploreLibBtn.disabled = false;
            }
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
            if (e.target.closest('.remove-album-tab-chip-btn') || e.target.closest('.set-default-album-tab-btn')) return;
            e.stopPropagation();
            const folderTitle = btn.dataset.albumTitle || getBookFolderTitle();
            if (!selectedArtist || !folderTitle) return;
            const tabId = btn.dataset.tabId;
            const albumTabs = await getAlbumTabOptions(selectedArtist.name, folderTitle);
            const tab = albumTabs.find(t => t.id === tabId);
            if (tab) {
                const albumSongId = getAlbumTabSongId(selectedArtist.name, folderTitle);
                await loadSongTab({
                    id: albumSongId,
                    title: selectedAlbum ? selectedAlbum.title : (btn.dataset.albumTitle || tab.name || folderTitle),
                    artist: selectedArtist.name,
                    album: folderTitle,
                    coverUrl: selectedAlbum?.coverUrl
                }, tab);
            }
        });
    });

    container.querySelectorAll('.set-default-album-tab-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (!selectedArtist || !selectedAlbum) return;
            const tabId = btn.dataset.tabId;
            await setDefaultAlbumTabOption(selectedArtist.name, selectedAlbum.title, tabId);
            showToast('Set default album tab', 'success');
            await renderView({ keepScroll: true });
        });
    });

    container.querySelectorAll('.remove-album-tab-chip-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const folderTitle = getBookFolderTitle();
            if (!selectedArtist || !folderTitle) return;
            const tabId = btn.dataset.tabId;
            if (getFolderLibrary()?.enabled) {   // folder library: removing a book removes its folder, with the songs made from its pages (the note names them)
                const { folderAlbumBookTabs } = await import('./folderLibrarySongs.js');
                const tab = (folderAlbumBookTabs(selectedArtist.name, folderTitle) || []).find((t) => t.id === tabId);
                if (!tab?.folderBookPath) { showToast(BOOKS_NOT_CHANGED, 'info'); return; }
                const { openPathDeleteBook } = await import('./pathMoveDialog.js');
                await openPathDeleteBook(tab.folderBookPath, { title: tab.name.replace(/\.pdf$/i, ''), onDeleted: () => { window.dispatchEvent(new CustomEvent('libraryDataChanged')); renderView({ keepScroll: true }); } });
                return;
            }
            await removeTabOptionFromAlbum(selectedArtist.name, folderTitle, tabId);
            showToast('Removed album tab', 'info');
            await renderView({ keepScroll: true });
        });
    });


    // Manage an album's books: open, make default, remove, or move to another album or a song
    container.querySelectorAll('.manage-album-tabs-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (!selectedArtist) return;
            const artistName = selectedArtist.name;
            const albumTitle = btn.dataset.albumTitle;
            if (getFolderLibrary()?.enabled) { await manageFolderBooks(btn, artistName, albumTitle); return; }   // folder library: open, move to another album, remove
            const containerId = getAlbumTabSongId(artistName, albumTitle);
            const record = await getSongById(containerId);
            if (!record) return;
            const anchor = btn.closest('.dropdown')?.querySelector('.dropdown-toggle') || btn;
            openSongTabPicker({
                anchor,
                song: { ...record, title: albumTitle },
                mode: 'list',
                providers: [],
                canEditRange: false,
                isSynced: () => false,
                tabMeta: (t) => (t.startPage && t.endPage) ? formatPageRange(t.startPage, t.endPage) : '',
                on: {
                    openTab: (tab) => loadSongTab({ id: containerId, title: albumTitle, artist: artistName, album: albumTitle, coverUrl: selectedAlbum?.coverUrl }, tab),
                    makeDefault: async (tabId) => { await setDefaultAlbumTabOption(artistName, albumTitle, tabId); showToast('Set default album tab', 'success'); await renderView({ keepScroll: true }); },
                    removeTab: async (tabId, opts) => { await removeTabOptionFromAlbum(artistName, albumTitle, tabId, opts); showToast('Removed album tab', 'info'); await renderView({ keepScroll: true }); },
                    listSongs: async () => (await getAllSongs())
                        .map(x => x.isAlbumTabContainer
                            ? { id: x.id, title: `${x.album || x.title} (album books)`, artist: x.artist, album: '' }
                            : { id: x.id, title: x.title, artist: x.artist, album: x.album })
                        .sort((x, y) => (x.artist || '').localeCompare(y.artist || '') || (x.album || '').localeCompare(y.album || '') || (x.title || '').localeCompare(y.title || '')),
                    moveTab: async (tabId, toSongId) => {
                        const target = await getSongById(toSongId);
                        const setIds = setOf(record, tabId).map(t => t.id);
                        const moved = await moveTabOptionToSong(containerId, tabId, toSongId, { withSet: true });
                        if (!moved) { showToast('Could not move the book.', 'danger'); return; }
                        for (const id of (setIds.length ? setIds : [tabId])) await retargetSetlistTab(id, containerId, toSongId);
                        const left = await getSongById(containerId);
                        if (left && left.isCustom && !(left.tabOptions || []).length) await deleteSongFromLibrary(containerId);
                        showToast(`Moved to ${target?.album || target?.title || 'the song'}`, 'success');
                        window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                        await renderView({ keepScroll: true });
                    },
                    editRange: () => {},
                    addFrom: () => {}
                }
            });
        });
    });

    // The song's files: every tab, audio file, video and set of sync points, to move or delete
    container.querySelectorAll('.manage-song-files-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const { openSongFilesDialog } = await import('./songFilesDialog.js');
            openSongFilesDialog(btn.dataset.songId, { onChanged: () => renderView({ keepScroll: true }) });
        });
    });

    // Edit a catalog song's title, artist, album and track number (in Edit Mode)
    container.querySelectorAll('.edit-song-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const { openEditSongModal } = await import('./libraryEditModal.js');
            openEditSongModal(btn.dataset.songId, { onSaved: () => window.dispatchEvent(new CustomEvent('libraryDataChanged')) });
        });
    });

    // Edit an album's title, artist and year for all its songs (in Edit Mode)
    container.querySelectorAll('.edit-album-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (!selectedArtist) return;
            const { openEditAlbumModal } = await import('./libraryEditModal.js');
            openEditAlbumModal(
                { artistName: selectedArtist.name, albumTitle: btn.dataset.albumTitle },
                { onSaved: () => {
                    if (selectedAlbum?.title === btn.dataset.albumTitle) selectedAlbum = null;
                    window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                } }
            );
        });
    });

    // Edit a custom song's title, folder, tuning and strings (in Edit Mode)
    container.querySelectorAll('.edit-custom-song-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (pathLibrary(btn.dataset.songId)) { const { openEditSongModal } = await import('./libraryEditModal.js'); return openEditSongModal(btn.dataset.songId, { onSaved: () => window.dispatchEvent(new CustomEvent('libraryDataChanged')) }); }   // folder library: the edit moves the song folder
            const song = await getSongById(btn.dataset.songId);
            if (!song) return;
            const { openCustomMusicModal } = await import('./customMusicModal.js');
            let folders = [];
            try {
                const hierarchy = await getLibraryHierarchy();
                const custom = (hierarchy.artists || []).find(a => a.isCustom);
                folders = [...new Set((custom?.albums || []).map(al => (al.folderPath || al.title || '').trim()).filter(Boolean))].sort();
            } catch (_) { /* suggestions only */ }
            openCustomMusicModal({
                song,
                folders,
                onSaved: () => window.dispatchEvent(new CustomEvent('libraryDataChanged'))
            });
        });
    });

    // Delete song from library (in Edit Mode)
    container.querySelectorAll('.delete-song-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const songId = btn.dataset.songId;
            if (pathLibrary(songId)) {   // folder library: deleting a song deletes its folder, after a note that says what goes (pathMoveDialog.js)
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
            }
            if (btn.dataset.confirming === 'true') {
                await deleteSongFromLibrary(songId);
                const hierarchy = await getLibraryHierarchy();
                const currentArtist = hierarchy.artists.find(a => a.name === selectedArtist?.name);
                const currentAlbum = currentArtist?.albums.find(a => a.title === selectedAlbum?.title);
                let selectionChanged = false;
                if (selectedAlbum && (!currentAlbum || currentAlbum.songs.length === 0)) {
                    selectedAlbum = null;
                    selectionChanged = true;
                }
                if (!currentArtist || (currentArtist.songs.length === 0 && currentArtist.albums.length === 0)) {
                    selectedArtist = null;
                    selectedAlbum = null;
                    selectedFolderPath = [];
                    selectionChanged = true;
                }
                await renderView({ keepScroll: !selectionChanged });
            } else {
                btn.dataset.confirming = 'true';
                btn.textContent = 'Press again to remove';
                setTimeout(() => {
                    if (btn.dataset.confirming === 'true') {
                        btn.dataset.confirming = 'false';
                        btn.textContent = 'Remove from library';
                    }
                }, 3000);
            }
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

        // Click row's empty space (outside actions) to play default tab
        const handleRowClick = async (e) => {
            if (e.target.closest('button, .tab-row, .dropdown, a, input')) return;
            const song = await getPlayableSong(songId);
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
                        if (getFolderLibrary()?.enabled) {   // folder library: onto its song's folder, or a song of its own in this album
                            if (matchedSong && await attachFileToSong(file, matchedSong.id)) { addedCount++; continue; }
                            if (matchedSong) continue;
                            const { addMpakFileAsSong } = await import('./folderLibraryAdd.js');
                            const out = await addMpakFileAsSong(file, selectedAlbum.isCustom ? { isCustom: true, folderPath: selectedAlbum.folderPath || null } : { artist: selectedArtist?.name, album: selectedAlbum.title || selectedAlbum.name });
                            if (!out?.ok) throw new Error('Could not add .mpak song file');
                            showToast(`Added "${file.name}" to library`, 'success');
                            addedCount++;
                            continue;
                        }
                        await saveMpakToLibrary(file, {
                            targetSongId: matchedSong?.id || null
                        });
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

/**
 * Helper to save a file to persistent store and attach it as a tab option on a song
 */
async function attachFileToSong(file, songId) {
    if (!file) return false;
    if (pathLibrary(songId)) return (await import('./fileProviders.js')).attachTabToSong(file, { id: songId });   // folder library: into the song's folder
    if (isMpakFile(file)) {
        try {
            await saveMpakToLibrary(file, {
                targetSongId: songId || null
            });
            showToast(`Added "${file.name}" to song`, 'success');
            return true;
        } catch (err) {
            console.error('Error attaching dropped .mpak to song:', err);
            showToast(`Error attaching tab: ${err.message}`, 'error');
            return false;
        }
    }
    if (!(await isSupportedTabFile(file))) {
        showToast(`"${file.name}" is not a supported tab file (.gp, .gp3, .gp4, .gp5, .gpx, .pdf, .txt, .mpak)`, 'warning');
        return false;
    }
    try {
        const meta = await detectFileMetadata(file, file.name);
        const stored = await saveStoredFile(file, 'local');
        await addTabOptionToSong(songId, {
            name: file.name,
            providerId: 'local',
            relativePath: file.name,
            fileStoreId: stored.id,
            tuning: meta.primaryTuning,
            tunings: meta.tunings,
            stringCount: meta.stringCount,
            fileType: file.name.split('.').pop().toLowerCase()
        });
        showToast(`Added "${file.name}" to song`, 'success');
        return true;
    } catch (err) {
        console.error('Error attaching dropped tab to song:', err);
        showToast(`Error attaching tab: ${err.message}`, 'error');
        return false;
    }
}

/**
 * Match a tab file name against songs in an album
 */
function matchSongInAlbum(songs, fileName) {
    if (!Array.isArray(songs) || songs.length === 0) return null;

    const base = fileName.replace(/\.[^/.]+$/, '').trim();
    const cleanBase = base
        .replace(/^(\d+[\s.-]+|track\s*\d+[\s.-]+|\d+-\d+[\s.-]+)/i, '')
        .replace(/[^\w\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim().toLowerCase();

    // 1. Direct match
    for (const song of songs) {
        const cleanTitle = (song.title || '')
            .replace(/[^\w\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim().toLowerCase();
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
            const cleanTitle = (song.title || '').toLowerCase();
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

/**
 * Load a song's tab into MajesticTab viewer
 */
/** Open a library song's tab by id (null tabId = default tab), optionally as part of a setlist. */
export async function openLibraryTab(songId, tabId = null, setlistContext = {}) {
    if (pathLibrary(songId)) return openLibraryPath(songId, tabId, setlistContext, { beforeLoad: () => closeLibraryModal() });   // folder library only
    const song = await getSongById(songId);
    if (!song?.tabOptions?.length) return false;
    const tab = (tabId && song.tabOptions.find(t => t.id === tabId))
        || (song.defaultTabId && song.tabOptions.find(t => t.id === song.defaultTabId))
        || song.tabOptions[0];
    return loadSongTab(song, tab, setlistContext);
}

async function loadSongTab(song, tabOption, setlistContext = {}) {
    if (pathLibrary(song?.id)) return openLibraryPath(song.id, tabOption?.id ?? null, setlistContext, { beforeLoad: () => closeLibraryModal() });   // folder library: a path song opens from the folder
    if (tabOption?.folderBookPath && pathLibrary(tabOption.folderBookPath)) {   // folder library: an album book opens as its PDF, whole
        const opened = await openLibraryPath(tabOption.folderBookPath, tabOption.id, setlistContext, { beforeLoad: () => closeLibraryModal() });
        if (!opened) showToast(BOOK_NOT_OPENED, 'error');
        return opened;
    }
    try {
        let file = null;
        if (tabOption.fileStoreId) {
            const stored = await getStoredFile(tabOption.fileStoreId);
            if (stored && stored.file) {
                file = stored.file;
            }
        }
        if (!file && tabOption.driveFileId) {
            const stored = await getStoredFile(`google-drive_${tabOption.driveFileId}`);
            if (stored && stored.file) {
                file = stored.file;
            }
        }
        // @googleDrive:begin
        if (!file && tabOption.providerId === 'google-drive' && tabOption.driveFileId) {
            try {
                showToast(`Downloading "${tabOption.name}" from Google Drive...`, 'info');
                const { downloadDriveFile, isTokenValid, ensureFreshToken } = await import('./googleDrive.js');
                await ensureFreshToken();
                if (isTokenValid()) {
                    file = await downloadDriveFile(tabOption.driveFileId, tabOption.name);
                    if (file) {
                        const { saveStoredFile } = await import('./fileStore.js');
                        await saveStoredFile(file, 'google-drive', { driveFileId: tabOption.driveFileId, id: tabOption.fileStoreId });
                    }
                }
            } catch (dlErr) {
                console.warn('Could not download tab from Google Drive:', dlErr);
            }
        }
        // @googleDrive:end
        let heldLoading = false;
        let loadingOutput = null;
        let endLoadingHoldFn = null;
        let downloadFailureReason = null;
        // A hybrid device keeps a song's audio in the store until the song is opened. A song whose score is already here may still
        // lack its audio; this is answered from this device alone, so a song that needs nothing opens without any request.
        const hadFile = Boolean(file);
        let wantsAudio = false;
        if (hadFile) {
            try {
                const { getTarget } = await import('./syncBackend.js');
                const { songMayNeedRemoteAudio } = await import('./packSyncLocal.js');
                wantsAudio = await songMayNeedRemoteAudio(song, getTarget());
            } catch { /* the song opens as it is */ }
        }
        try {
            if (!file || wantsAudio) {
                try {
                    const { isPackId } = await import('./mpak.js');
                    const packId = isPackId(song.id) ? song.id : (isPackId(song.packId) ? song.packId : null);
                    if (packId) {
                        const { getTarget, openSyncStore, locationOf } = await import('./syncBackend.js');
                        const target = getTarget();
                        if (target) {
                            const { beginLoadingHold, endLoadingHold, setCurrentLoadingProgress, setLoadingProgressRange } = await import('./utils/loadingCard.js');
                            loadingOutput = typeof document !== 'undefined' ? document.getElementById('output') : null;
                            endLoadingHoldFn = endLoadingHold;
                            closeLibraryModal(true);
                            beginLoadingHold(loadingOutput, {
                                title: song.title || tabOption.name,
                                subtitle: song.artist || '',
                                coverUrl: getSynchronousCachedArtUrl(song.coverUrl) || song.coverUrl || '',
                                stage: 'Connecting to sync…',
                            });
                            heldLoading = true;
                            setLoadingProgressRange(0, 35);
                            setCurrentLoadingProgress(15, 'Connecting to sync…');

                            const opened = await openSyncStore(target, { interactive: !hadFile });
                            const store = opened?.status === 'ready' ? opened.store : null;
                            if (!store) {
                                downloadFailureReason = `sync store not ready (${opened?.status || 'unavailable'})`;
                            } else {
                                setCurrentLoadingProgress(40, hadFile ? 'Checking for audio…' : 'Downloading score…');
                                const { fetchPackOnDemand, fetchSongAudioIfNeeded } = await import('./packSyncLocal.js');
                                const mb = (n) => (n / 1048576).toFixed(n >= 10485760 ? 0 : 1);
                                const options = {
                                    location: locationOf(target, store),
                                    // Each step names what it fetches: the score first (40 to 55), then the audio (55 to 90)
                                    onProgress: ({ loaded, total, phase }) => {
                                        const frac = total > 0 ? Math.min(1, loaded / total) : 0;
                                        const audio = phase === 'audio';
                                        const what = audio ? 'audio' : (hadFile ? 'song details' : 'score');
                                        setCurrentLoadingProgress(audio ? 55 + frac * 35 : 40 + frac * 15, total > 0 ? `Downloading ${what} · ${mb(loaded)} of ${mb(total)} MB` : `Downloading ${what}…`);
                                    },
                                };
                                if (hadFile) {
                                    // The score is here; only the audio is missing. The song keeps the tab it has.
                                    await fetchSongAudioIfNeeded(store, song, options);
                                    setCurrentLoadingProgress(90, 'Opening…');
                                    song = (await getSongById(song.id)) || song;
                                    tabOption = song.tabOptions?.find((t) => t.id === tabOption.id) || tabOption;
                                } else {
                                    // The audio comes with the song: opening it is asking for it
                                    await fetchPackOnDemand(store, packId, { ...options, includeAudio: true, targetSongId: song.id });
                                    setCurrentLoadingProgress(90, 'Opening…');
                                    const refreshed = await getSongById(song.id);
                                    const tabs = refreshed?.tabOptions || [];
                                    const isSameTab = (t) =>
                                        t.id === tabOption.id
                                        || (tabOption.sha256 && t.sha256 === tabOption.sha256)
                                        || (tabOption.relativePath && t.relativePath === tabOption.relativePath)
                                        || t.name === tabOption.name;
                                    const match = tabs.find((t) => t.fileStoreId && isSameTab(t))
                                        || tabs.find(isSameTab)
                                        || tabs.find((t) => t.fileStoreId)
                                        || tabs[0];
                                    if (match?.fileStoreId) {
                                        const stored = await getStoredFile(match.fileStoreId);
                                        if (stored?.file) {
                                            file = stored.file;
                                            tabOption = match;
                                            song = refreshed;
                                        }
                                    }
                                    if (!file) {
                                        downloadFailureReason = `score missing after pack download (tabs=${refreshed?.tabOptions?.length ?? 0}, fileStoreId=${match?.fileStoreId ?? 'none'})`;
                                    }
                                }
                            }
                            if (file) {
                                setLoadingProgressRange(35, 100);
                            }
                        }
                    }
                } catch (dlErr) {
                    console.warn('Could not download song from sync store:', dlErr);
                    downloadFailureReason = dlErr?.message || String(dlErr);
                }
            }

            if (file) {
                file.songTitle = song.title;
                file.librarySongTitle = song.title;
                file.artist = song.artist;
                file.album = song.album;
                file.coverUrl = getSynchronousCachedArtUrl(song.coverUrl) || song.coverUrl || null;
                file.tunings = song.tunings;
                file.hiddenTunings = song.hiddenTunings || [];
                file.startPage = (tabOption.startPage !== undefined && tabOption.startPage !== null) ? parseInt(tabOption.startPage, 10) : null;
                file.endPage = (tabOption.endPage !== undefined && tabOption.endPage !== null) ? parseInt(tabOption.endPage, 10) : null;
                file.tabId = tabOption.id;
                file.tabName = tabOption.name || file.name;
                file.fileStoreId = tabOption.fileStoreId;
                file.editableText = Boolean(tabOption.editableText);
                file.songStringCount = song.stringCount || null;
                file.preferredStringCount = tabOption.preferredStringCount || null;
                file.librarySongId = song.id;
                file.sourceUrl = tabOption.sourceUrl || null;
                file.sourceWebsite = tabOption.sourceWebsite || null;
                file.providerId = tabOption.providerId || 'local';
                file.addedAt = tabOption.addedAt || song.addedAt || null;
                file.setlistId = setlistContext.setlistId || null;
                file.setlistItemId = setlistContext.setlistItemId || null;
                closeLibraryModal();
                await loadFile(file);

                // Record recent with full library and specific tab metadata
                const recentId = (song.id && tabOption.id)
                    ? `${song.id}_tab_${tabOption.id}`
                    : (file.name + (tabOption.startPage ? `_p${tabOption.startPage}_${tabOption.endPage}` : ''));
                await addRecentOpened({
                    id: recentId,
                    name: tabOption.name || file.name,
                    fileName: file.name,
                    tabId: tabOption.id,
                    tabName: tabOption.name || file.name,
                    startPage: tabOption.startPage,
                    endPage: tabOption.endPage,
                    fileStoreId: tabOption.fileStoreId,
                    providerId: tabOption.providerId || 'local',
                    relativePath: tabOption.relativePath || file.name,
                    librarySongId: song.id,
                    songTitle: song.title,
                    artist: song.artist,
                    album: song.album,
                    coverUrl: song.coverUrl,
                    tunings: song.tunings,
                    hiddenTunings: song.hiddenTunings || [],
                    preferredStringCount: tabOption.preferredStringCount || null
                });
                return true;
            }
        } finally {
            if (heldLoading && endLoadingHoldFn) {
                endLoadingHoldFn(loadingOutput);
            }
        }
        if (heldLoading && !getCurrentFile()) {
            await openLibraryModal();
        }
        showToast(
            downloadFailureReason
                ? `Could not open "${song.title}": ${downloadFailureReason}`
                : `Tab file not found locally. Please re-import tab for ${song.title}.`,
            'warning'
        );
    } catch (err) {
        console.error('Failed to load song tab:', err);
        showToast(`Error opening tab: ${err.message}`, 'error');
    }
    return false;
}

async function exploreAlbumTracklist(releaseGroupMbid, container, parentArtist = null, albumPreload = null) {
    if (parentArtist) {
        searchSubView = {
            type: 'tracks',
            releaseGroupMbid,
            fromView: 'library',
            parentArtistMbid: parentArtist.mbid,
            parentArtistName: parentArtist.name,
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

        const existingSongs = await getAllSongs();
        const existingSongMap = new Map();
        for (const s of existingSongs) {
            if (s.recordingMbid) existingSongMap.set(`rec:${s.recordingMbid}`, s);
            existingSongMap.set(`${(s.artist || '').toLowerCase().trim()}:::${(s.title || '').toLowerCase().trim()}`, s);
        }

        const hasCd = (albumData.tracks || []).some(t => !isDvdOrBlurayMedium(t) && !isVinylOrTapeMedium(t));
        let cleanTracks = (albumData.tracks || []).filter(t => !isDvdOrBlurayMedium(t) && !(hasCd && isVinylOrTapeMedium(t)));
        cleanTracks = filterInstrumentalBonusDiscs(cleanTracks);

        const missingTracks = cleanTracks.filter(t => {
            const inLib = (t.recordingMbid && existingSongMap.has(`rec:${t.recordingMbid}`)) ||
                          (t.id && existingSongMap.has(`rec:${t.id}`)) ||
                          existingSongMap.has(`${(albumData.artist || '').toLowerCase().trim()}:::${(t.title || '').toLowerCase().trim()}`);
            return !inLib;
        });

        const allInLib = cleanTracks.length > 0 && missingTracks.length === 0;
        const partialInLib = missingTracks.length > 0 && missingTracks.length < cleanTracks.length;
        const hasAlbumInLibrary = (cleanTracks.length > missingTracks.length) || existingSongs.some(s =>
            (s.albumMbid && (s.albumMbid === albumData.releaseGroupId || s.albumMbid === albumData.releaseId)) ||
            (cleanTitle(s.artist) === cleanTitle(albumData.artist) && cleanTitle(s.album || (s.isAlbumTabContainer ? s.title : '')) === cleanTitle(albumData.title))
        );

        const cover = getSynchronousCachedArtUrl(albumData.coverUrl) || albumData.coverUrl || preloadCover || getPlaceholderCoverSvg(albumData.title);

        let addAllBtnHtml = '';
        if (allInLib) {
            addAllBtnHtml = `<span class="text-muted small flex-shrink-0">All tracks in library</span>`;
        } else if (partialInLib) {
            addAllBtnHtml = `
            <button type="button" class="btn btn-sm btn-theme-primary px-3 flex-shrink-0" id="addAllAlbumTracksBtn">
              Add missing tracks (${missingTracks.length})
            </button>
            `;
        } else {
            addAllBtnHtml = `
            <button type="button" class="btn btn-sm btn-theme-primary px-3 flex-shrink-0" id="addAllAlbumTracksBtn">
              Add album to library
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
            ${renderAddAlbumTracksList(albumData.tracks, existingSongMap, albumData.artist, albumData.excludedTracks)}
          </div>
        </div>
        `;

        hydrateCachedImages(targetContainer);
        targetContainer.querySelector('#backToAlbumsListBtn')?.addEventListener('click', goBackToAlbumsOrParent);

        // Add missing tracks or full album button
        if (!allInLib) {
            targetContainer.querySelector('#addAllAlbumTracksBtn')?.addEventListener('click', async () => {
                const tracksToAdd = partialInLib ? missingTracks : albumData.tracks;
                await addAlbumToLibrary(albumData, tracksToAdd);
                showToast(`Added ${tracksToAdd.length} ${tracksToAdd.length === 1 ? 'track' : 'tracks'} to library`, 'success');
                window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                await exploreAlbumTracklist(releaseGroupMbid, container, parentArtist, albumPreload);
            });
        }

        targetContainer.querySelector('#updateAlbumMetadataBtn')?.addEventListener('click', async () => {
            const btn = targetContainer.querySelector('#updateAlbumMetadataBtn');
            if (!btn || btn.disabled) return;
            const origHtml = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = '<span class="mt-loader me-1" aria-hidden="true"><i></i><i></i><i></i></span> Updating…';
            try {
                const stats = await updateAlbumMetadataInLibrary(albumData);
                // Also update any viewHistory references to this album
                for (const entry of viewHistory) {
                    if (entry.selectedAlbum && (
                        entry.selectedAlbum.title === albumData.title ||
                        entry.selectedAlbum.albumMbid === (albumData.releaseGroupId || albumData.releaseId) ||
                        (entry.selectedArtist?.name === albumData.artist && cleanTitle(entry.selectedAlbum.title) === cleanTitle(albumData.title))
                    )) {
                        entry.selectedAlbum.title = albumData.title;
                        entry.selectedAlbum.albumMbid = albumData.releaseGroupId || albumData.releaseId;
                        entry.selectedAlbum.year = albumData.year;
                    }
                }
                if (stats.updatedSongsCount > 0) {
                    showToast(`Updated metadata for "${albumData.title}" (${stats.updatedSongsCount} ${stats.updatedSongsCount === 1 ? 'song' : 'songs'})`, 'success');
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
            searchSubView = null;
            libraryBrowseMode = 'artists';
            selectedTuning = null;
            selectedFolderPath = [];
            selectedArtist = { name: albumData.artist, artistMbid: albumData.artistMbid };
            selectedAlbum = { title: albumData.title, albumMbid: albumData.releaseGroupId || albumData.releaseId || null };
            await switchView('library', false);
        });

        // Add single track / find tab
        targetContainer.querySelectorAll('.add-single-track-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.dataset.trackIdx, 10);
                const track = albumData.tracks[idx];
                const songItem = {
                    id: btn.dataset.songId || null,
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
                await handleGetTabSingleSong(songItem, { addOnly: !btn.dataset.songId });
                const parent = btn.parentElement;
                btn.remove();
                if (parent) {
                    const statusSpan = document.createElement('span');
                    statusSpan.className = 'text-muted small flex-shrink-0 ms-2';
                    statusSpan.textContent = 'In library';
                    parent.appendChild(statusSpan);
                }
                targetContainer.querySelector('#viewAlbumInLibraryBtn')?.classList.remove('d-none');
                targetContainer.querySelector('#updateAlbumMetadataBtn')?.classList.remove('d-none');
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

function renderAddAlbumTracksList(tracks, existingSongMap = new Map(), artistName = '', excludedTracks = []) {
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

        const existingSong = (t.recordingMbid && existingSongMap.get(`rec:${t.recordingMbid}`)) ||
                             (t.id && existingSongMap.get(`rec:${t.id}`)) ||
                             existingSongMap.get(`${(artistName || '').toLowerCase().trim()}:::${(t.title || '').toLowerCase().trim()}`) || null;

        const isSongInLib = Boolean(existingSong);
        const hasTabInLib = isSongInLib && songHasTabs(existingSong);

        let actionHtml = '';
        if (hasTabInLib) {
            actionHtml = `<span class="text-muted small flex-shrink-0 ms-2">In library</span>`;
        } else if (isSongInLib) {
            actionHtml = `
            <button type="button" class="btn btn-sm lib-ghost-action add-single-track-btn flex-shrink-0 ms-2" data-track-idx="${idx}" data-song-id="${existingSong.id}" aria-label="Find tab">
              Find tab
            </button>
            `;
        } else {
            actionHtml = `
            <button type="button" class="btn btn-sm lib-ghost-action add-single-track-btn flex-shrink-0 ms-2" data-track-idx="${idx}" aria-label="Add song">
              Add song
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
/** Opens a recent item's tab: its library song and tab first, then the stored file. */
export async function openRecentItem(r) {
        // Folder library only (path id): a recent that holds a song path opens by path, nothing is recorded
        if (pathLibrary(r.librarySongId) && await openLibraryPath(r.librarySongId, r.tabId || null, {}, { beforeLoad: () => closeLibraryModal() })) return;

        // 1. If associated with a library song, load that specific tab
        if (r.librarySongId) {
            const song = await getSongById(r.librarySongId);
            if (song && Array.isArray(song.tabOptions) && song.tabOptions.length > 0) {
                const specificTab = (r.tabId && song.tabOptions.find(t => t.id === r.tabId))
                    || (r.fileStoreId && song.tabOptions.find(t => t.fileStoreId === r.fileStoreId))
                    || (r.name && song.tabOptions.find(t => t.name === r.name || t.relativePath === r.name))
                    || (r.fileName && song.tabOptions.find(t => t.name === r.fileName || t.relativePath === r.fileName))
                    || (song.defaultTabId && song.tabOptions.find(t => t.id === song.defaultTabId))
                    || song.tabOptions[0];
                if (specificTab) {
                    await loadSongTab(song, specificTab);
                    return;
                }
            }
        }

        // 2. Direct fileStoreId loading
        if (r.fileStoreId) {
            const stored = await getStoredFile(r.fileStoreId);
            if (stored?.file) {
                stored.file.songTitle = r.songTitle || r.name;
                stored.file.librarySongTitle = r.songTitle || r.name;
                stored.file.artist = r.artist || '';
                stored.file.album = r.album || '';
                stored.file.coverUrl = getSynchronousCachedArtUrl(r.coverUrl) || r.coverUrl || null;
                stored.file.startPage = r.startPage || null;
                stored.file.endPage = r.endPage || null;
                stored.file.tabId = r.tabId || null;
                stored.file.tabName = r.tabName || r.name;
                stored.file.fileStoreId = r.fileStoreId;
                stored.file.preferredStringCount = r.preferredStringCount || null;
                stored.file.sourceUrl = stored.record?.metadata?.sourceUrl || null;
                stored.file.sourceWebsite = stored.record?.metadata?.sourceWebsite || null;
                stored.file.providerId = stored.record?.providerId || r.providerId || 'local';
                stored.file.addedAt = stored.record?.savedAt || null;
                closeLibraryModal();
                await loadFile(stored.file);
                return;
            }
        }
        showToast(`File "${r.name}" could not be restored from storage.`, 'warning');
}

// The "Add tab" sources for this client, straight from the provider registry: Web Search on the desktop app, iCloud Drive
// where it is supported, Google Drive only in builds that include it. `attrs` ties each row to its song or album.
function addTabProviderItemsHtml(buttonClass, attrs = '') {
    const order = ['local', 'google-drive', 'icloud-drive', 's3', 'webdav', 'url', 'web-search'];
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
    import('./classtab/archive.js').then(async (m) => {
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
    tools.push(
        {
            id: 'classtab',
            group: 'classtab',
            title: 'Classical tab browser',
            readout: classtabReadout,
            attribution: {
                label: 'classtab.org',
                prefix: 'for ',
                url: CLASSTAB_HOME
            }
        },
        // a browser without its library flag (libraryHere.js): no library tools; Open is its home screen
        ...(libraryHere() ? [
            { id: 'openfile', group: 'library', title: 'Open file' },
            { id: 'bulkimport', group: 'library', title: 'Bulk import', readout: bulkImportReadout },
            { id: 'missingtabs', group: 'library', title: 'Fill in missing tabs', readout: missingTabsReadout },
            { id: 'bulkexport', group: 'library', title: 'Bulk export', readout: bulkExportReadout },
        ] : [])
    );
    if (libraryHere()) import('./bulkFill/missingTabsTool.js').then((m) => m.refreshMissingTabsCount()).catch(() => {});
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
            // Folder library: edit this device's own recents file only; the old store is not touched.
            const folderOut = await removeFolderRecent(id).catch(() => undefined);
            if (folderOut !== null) {
                if (folderOut === undefined) { showToast('The item was not removed', 'error'); return; }
                const gone = folderOut.entry;
                showToast(folderOut.stillShown ? 'Removed here. Another device still lists it.' : 'Removed item from recents', 'info', 6000, null, gone ? {
                    label: 'Undo',
                    onClick: async () => { await restoreFolderRecents([gone]); await rerender(); }
                } : null);
                await rerender();
                return;
            }
            const removed = await getRecentItem(id);
            await deleteRecentItem(id);
            showToast('Removed item from recents', 'info', 6000, null, removed ? {
                label: 'Undo',
                onClick: async () => { await restoreRecentItem(removed); await rerender(); }
            } : null);
            await rerender();
        });
    });

    const clearBtn = container.querySelector('#clearRecentsBtn');
    clearBtn?.addEventListener('click', async () => {
        if (clearBtn.dataset.confirming === 'true') {
            // Folder library: empty this device's own recents file only; the old store is not touched.
            const folderOut = await clearFolderRecents().catch(() => undefined);
            if (folderOut === undefined) { showToast('The history was not cleared', 'error'); return; }
            if (folderOut !== null) {
                isRecentsEditMode = false;
                const was = folderOut.entries;
                showToast(folderOut.stillShown ? 'Cleared here. Other devices still list items.' : 'Cleared recent history', 'info', 6000, null, was.length ? {
                    label: 'Undo',
                    onClick: async () => { await restoreFolderRecents(was); await rerender(); }
                } : null);
                await rerender();
                return;
            }
            await clearRecents();
            isRecentsEditMode = false;
            showToast('Cleared recent history', 'info');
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
            const song = await getPlayableSong(btn.dataset.songId);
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
    const recents = await getRecents(15);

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
    const selectedSourceId = (existingTab && albumPdfTabs.find(t => (existingTab.fileStoreId && t.fileStoreId === existingTab.fileStoreId) || t.id === existingTab.id)?.id) || albumPdfTabs[0].id;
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

        if (pathLibrary(song.id) && selTab?.folderBookPath) {   // folder library: a tab of the song naming the book's PDF and the pages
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
            return;
        }
        if (isEdit && existingTab) {
            await updateTabOptionOnSong(song.id, existingTab.id, {
                name: customName,
                startPage: startPage,
                endPage: endPage,
                fileStoreId: selTab.fileStoreId || existingTab.fileStoreId,
                relativePath: selTab.relativePath || selTab.name || existingTab.relativePath,
                isAlbumRange: true
            });
            closeModal();
            showToast(`Updated PDF page range for ${song.title}`, 'success');
        } else {
            await addTabOptionToSong(song.id, {
                name: customName,
                fileStoreId: selTab.fileStoreId,
                providerId: selTab.providerId || 'local',
                relativePath: selTab.relativePath || selTab.name,
                startPage: startPage,
                endPage: endPage,
                isAlbumRange: true,
                tuning: selTab.tuning || song.tunings?.[0] || 'E Standard',
                tunings: selTab.tunings || song.tunings || ['E Standard']
            });
            closeModal();
            showToast(`Saved PDF page range for ${song.title}`, 'success');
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

        if (source.folderBookPath && getFolderLibrary()?.enabled) {   // folder library: each song is a slice, a folder inside the book naming its pages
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
            return;
        }
        const stamp = Date.now();
        for (let i = 0; i < entries.length; i++) {
            const { title, startPage, endPage } = entries[i];
            const song = {
                id: `custom_${stamp}_${i}_${Math.random().toString(36).slice(2, 6)}`,
                title,
                artist: artistName,
                album: album.title,
                folderPath: album.title,
                isCustom: true,
                tunings: source.tunings || (source.tuning ? [source.tuning] : []),
                stringCount: source.stringCount || null,
                addedAt: stamp + i
            };
            await saveSongToLibrary(song);
            await addTabOptionToSong(song.id, {
                name: `${title} (pp. ${startPage}-${endPage})`,
                fileStoreId: source.fileStoreId,
                providerId: source.providerId || 'local',
                relativePath: source.relativePath || source.name,
                driveFileId: source.driveFileId || null,
                fileType: 'pdf',
                startPage,
                endPage,
                isAlbumRange: true,
                tuning: source.tuning || null,
                tunings: source.tunings || [],
                isDefault: true
            });
        }
        closeModal();
        showToast(`Added ${entries.length} ${entries.length === 1 ? 'song' : 'songs'} from ${source.name}`, 'success');
        window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        await renderView();
    });

    document.addEventListener('keydown', handleKeyDown);
    modal.style.display = 'flex';
    modal.classList.add('show');
    setTimeout(() => modal.querySelector('.book-pdf-title')?.focus(), 50);
}
