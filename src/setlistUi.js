// setlistUi.js
// Setlists library view, the "Add to Setlist" picker, and the notation-menu button.

import {
    getAllSetlists, createSetlist, renameSetlist, deleteSetlist,
    addToSetlist, addManyToSetlist, removeFromSetlist, moveSetlistItem
} from './setlistSource.js';
import { songById as getSongById, allSongs as getAllSongs, recents as getRecents } from './setlistSource.js';
import { getPlaceholderCoverSvg, hydrateCachedImages, getSynchronousCachedArtUrl } from './musicbrainz.js';
import { playSetlist } from './setlistPlayer.js';
import { libraryHeaderHtml, libraryListToolbarHtml, setlistsEmptyWelcomeHtml, libraryPaneHeadHtml, bindTwoPaneFilter } from './libraryModal.js';
import { getCurrentFile } from './main.js';
import { visibleTuningsForSong, visibleTuningLabel, isTuningHiddenForSong } from './utils/tuningUtils.js';
import { showToast } from './utils/toast.js';
import { gamepadManager } from './utils/gamepadManager.js';

let isEditMode = false;
let selectedSetlistId = null;
let activePane = 'list'; // 'list' | 'songs' (phones show one pane at a time)
let songSearchQuery = '';
let keepAddSongsOpen = false; // keep the search block after the first add to an empty setlist
let focusTitleOnNextRender = false;
const MAX_SEARCH_RESULTS = 25;

function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function countLabel(n) {
    return `${n} ${n === 1 ? 'song' : 'songs'}`;
}

function formatTrackDuration(duration) {
    if (!duration || duration <= 0) return '';
    let totalSecs = Number(duration);
    if (isNaN(totalSecs) || totalSecs <= 0) return '';
    if (totalSecs > 10000) totalSecs = Math.round(totalSecs / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = Math.floor(totalSecs % 60);
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

/** Two-click delete: first click arms the button, a second click within 4s confirms. */
function bindTwoClickDelete(btn, idleHtml, onConfirm) {
    btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (btn.dataset.confirming === 'true') {
            await onConfirm();
            return;
        }
        btn.dataset.confirming = 'true';
        btn.innerHTML = '<i class="bi-exclamation-triangle-fill me-1"></i> Confirm?';
        setTimeout(() => {
            if (btn.isConnected && btn.dataset.confirming === 'true') {
                btn.dataset.confirming = 'false';
                btn.innerHTML = idleHtml;
            }
        }, 4000);
    });
}

/** False when `isCurrent` said the page was left while its data was read: nothing was drawn. */
export async function renderSetlistsView(container, { onBack, isCurrent = () => true }) {
    return renderSetlistsPage(container, onBack, isCurrent);
}

// Same two-pane page as the library: setlists on the left (where artists are), the open setlist's songs on the right.
async function renderSetlistsPage(container, onBack, isCurrent) {
    const setlists = await getAllSetlists();
    if (!isCurrent()) return false;
    if (selectedSetlistId && !setlists.some(sl => sl.id === selectedSetlistId)) selectedSetlistId = null;
    const setlist = setlists.find(sl => sl.id === selectedSetlistId) || setlists[0] || null;
    if (!setlist) { activePane = 'list'; isEditMode = false; }
    const rerender = () => renderSetlistsPage(container, onBack, isCurrent);

    const newBtnHtml = `<button class="btn btn-sm btn-theme-primary" id="newSetlistBtn" title="Create a new setlist">New setlist</button>`;
    const headerHtml = libraryHeaderHtml({
        activeTab: 'setlists',
        searchId: 'setlistsFilterInput',
        clearId: 'setlistsFilterClearBtn',
        placeholder: 'Search setlists…',
        searchLabel: 'Search setlists',
        searchDisabled: false
    });
    const toolbarHtml = libraryListToolbarHtml({
        count: `${setlists.length} ${setlists.length === 1 ? 'setlist' : 'setlists'}`,
        actionsHtml: ''
    });

    if (!setlist) {
        container.innerHTML = `
        <div class="library-page-container setlists-view">
          ${headerHtml}${toolbarHtml}
          <div class="setlists-body">
            ${setlistsEmptyWelcomeHtml()}
          </div>
        </div>`;
        bindSetlistsChrome(container, rerender);
        bindTwoPaneFilter(container, { inputId: 'setlistsFilterInput', clearId: 'setlistsFilterClearBtn', key: 'setlists', cardSelector: '.setlist-card', rowSelector: '.pane.songs .rowwrap' });
        gamepadManager.onLibraryViewRendered();
        return;
    }

    const songs = await Promise.all(setlist.items.map(i => getSongById(i.songId)));
    let totSec = 0;
    const tuningsList = [];
    songs.forEach(s => {
        if (s?.length && Number(s.length) > 0) {
            let sec = Number(s.length);
            if (sec > 10000) sec = Math.round(sec / 1000);
            totSec += sec;
        }
        const t = visibleTuningsForSong(s, s?.tunings)[0] || (s?.tuning && !isTuningHiddenForSong(s, s.tuning) ? s.tuning : '') || (s?.tabOptions?.[0]?.tuning && !isTuningHiddenForSong(s, s.tabOptions[0].tuning) ? s.tabOptions[0].tuning : '') || 'Standard';
        if (t) tuningsList.push(t);
    });
    const tuningChanges = Math.max(0, new Set(tuningsList).size - 1);
    const fmtTot = formatTrackDuration(totSec);
    const summary = [countLabel(setlist.items.length), fmtTot, tuningsList.length > 0 ? (tuningChanges === 0 ? 'no tuning changes' : `${tuningChanges} ${tuningChanges === 1 ? 'tuning change' : 'tuning changes'}`) : ''].filter(Boolean).join(' \u00b7 ');

    const searchText = {};
    await Promise.all(setlists.map(async (sl) => {
        const titles = await Promise.all(sl.items.map(async (i) => {
            const sg = await getSongById(i.songId);
            return sg ? `${sg.title || ''} ${sg.artist || ''} ${sg.album || ''}` : '';
        }));
        searchText[sl.id] = [sl.name, ...titles].join(' ').toLowerCase();
    }));
    if (!isCurrent()) return false;
    const cardHtml = (sl) => `
      <div class="library-card setlist-card p-3" data-setlist-id="${escapeHtml(sl.id)}" data-name="${escapeHtml(String(sl.name || '').toLowerCase())}" data-search="${escapeHtml(searchText[sl.id] || '')}" ${sl.id === setlist.id ? 'aria-current="true"' : ''} role="button" tabindex="0">
        <div class="d-flex align-items-center gap-3 min-w-0">
          <span class="pinned-group-glyph" aria-hidden="true"><i class="mt-ico mt-ico-setlists"></i></span>
          <div class="min-w-0 flex-grow-1">
            <h6 class="mb-1 fw-bold text-white text-truncate" title="${escapeHtml(sl.name)}">${escapeHtml(sl.name)}</h6>
            <div class="small text-muted text-truncate tnum">${countLabel(sl.items.length)}</div>
          </div>
          <i class="bi-chevron-right text-muted flex-shrink-0"></i>
        </div>
      </div>`;

    const listPaneHtml = `
      <section class="pane list" aria-label="Setlists">
        <div class="lib-groupby-row">${newBtnHtml}</div>
        <h3 class="pane-head"><span>Setlists <span class="tnum">(${setlists.length})</span></span></h3>
        <div class="pane-scroll">
          <div class="library-artists-grid" id="setlistsList">
            ${setlists.map(cardHtml).join('')}
          </div>
        </div>
      </section>`;

    const itemsHtml = setlist.items.length === 0 ? '' : `
        <div class="scroll" id="setlistItems">
          ${setlist.items.map((item, idx) => {
              const song = songs[idx];
              const tab = song?.tabOptions?.find(t => t.id === item.tabId);
              const tuning = visibleTuningLabel(song, tab?.tuning || visibleTuningsForSong(song, song?.tunings)[0] || song?.tuning || '');
              const dur = formatTrackDuration(song?.length);
              const metaLine = [song?.artist || '', tuning].filter(Boolean).join(' \u00b7 ');
              return `
              <div class="rowwrap${isEditMode ? ' is-editing' : ''}">
                <button class="row setrow ${isEditMode ? '' : 'clickable'}" data-index="${idx}" ${isEditMode ? 'style="cursor:default;"' : ''}>
                  <span class="num tnum">${idx + 1}</span>
                  <img loading="lazy" decoding="async" class="setrow-cover" src="${getSynchronousCachedArtUrl(song?.coverUrl) || song?.coverUrl || getPlaceholderCoverSvg(song?.album || song?.title || 'Tab')}" alt="" draggable="false" onerror="this.onerror=null; this.src='${getPlaceholderCoverSvg(song?.title || 'Tab')}'">
                  <span class="t">
                    <b>${escapeHtml(song?.title || 'Song removed from library')}</b>
                    <span title="${escapeHtml(tab ? tab.name : '')}">${escapeHtml(metaLine)}</span>
                  </span>
                  ${dur ? `<span class="end tnum">${dur}</span>` : ''}
                </button>
                ${isEditMode ? `
                  <div class="d-flex align-items-center gap-2 flex-shrink-0 me-3">
                    <button class="btn btn-sm btn-theme-icon p-1 px-2 move-item-btn" data-item-id="${escapeHtml(item.id)}" data-delta="-1" title="Move up" aria-label="Move up" ${idx === 0 ? 'disabled' : ''}><i class="bi-arrow-up"></i></button>
                    <button class="btn btn-sm btn-theme-icon p-1 px-2 move-item-btn" data-item-id="${escapeHtml(item.id)}" data-delta="1" title="Move down" aria-label="Move down" ${idx === setlist.items.length - 1 ? 'disabled' : ''}><i class="bi-arrow-down"></i></button>
                    <button class="btn btn-sm btn-theme-danger p-1 px-2 remove-item-btn" data-item-id="${escapeHtml(item.id)}" title="Remove from setlist" aria-label="Remove from setlist"><i class="bi-x-lg"></i></button>
                  </div>
                ` : ''}
              </div>`;
          }).join('')}
        </div>`;

    const addSongsHtml = (isEditMode || keepAddSongsOpen || setlist.items.length === 0) ? `
        <div class="setlist-add-songs mb-3 p-3 rounded-2" style="background:var(--s1);">
          <div class="small fw-semibold text-white-50 mb-2">${setlist.items.length === 0 ? 'This setlist is empty. Search your library to add songs.' : 'Add songs'}</div>
          <div class="library-search-bar mb-2">
            <i class="bi-search search-icon"></i>
            <input type="text" class="search-input" id="setlistSongSearch" placeholder="Search songs with tabs..." value="${escapeHtml(songSearchQuery)}" autocomplete="off" spellcheck="false" aria-label="Search songs to add">
          </div>
          <div class="d-flex flex-column gap-1" id="setlistSongResults"></div>
        </div>` : '';

    const songsPaneHtml = `
      <section class="pane songs" aria-label="${escapeHtml(setlist.name)}">
        ${libraryPaneHeadHtml({
            backLabel: 'Setlists',
            backId: 'setlistsBackBtn',
            countText: summary
        })}
        <div class="pane-head-title setlist-head-title">
          <input type="text" class="setlist-title-input" id="setlistTitleInput" value="${escapeHtml(setlist.name)}" placeholder="Setlist name" aria-label="Setlist name" autocomplete="off" spellcheck="false" maxlength="80">
        </div>
        <div class="setlist-actions">
          ${setlist.items.length > 0 && !isEditMode ? `<button class="btn btn-sm btn-theme-primary" id="playSetlistBtn" title="Start set from the first song">Start set</button>` : ''}
          <button class="btn btn-sm theme-control-btn" id="renameSetlistBtn" title="Rename setlist">Rename</button>
          <button class="btn btn-sm btn-theme-outline" id="toggleSetlistEditBtn" title="${isEditMode ? 'Done editing' : 'Edit setlist'}">${isEditMode ? 'Done' : 'Edit'}</button>
        </div>
        <div class="pane-scroll">
          <div class="artist-detail-view">
            ${addSongsHtml}
            ${itemsHtml}
            ${isEditMode ? `<div class="setlist-danger"><button class="btn btn-sm btn-theme-danger" id="deleteSetlistBtn" title="Delete this setlist">Delete setlist</button></div>` : ''}
          </div>
        </div>
      </section>`;

    container.innerHTML = `
    <div class="library-page-container setlists-view">
      ${headerHtml}${toolbarHtml}
      <div class="setlists-body">
        <div class="panes" data-pane="${activePane}">
          ${listPaneHtml}
          ${songsPaneHtml}
        </div>
      </div>
    </div>`;

    bindSetlistsChrome(container, rerender);
    bindTwoPaneFilter(container, { inputId: 'setlistsFilterInput', clearId: 'setlistsFilterClearBtn', key: 'setlists', cardSelector: '.setlist-card', rowSelector: '.pane.songs .rowwrap' });

    const selectCard = (card) => {
        selectedSetlistId = card.dataset.setlistId;
        activePane = 'songs';
        isEditMode = false;
        keepAddSongsOpen = false;
        songSearchQuery = '';
        rerender();
    };
    container.querySelectorAll('.setlist-card').forEach(card => {
        card.addEventListener('click', () => selectCard(card));
        card.addEventListener('keydown', (e) => {
            if (e.target === card && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                selectCard(card);
            }
        });
    });

    container.querySelector('#setlistsBackBtn')?.addEventListener('click', () => {
        activePane = 'list';
        isEditMode = false;
        keepAddSongsOpen = false;
        songSearchQuery = '';
        rerender();
    });
    container.querySelector('#toggleSetlistEditBtn')?.addEventListener('click', () => {
        isEditMode = !isEditMode;
        keepAddSongsOpen = false;
        rerender();
    });
    const titleInput = container.querySelector('#setlistTitleInput');
    if (titleInput) {
        const commitTitle = async () => {
            const raw = titleInput.value.trim();
            const newName = raw || 'Untitled setlist';
            if (titleInput.value !== newName) {
                titleInput.value = newName;
            }
            if (newName !== setlist.name) {
                setlist.name = newName;
                await renameSetlist(setlist.id, newName);
                const section = container.querySelector('.pane.songs');
                if (section) section.setAttribute('aria-label', newName);
                const card = container.querySelector(`.setlist-card[data-setlist-id="${setlist.id}"]`);
                if (card) {
                    const h6 = card.querySelector('h6');
                    if (h6) {
                        h6.textContent = newName;
                        h6.title = newName;
                    }
                    card.dataset.name = newName.toLowerCase();
                }
            }
        };

        titleInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                titleInput.blur();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                titleInput.value = setlist.name;
                titleInput.blur();
            }
        });

        titleInput.addEventListener('blur', () => {
            commitTitle();
        });
    }

    container.querySelector('#renameSetlistBtn')?.addEventListener('click', () => {
        if (titleInput) {
            titleInput.focus();
            titleInput.select();
        }
    });

    if (focusTitleOnNextRender) {
        focusTitleOnNextRender = false;
        setTimeout(() => {
            const el = container.querySelector('#setlistTitleInput');
            if (el) {
                el.focus();
                el.select();
            }
        }, 50);
    }
    container.querySelector('#playSetlistBtn')?.addEventListener('click', () => playSetlist(setlist.id, 0));
    const deleteBtn = container.querySelector('#deleteSetlistBtn');
    if (deleteBtn) {
        bindTwoClickDelete(deleteBtn, 'Delete setlist', async () => {
            await deleteSetlist(setlist.id);
            showToast('Setlist deleted', 'info');
            selectedSetlistId = null;
            activePane = 'list';
            isEditMode = false;
            rerender();
        });
    }

    container.querySelectorAll('.move-item-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            await moveSetlistItem(setlist.id, btn.dataset.itemId, Number(btn.dataset.delta));
            rerender();
        });
    });
    container.querySelectorAll('.remove-item-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            await removeFromSetlist(setlist.id, btn.dataset.itemId);
            rerender();
        });
    });
    if (!isEditMode) {
        container.querySelectorAll('#setlistItems .rowwrap .setrow.clickable').forEach(row => {
            row.addEventListener('click', () => playSetlist(setlist.id, Number(row.dataset.index)));
        });
    }

    const searchInput = container.querySelector('#setlistSongSearch');
    if (searchInput) {
        const allSongs = (await getAllSongs()).filter(song => song.tabOptions?.length);
        const resultsEl = container.querySelector('#setlistSongResults');
        const songsById = new Map(allSongs.map(song => [song.id, song]));
        // Most recently opened song first, with the specific tab that was opened
        const recentPicks = [];
        for (const r of await getRecents()) {
            const song = songsById.get(r.librarySongId);
            if (song && !recentPicks.some(p => p.song.id === song.id)) {
                recentPicks.push({ song, tabId: song.tabOptions.some(t => t.id === r.tabId) ? r.tabId : null });
            }
        }
        const renderResults = () => {
            songSearchQuery = searchInput.value;
            const q = songSearchQuery.trim().toLowerCase();
            const picks = q
                ? allSongs
                    .filter(song => `${song.title} ${song.artist || ''} ${song.album || ''}`.toLowerCase().includes(q))
                    .sort((a, b) => (a.title || '').localeCompare(b.title || ''))
                    .slice(0, MAX_SEARCH_RESULTS)
                    .map(song => ({ song, tabId: null }))
                : recentPicks;
            resultsEl.innerHTML = picks.length === 0
                ? `<div class="small text-muted py-2">${allSongs.length === 0 ? 'No songs with tabs in your library yet.' : (q ? 'No matching songs.' : 'Nothing opened recently. Type to search your library.')}</div>`
                : (q ? '' : '<div class="small text-white-50"><i class="bi-clock-history me-1"></i>Recently opened</div>') + picks.map(({ song, tabId }) => `
                  <div class="rowwrap" style="cursor:pointer;" data-row-action=".setlist-search-add-btn">
                    <div class="row setrow" style="padding-right:72px;">
                      <span class="t">
                        <b>${escapeHtml(song.title)}</b>
                        <span>${escapeHtml(song.artist || '')}${song.album ? ` • ${escapeHtml(song.album)}` : ''}</span>
                      </span>
                    </div>
                    <button class="btn btn-sm btn-theme-outline py-1 px-3 flex-shrink-0 position-absolute end-0 me-2 setlist-search-add-btn" data-song-id="${escapeHtml(song.id)}" data-tab-id="${escapeHtml(tabId || '')}"><i class="bi-plus-lg me-1"></i>Add</button>
                  </div>`).join('');
        };
        renderResults();
        searchInput.addEventListener('input', renderResults);
        resultsEl.addEventListener('click', async (e) => {
            const btn = e.target.closest('.setlist-search-add-btn') || e.target.closest('.rowwrap[data-row-action]')?.querySelector('.setlist-search-add-btn');
            if (!btn) return;
            const song = allSongs.find(x => x.id === btn.dataset.songId);
            const tab = song.tabOptions.find(t => t.id === btn.dataset.tabId)
                || (song.defaultTabId && song.tabOptions.find(t => t.id === song.defaultTabId))
                || song.tabOptions[0];
            await addToSetlist(setlist.id, song.id, tab.id);
            keepAddSongsOpen = true;
            await rerender();
            container.querySelector('#setlistSongSearch')?.focus();
        });
    }

    hydrateCachedImages(container);
    gamepadManager.onLibraryViewRendered();
}


function bindSetlistsChrome(container, rerender) {
    container.querySelectorAll('#newSetlistBtn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const setlists = await getAllSetlists();
            let baseName = 'Untitled setlist';
            let name = baseName;
            let counter = 2;
            const existingNames = new Set(setlists.map(s => (s.name || '').trim().toLowerCase()));
            while (existingNames.has(name.toLowerCase())) {
                name = `${baseName} ${counter++}`;
            }
            const sl = await createSetlist(name);
            selectedSetlistId = sl.id;
            activePane = 'songs';
            isEditMode = true;
            focusTitleOnNextRender = true;
            await rerender();
        });
    });
}

/** Themed picker: choose an existing setlist (or create one) to append a tab or album of tabs to. */
export async function openAddToSetlistModal({ songId, tabId, title, items = null, defaultNewName = '' }) {
    const setlists = await getAllSetlists();
    const isBatch = Array.isArray(items) && items.length > 0;

    let modal = document.getElementById('addToSetlistModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'addToSetlistModal';
        modal.className = 'theme-modal-backdrop';
        document.body.appendChild(modal);
    }

    modal.innerHTML = `
    <div class="theme-modal-card" style="max-width: 440px; width: 90%;">
      <div class="theme-modal-header">
        <div class="theme-modal-title-group">
          <div class="theme-modal-titles">
            <h5 class="modal-title mb-0 fs-6 fw-bold text-white">Add to setlist</h5>
            <div class="small text-muted text-truncate" style="font-size: 0.78rem;">${escapeHtml(title || '')}</div>
          </div>
        </div>
        <div class="theme-modal-actions">
          <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" id="addToSetlistCloseBtn" aria-label="Close"><i class="bi-x-lg"></i></button>
        </div>
      </div>
      <div class="theme-modal-body p-3 d-flex flex-column gap-3">
        ${setlists.length > 0 ? `
          <div class="d-flex flex-column gap-2" style="max-height: 260px; overflow-y: auto;">
            ${setlists.map(sl => `
              <button type="button" class="btn btn-theme-outline d-flex align-items-center justify-content-between gap-2 text-start px-3 py-2 add-to-setlist-choice" data-setlist-id="${escapeHtml(sl.id)}">
                <span class="text-truncate">${escapeHtml(sl.name)}</span>
                <span class="small text-muted flex-shrink-0">${countLabel(sl.items.length)}</span>
              </button>`).join('')}
          </div>` : ''}
        <form id="addToSetlistNewForm" class="d-flex gap-2">
          <input type="text" class="form-control form-control-sm" id="addToSetlistNewName" placeholder="Setlist name" value="${escapeHtml(defaultNewName)}" autocomplete="off" aria-label="Setlist name">
          <button type="submit" class="btn btn-sm btn-theme-primary px-3 flex-shrink-0">Create</button>
        </form>
      </div>
    </div>`;

    const handleKeyDown = (e) => { if (e.key === 'Escape') closeModal(); };
    const closeModal = () => {
        modal.classList.remove('show');
        modal.style.display = 'none';
        document.removeEventListener('keydown', handleKeyDown);
    };
    const addTo = async (setlistId) => {
        const sl = isBatch
            ? await addManyToSetlist(setlistId, items)
            : await addToSetlist(setlistId, songId, tabId);
        closeModal();
        if (sl) {
            const msg = isBatch
                ? `Added ${countLabel(items.length)} to "${sl.name}"`
                : `Added to "${sl.name}"`;
            showToast(msg, 'success');
        }
    };

    modal.querySelector('#addToSetlistCloseBtn').addEventListener('click', closeModal);
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };
    modal.querySelectorAll('.add-to-setlist-choice').forEach(btn => {
        btn.addEventListener('click', () => addTo(btn.dataset.setlistId));
    });
    modal.querySelector('#addToSetlistNewForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = modal.querySelector('#addToSetlistNewName').value.trim();
        if (!name) return;
        addTo((await createSetlist(name)).id);
    });

    document.addEventListener('keydown', handleKeyDown);
    modal.style.display = 'flex';
    modal.classList.add('show');
    setTimeout(() => {
        const target = modal.querySelector(setlists.length ? '.add-to-setlist-choice' : '#addToSetlistNewName');
        target?.focus();
        if (!setlists.length && defaultNewName && target?.select) target.select();
    }, 50);
}

/** "Add to Setlist" button in the notation menu (only for tabs that live in the library). */
export function setupAddToSetlistButton() {
    const btn = document.getElementById('addToSetlistBtn');
    if (!btn) return;
    document.addEventListener('scoreoptions:open', () => {
        const file = getCurrentFile();
        btn.style.display = file?.librarySongId && file?.tabId ? '' : 'none';
    });
    btn.addEventListener('click', () => {
        const file = getCurrentFile();
        if (!file?.librarySongId || !file?.tabId) return;
        document.getElementById('scoreOptionsPanelCloseBtn')?.click();
        openAddToSetlistModal({
            songId: file.librarySongId,
            tabId: file.tabId,
            title: file.songTitle || file.librarySongTitle || file.name
        });
    });
}
