// songTabPicker.js
// The one panel behind a library song row's tab actions: "Add tab" on a song with none, "2 tabs" on a song with
// several: the same list opens and sets the default (moving and removing a tab are in the song's Manage files dialog, songFilesDialog.js). A floating panel beside the control on wide windows, a sheet above the
// tab bar on phones. The row itself never grows; the choice is made here, on demand.

import { resolveSets } from './tabSets.js';
import { fileDropSupported } from './utils/fileHandlingUtils.js';

const SHEET_QUERY = '(max-width: 576px)';
// Sources shown first, as the intent ("find it" or "I have it"); the rest sit under "More sources"
const PRIMARY_PROVIDERS = ['local'];
const SOURCE_ORDER = ['url', 'web-search'];
const PROVIDER_LABELS = { 'web-search': 'Search the web', local: 'Choose a file' };

let openPicker = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function closeSongTabPicker({ restoreFocus = true } = {}) {
    const p = openPicker;
    if (!p) return;
    openPicker = null;
    document.removeEventListener('keydown', p.onKey, true);
    document.removeEventListener('pointerdown', p.onOutside, true);
    window.removeEventListener('resize', p.onResize);
    p.anchor?.setAttribute?.('aria-expanded', 'false');
    p.root.classList.add('is-closing');
    p.scrim?.classList.add('is-closing');
    const done = () => { p.root.remove(); p.scrim?.remove(); };
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) done(); else setTimeout(done, 160);
    if (restoreFocus && p.anchor?.isConnected) p.anchor.focus({ preventScroll: true });
}

function placePanel(p) {
    const { root, anchor } = p;
    if (window.matchMedia(SHEET_QUERY).matches || !anchor?.isConnected) { root.style.cssText = ''; return; }
    const r = anchor.getBoundingClientRect();
    const w = root.offsetWidth || 320;
    const h = root.offsetHeight || 200;
    const left = Math.min(Math.max(8, r.right - w), window.innerWidth - w - 8);
    const below = r.bottom + 4;
    const top = below + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 4) : below;
    root.style.left = `${left}px`;
    root.style.top = `${top}px`;
}

/**
 * @param {Object} o
 * @param {Element} o.anchor        control that opened it (gets focus back and aria-expanded)
 * @param {Object}  o.song          { id, title, tabOptions, defaultTabId }
 * @param {'list'|'add'} o.mode
 * @param {Array}   o.providers     [{ id, name }] sources, already filtered for this client
 * @param {function(tab):string} o.tabMeta   grey meta text for a tab (pages, tuning)
 * @param {function(tab):boolean} o.isSynced
 * @param {boolean} o.canEditRange  show "Edit pages" for album-PDF tabs
 * @param {boolean} o.noDefault     no "Make default" or "Opens first" (a folder library album's books have no default)
 * @param {Object}  o.on            { addText() (optional: "Enter as text"), openTab(tab), makeDefault(tabId), removeTab(tabId, { withSet }), editRange(tab), addFrom(providerId), addTab() (optional: opens the song's Add tab dialog instead of the list of sources), listSongs(), moveTab(tabId, songId) }
 *                                  listSongs (optional) returns [{ id, title, artist, album }] to choose from; with it, manage mode offers "Move"
 */
export function openSongTabPicker(o) {
    closeSongTabPicker({ restoreFocus: false });
    const tabs = Array.isArray(o.song.tabOptions) ? o.song.tabOptions : [];
    const defaultId = o.song.defaultTabId || tabs[0]?.id || null;
    // A set of tabs (src/tabSets.js) is one row: its head. The row's Remove and Move, when a caller offers them (album tabs), act on the whole set.
    const { heads, variantsOf, headIdOf } = resolveSets(tabs);
    const defaultHeadId = headIdOf.get(defaultId) || defaultId;
    const startMode = tabs.length === 0 ? 'add' : o.mode;
    let mode = startMode;

    const root = document.createElement('div');
    root.className = 'tabpick';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', `Tabs for ${o.song.title}`);
    const isSheet = window.matchMedia(SHEET_QUERY).matches;
    const scrim = isSheet ? Object.assign(document.createElement('div'), { className: 'tabpick-scrim' }) : null;
    if (scrim) document.body.appendChild(scrim);
    document.body.appendChild(root);

    const p = { root, scrim, anchor: o.anchor };

    const sourceIcon = (prov) => {
        if (!prov.icon) return '';
        const tint = String(prov.icon).startsWith('icon-') ? '' : ` ${prov.iconColorClass || ''}`;
        return `<span class="tabpick-icon" aria-hidden="true"><i class="${esc(prov.icon)}${esc(tint)}"></i></span>`;
    };
    const sourceRow = (prov, { withIcon = false } = {}) =>
        `<li><button type="button" class="tabpick-row" data-act="add" data-provider-id="${esc(prov.id)}">${withIcon ? sourceIcon(prov) : ''}${esc(PROVIDER_LABELS[prov.id] || prov.name)}</button></li>`;

    function addView() {
        const byId = new Map(o.providers.map((x) => [x.id, x]));
        const primary = PRIMARY_PROVIDERS.map((id) => byId.get(id)).filter(Boolean);
        const more = SOURCE_ORDER.map((id) => byId.get(id)).filter(Boolean);
        const dropHint = fileDropSupported()
            ? '<p class="tabpick-note">You can also drop a file on the song.</p>' : '';
        return `
          ${tabs.length ? '<div class="tabpick-bar"><button type="button" class="tabpick-back" data-act="back">Back</button></div>' : ''}
          ${isSheet ? `<h2 class="tabpick-title">${tabs.length ? 'Add another tab' : 'Add a tab'}</h2>` : ''}
          <ul class="tabpick-list">${primary.map((p) => sourceRow(p)).join('')}${o.on.addText ? '<li><button type="button" class="tabpick-row" data-act="text">Enter as text</button></li>' : ''}</ul>
          ${more.length ? `<p class="tabpick-label" id="tabpickMore">More sources</p><ul class="tabpick-list" aria-labelledby="tabpickMore">${more.map((p) => sourceRow(p, { withIcon: true })).join('')}</ul>` : ''}
          ${dropHint}`;
    }

    function listView() {
        return `
          ${isSheet ? `<h2 class="tabpick-title">Tabs<span class="tabpick-sub"> · ${esc(o.song.title)}</span></h2>` : ''}
          <ul class="tabpick-list">
            ${heads.map((t) => {
                const isDef = t.id === defaultHeadId;
                const inSet = (variantsOf.get(t.id) || []).length;
                const meta = [o.tabMeta(t), inSet ? `${inSet + 1} in this set` : ''].filter(Boolean).join(' \u00b7 ');
                const canRange = o.canEditRange && Boolean(t.isAlbumRange || t.startPage);
                return `<li class="tabpick-item${isDef ? ' is-default' : ''}" data-tab-id="${esc(t.id)}">
                  <button type="button" class="tabpick-row tabpick-open" data-act="open" data-tab-id="${esc(t.id)}">
                    <span class="tabpick-name">${esc(t.name)}</span>
                    ${o.isSynced(t) ? '<span class="sync-dot" title="Mapped audio" role="img" aria-label="Mapped audio"></span>' : ''}
                    ${meta ? `<span class="tabpick-meta">${esc(meta)}</span>` : ''}
                  </button>
                  ${canRange ? `<button type="button" class="tabpick-act" data-act="range" data-tab-id="${esc(t.id)}">Edit pages</button>` : ''}
                  ${o.noDefault ? '' : isDef
                      ? '<span class="tabpick-state">Opens first</span>'
                      : `<button type="button" class="tabpick-act tabpick-makedef" data-act="default" data-tab-id="${esc(t.id)}" aria-label="Make ${esc(t.name)} the default tab">Make default</button>`}
                  ${o.on.listSongs && o.on.moveTab ? `<button type="button" class="tabpick-act" data-act="move" data-tab-id="${esc(t.id)}">Move</button>` : ''}
                  ${o.on.removeTab ? `<button type="button" class="tabpick-act tabpick-danger" data-act="remove" data-tab-id="${esc(t.id)}" data-name="${esc(t.name)}"${inSet ? ` data-set-size="${inSet + 1}"` : ''}>Remove</button>` : ''}
                </li>`;
            }).join('')}
          </ul>
          ${(o.providers.length || o.on.addText) ? '<div class="tabpick-foot"><button type="button" class="tabpick-row" data-act="more">Add another tab</button></div>' : ''}`;
    }

    let moveTabId = null;
    let moveSongs = [];
    const songMeta = (x) => [x.artist, x.album].filter(Boolean).join(' \u00b7 ');
    function moveRows(query) {
        const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
        const hits = moveSongs.filter((x) => {
            const hay = `${x.title} ${x.artist || ''} ${x.album || ''}`.toLowerCase();
            return words.every((w) => hay.includes(w));
        });
        if (!hits.length) return '<li class="tabpick-note">No song matches.</li>';
        return hits.slice(0, 40).map((x) => `<li><button type="button" class="tabpick-row tabpick-song" data-act="moveto" data-song-id="${esc(x.id)}">
            <span class="tabpick-name">${esc(x.title)}</span>${songMeta(x) ? `<span class="tabpick-meta">${esc(songMeta(x))}</span>` : ''}</button></li>`).join('')
            + (hits.length > 40 ? '<li class="tabpick-note">Keep typing to narrow the list.</li>' : '');
    }
    function moveView() {
        const tab = tabs.find((t) => t.id === moveTabId);
        return `
          <div class="tabpick-bar"><button type="button" class="tabpick-back" data-act="back-manage">Back</button></div>
          <p class="tabpick-label" id="tabpickMoveLabel">Move ${esc(tab?.name || 'tab')} to</p>
          <input type="search" class="tabpick-search" aria-labelledby="tabpickMoveLabel" placeholder="Search songs" autocomplete="off" spellcheck="false">
          <ul class="tabpick-list" id="tabpickMoveList">${moveRows('')}</ul>`;
    }

    function paint(focusSel) {
        root.dataset.mode = mode; // set before placing: the width depends on it
        root.innerHTML = mode === 'add' ? addView() : mode === 'move' ? moveView() : listView();
        placePanel(p);
        const target = (focusSel && root.querySelector(focusSel)) || root.querySelector('.tabpick-row, .tabpick-back');
        target?.focus({ preventScroll: true });
    }

    async function onClick(e) {
        const btn = e.target.closest('[data-act]');
        if (!btn || !root.contains(btn)) return;
        const act = btn.dataset.act;
        const tab = tabs.find((t) => t.id === btn.dataset.tabId);
        if (act === 'back') { mode = 'list'; paint('[data-act="more"]'); return; }
        if (act === 'back-manage') { mode = 'list'; paint(`[data-act="move"][data-tab-id="${moveTabId}"]`); return; }
        if (act === 'move' && tab) {
            moveTabId = tab.id;
            moveSongs = (await o.on.listSongs()).filter((x) => x.id !== o.song.id);
            mode = 'move';
            paint('.tabpick-search');
            return;
        }
        if (act === 'moveto' && moveTabId) {
            const tabId = moveTabId;
            closeSongTabPicker({ restoreFocus: false });
            o.on.moveTab(tabId, btn.dataset.songId);
            return;
        }
        if (act === 'more') {
            if (o.on.addTab) { closeSongTabPicker({ restoreFocus: false }); o.on.addTab(); return; }
            mode = 'add'; paint(); return;
        }
        if (act === 'text') { closeSongTabPicker({ restoreFocus: false }); o.on.addText(); return; }
        if (act === 'add') { closeSongTabPicker({ restoreFocus: false }); o.on.addFrom(btn.dataset.providerId); return; }
        if (act === 'open' && tab) { closeSongTabPicker({ restoreFocus: false }); o.on.openTab(tab); return; }
        if (act === 'default' && tab) { closeSongTabPicker({ restoreFocus: false }); o.on.makeDefault(tab.id); return; }
        if (act === 'range' && tab) { closeSongTabPicker({ restoreFocus: false }); o.on.editRange(tab); return; }
        if (act === 'remove' && tab) {
            // Destructive: the second press confirms
            if (btn.dataset.confirming !== 'true') {
                btn.dataset.confirming = 'true';
                const n = Number(btn.dataset.setSize) || 0;
                btn.textContent = n ? `Press again to remove ${n} tabs` : 'Press again to remove';
                btn.setAttribute('aria-label', n ? `Press again to remove ${btn.dataset.name} and the ${n - 1} others in its set` : `Press again to remove ${btn.dataset.name}`);
                return;
            }
            closeSongTabPicker({ restoreFocus: false });
            o.on.removeTab(tab.id, { withSet: true });
        }
    }
    root.addEventListener('click', onClick);
    root.addEventListener('input', (e) => {
        if (!e.target.classList?.contains('tabpick-search')) return;
        const list = root.querySelector('#tabpickMoveList');
        if (list) list.innerHTML = moveRows(e.target.value);
    });

    p.onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSongTabPicker(); return; }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const items = [...root.querySelectorAll('.tabpick-search, .tabpick-row, .tabpick-act, .tabpick-back')];
            if (!items.length) return;
            e.preventDefault();
            const i = items.indexOf(document.activeElement);
            const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i <= 0 ? items.length - 1 : i - 1);
            items[next].focus();
            return;
        }
        if (e.key === 'Tab') {
            const items = [...root.querySelectorAll('button, input')];
            if (!items.length) return;
            const first = items[0], last = items[items.length - 1];
            if (!root.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
            else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
            else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
    };
    p.onOutside = (e) => {
        if (root.contains(e.target) || o.anchor?.contains?.(e.target)) return;
        closeSongTabPicker({ restoreFocus: false });
    };
    p.onResize = () => placePanel(p);
    document.addEventListener('keydown', p.onKey, true);
    document.addEventListener('pointerdown', p.onOutside, true);
    window.addEventListener('resize', p.onResize);
    o.anchor?.setAttribute?.('aria-expanded', 'true');
    openPicker = p;
    paint(mode === 'list' ? `.tabpick-item.is-default .tabpick-open` : null);
    return p;
}

export function isSongTabPickerOpen() { return Boolean(openPicker); }
