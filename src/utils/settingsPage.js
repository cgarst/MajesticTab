// settingsPage.js
// Settings as a page: a title, a section list (Cloud sync, Data management, Player, Appearance, Reading, Controls, Sound,
// About) and grouped rows (title, one line of help, the control). The controls are the ones already in the
// settings markup, moved into rows, so their ids and handlers keep working. Things you change while playing
// (size, paper, pages) live in the reader's View menu, not here. Notation and the usual guitar are defaults here; the
// reader's View and Guitar panels override them for the song that is open.

import { getDefaultGpNotationMode, setGpNotationMode } from '../gpProcessor/gpProcessor.js';
import { brandMarkSvg } from '../brandMark.js';
import { getShowTurnCount, setShowTurnCount } from './turnCount.js';
import { getBarNumbers, setBarNumbers, getBarNumberColor, setBarNumberColor } from './barNumbers.js';
import { canQuitApp } from './quitApp.js';
import { isNative } from '../webSearch.js';
import { initWebSearchSettings } from './webSearchSettings.js';
import { isHideNoTabSongsEnabled, setHideNoTabSongsEnabled } from '../libraryModal.js';
import { isAutoSyncEnabled, setAutoSyncEnabled, triggerAutoSync, STATE_CHANGED_EVENT } from '../autoSync.js';
import { isHybridSyncEnabled, setHybridSyncEnabled } from '../packSyncLocal.js';
import { getSyncPlaceLabel, evictLocalFilesFromSettings, estimateReclaimableForTarget } from '../syncUi.js';
import { formatBytes } from '../backupRestore.js';
import { createStorageDiagram } from './storageUsage.js';
import { libraryHere, isApp, isBrowserLibraryOn, setBrowserLibraryOn } from '../libraryHere.js';
import { androidLibraryFilesAvailable, isAndroidLibraryFilesOn, setAndroidLibraryFilesOn } from '../androidLibraryFiles.js';

const $ = (id) => document.getElementById(id);

// WebKit keeps :hover on the last element under the cursor after it leaves the window, so a row stays highlighted.
// Mark the document while the pointer is outside so hover styles can step aside.
// mouseleave on the root element is not reliable in every webview, so listen for the pointer leaving the document
// (mouseout with no target it moved to), the window losing the pointer, and any later movement to clear it.
{
    const root = document.documentElement;
    const out = () => root.classList.add('pointer-out');
    const back = () => root.classList.remove('pointer-out');
    document.addEventListener('mouseout', (e) => { if (!e.relatedTarget) out(); }, true);
    document.addEventListener('pointerout', (e) => { if (!e.relatedTarget) out(); }, true);
    root.addEventListener('mouseleave', out);
    document.addEventListener('pointerleave', out);
    window.addEventListener('blur', out);
    document.addEventListener('mousemove', back, true);
    document.addEventListener('pointermove', back, true);
}

const SECTIONS = [
    { id: 'cloud', label: 'Cloud sync', icon: 'bi-cloud', needsLibrary: true },
    { id: 'library', label: 'Data management', icon: 'bi-collection', needsLibrary: true },
    { id: 'player', label: 'Player', icon: 'bi-person' },
    { id: 'appearance', label: 'Appearance', icon: 'bi-palette' },
    { id: 'reading', label: 'Reading', icon: 'bi-book' },
    { id: 'controls', label: 'Controls', icon: 'bi-controller' },
    { id: 'websearch', label: 'Web search', icon: 'bi-globe2', needsLibrary: true },
    { id: 'sound', label: 'Sound', icon: 'bi-soundwave', needsLibrary: true },
    { id: 'updates', label: 'Updates', icon: 'bi-arrow-repeat' },
    { id: 'about', label: 'About', icon: 'bi-info-circle' }
];

function el(tag, className, html) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (html !== undefined) node.innerHTML = html;
    return node;
}

function row(title, help, ...controls) {
    const r = el('div', 'srow');
    const text = el('div', 'st');
    text.appendChild(el('b', '', title));
    if (help) text.appendChild(el('span', '', help));
    r.appendChild(text);
    const sc = el('div', 'sc');
    controls.filter(Boolean).forEach((c) => sc.appendChild(c));
    r.appendChild(sc);
    return r;
}

function group(title, ...children) {
    const g = el('div', 'sgroup');
    if (title) g.appendChild(el('h3', '', title));
    const rows = el('div', 'srows');
    children.filter(Boolean).forEach((c) => rows.appendChild(c));
    g.appendChild(rows);
    return g;
}

function note(text) {
    return el('p', 'snote', text);
}


// ---- Defaults for every song: notation, and the usual guitar ----
function makeNotationDefault() {
    let current = getDefaultGpNotationMode();
    const seg = el('div', 'hud-pill-group defaults-pills');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', 'Notation');
    [['Tab only', 'tab'], ['Tab and standard', 'scoreTab']].forEach(([label, val]) => {
        const b = el('button', 'btn btn-sm' + (val === current ? ' active' : ''));
        b.type = 'button';
        b.textContent = label;
        b.addEventListener('click', () => {
            current = val;
            setGpNotationMode(val);
            seg.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
        });
        seg.appendChild(b);
    });
    return seg;
}

// ---- Bar numbers on Guitar Pro scores ----
function makeChoice(label, options, current, onPick) {
    const seg = el('div', 'hud-pill-group defaults-pills');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', label);
    options.forEach(([text, val]) => {
        const b = el('button', 'btn btn-sm' + (val === current ? ' active' : ''));
        b.type = 'button';
        b.textContent = text;
        b.addEventListener('click', () => {
            onPick(val);
            seg.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
        });
        seg.appendChild(b);
    });
    return seg;
}

function makeBarNumberRows() {
    const rows = [
        row('Bar numbers', 'Which bars of a Guitar Pro tab are numbered. From file follows what the tab saved.',
            makeChoice('Bar numbers', [['Every bar', 'all'], ['First of each line', 'line'], ['Hidden', 'hidden'], ['From file', 'file']], getBarNumbers(), setBarNumbers)),
        row('Bar number color', 'Red, or a quieter gray.',
            makeChoice('Bar number color', [['Red', 'red'], ['Gray', 'gray']], getBarNumberColor(), setBarNumberColor))
    ];
    rows[0].querySelector('.defaults-pills').classList.add('bar-number-pills');
    return rows;
}

// ---- Neck preferences: one place for the fretboard dock and the reference library's chord diagrams ----
const LH_KEY = 'majestictab_fretboard_left_handed';
const FLIP_KEY = 'majestictab_fretboard_flip_strings';

function readFlag(key, defaultVal = false) {
    try {
        const v = localStorage.getItem(key);
        return v === null ? defaultVal : v === 'true';
    } catch (_) {
        return defaultVal;
    }
}

async function applyNeckFlag(kind, value) {
    try {
        const { fretboardController } = await import('../fretboard/fretboardController.js');
        if (kind === 'lh') fretboardController.setLeftHanded(value); else fretboardController.setFlipped(value);
    } catch (_) { /* the fretboard may not be loaded; the stored value is read the next time it opens */ }
    try {
        const ref = await import('../referenceLibrary.js');
        if (kind === 'lh') ref.setIsLeftHanded(value); else ref.setIsFlipped(value);
    } catch (_) {}
}

function makeLeftHandedRow() {
    const sw = el('input', 'form-check-input theme-switch');
    sw.type = 'checkbox';
    sw.checked = readFlag(LH_KEY, false);
    sw.setAttribute('aria-label', 'Left-handed guitar');
    sw.addEventListener('change', () => applyNeckFlag('lh', sw.checked));
    const wrap = el('div', 'form-check form-switch mb-0');
    wrap.appendChild(sw);
    return row('Left-handed guitar', 'Flips the fretboard and chord diagrams for a left-handed guitar.', wrap);
}

function makeStringingRow() {
    let flipped = readFlag(FLIP_KEY, false);
    const seg = el('div', 'hud-pill-group defaults-pills');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', 'Stringing');
    [['Standard', false], ['Upside down', true]].forEach(([label, val]) => {
        const b = el('button', 'btn btn-sm' + (val === flipped ? ' active' : ''));
        b.type = 'button';
        b.textContent = label;
        b.addEventListener('click', () => {
            flipped = val;
            seg.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
            applyNeckFlag('flip', val);
        });
        seg.appendChild(b);
    });
    return row('Stringing', 'Standard puts the high string on top, as in tab; upside down puts the low string on top.', seg);
}

function makeSwitchRow({ id, title, help, checked, onChange }) {
    const sw = el('input', 'form-check-input theme-switch');
    sw.type = 'checkbox';
    sw.id = id;
    sw.checked = checked;
    sw.setAttribute('aria-label', title);
    sw.addEventListener('change', () => onChange(sw.checked));
    const wrap = el('div', 'form-check form-switch mb-0');
    wrap.appendChild(sw);
    const r = row(title, help, wrap);
    r.style.cursor = 'pointer';
    r.addEventListener('click', (e) => {
        if (e.target !== sw) {
            sw.checked = !sw.checked;
            sw.dispatchEvent(new Event('change', { bubbles: true }));
        }
    });
    return r;
}

function makeTurnCountRow() {
    return makeSwitchRow({
        id: 'turnCountSwitch',
        title: 'Page turn countdown',
        help: 'In the vertical layout, count 3, 2, 1 with an arrow before the page turns while a Guitar Pro or text tab plays.',
        checked: getShowTurnCount(),
        onChange: setShowTurnCount
    });
}

function makeHideNoTabSongsRow() {
    return makeSwitchRow({
        id: 'hideNoTabSongsSwitch',
        title: 'Hide songs without tabs',
        help: 'Only show songs in the library that have at least one tab attached.',
        checked: isHideNoTabSongsEnabled(),
        onChange: (checked) => {
            setHideNoTabSongsEnabled(checked);
            window.dispatchEvent(new CustomEvent('library:refresh'));
        },
    });
}

function makeAutoSyncRow() {
    return makeSwitchRow({
        id: 'autoSyncSwitch',
        title: 'Auto-sync cloud storage',
        help: 'Keep your library synced in the background when a location is connected.',
        checked: isAutoSyncEnabled(),
        onChange: (checked) => {
            setAutoSyncEnabled(checked);
            if (checked) {
                triggerAutoSync({ force: true, reason: 'toggle' });
            } else {
                import('../syncUi.js').then((m) => m.refreshSyncStatus()).catch(() => {});
            }
        },
    });
}

function makeHybridSyncRow() {
    return makeSwitchRow({
        id: 'hybridSyncSwitch',
        title: 'Keep all files on device',
        help: 'Downloads every song in your library during sync. When off, pinned songs and setlists still stay on this device while other files stay in your sync location until opened.',
        checked: !isHybridSyncEnabled(),
        onChange: (checked) => {
            setHybridSyncEnabled(!checked);
            window.dispatchEvent(new CustomEvent('sync:hybridChanged', { detail: { enabled: !checked } }));
        },
    });
}

// Browsers only: keep a library in this browser (libraryHere.js). Off: files open directly and nothing is saved; a library saved here before stays
// in the browser's storage, hidden, and comes back when this is turned on. The app reloads so every screen starts with the new answer.
function makeBrowserLibraryRow() {
    return makeSwitchRow({
        id: 'browserLibrarySwitch',
        title: 'Library in this browser (preview)',
        help: 'Save songs, setlists and recordings in this browser. When off, files open without being saved, and a library saved here before is kept but hidden. MajesticTab reloads when you change this.',
        checked: isBrowserLibraryOn(),
        onChange: (checked) => { setBrowserLibraryOn(checked); setTimeout(() => globalThis.location.reload(), 300); },
    });
}

// Android only: the library folder in the Files app (androidLibraryFiles.js), read-only.
function makeAndroidLibraryFilesRow() {
    return makeSwitchRow({
        id: 'androidLibraryFilesSwitch',
        title: 'Show the library in the Files app',
        help: 'Lets you and other apps with file access browse and copy your library files. Nothing can be changed or deleted this way. Files kept in your sync location until opened are not shown.',
        checked: isAndroidLibraryFilesOn(),
        onChange: async (checked) => {
            const { libraryFolderRoot } = await import('../libraryLocation.js');
            setAndroidLibraryFilesOn(checked, await libraryFolderRoot().catch(() => null));
        },
    });
}

// The list of files and folders in the library that need a look.
function makeNeedsAttentionRow() {
    const btn = el('button', 'btn btn-sm srow-ghost srow-hit', 'Review');
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Review the folder library: needs attention');
    btn.addEventListener('click', async () => {
        const { getFolderLibrary } = await import('../folderLibraryPath.js');
        const lib = getFolderLibrary();
        if (!lib) { (await import('./toast.js')).showToast('Restart MajesticTab, then try again.', 'warning'); return; }
        const { openNeedsAttentionDialog } = await import('../pathFilesDialog.js');
        openNeedsAttentionDialog({ lib });
    });
    const r = row('Needs attention', 'Unfiled files, extra files and folders in the folder library that need a look. Nothing is deleted or moved until you confirm.', btn);
    r.classList.add('srow-task');
    return r;
}

function makeEvictLocalFilesRow() {
    const btn = el('button', 'btn btn-sm srow-ghost srow-hit', 'Remove');
    btn.type = 'button';
    btn.id = 'evictLocalFilesBtn';
    const r = row(' ', ' ', btn);
    r.classList.add('srow-task');
    const titleEl = r.querySelector('.st b');
    const helpEl = r.querySelector('.st span');
    let estimateSeq = 0;
    const syncRow = () => {
        const place = getSyncPlaceLabel();
        const title = `Remove local files already in ${place}`;
        if (titleEl) titleEl.textContent = title;
        btn.setAttribute('aria-label', title);
        const hidden = !isHybridSyncEnabled();
        r.hidden = hidden;
        if (helpEl) helpEl.textContent = `Frees space on this device while keeping your copies in ${place}.`;
        if (hidden || !helpEl) return;
        const seq = ++estimateSeq;
        estimateReclaimableForTarget().then(({ bytes }) => {
            if (seq !== estimateSeq || r.hidden) return;
            helpEl.textContent = bytes > 0
                ? `Frees ${formatBytes(bytes)} on this device while keeping your copies in ${place}.`
                : `No local files to remove; copies stay in ${place}.`;
        }).catch(() => {});
    };
    btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        btn.textContent = 'Removing...';
        try {
            await evictLocalFilesFromSettings();
        } finally {
            btn.disabled = false;
            btn.textContent = 'Remove';
            syncRow();
        }
    });
    window.addEventListener('sync:hybridChanged', syncRow);
    window.addEventListener(STATE_CHANGED_EVENT, syncRow);
    window.addEventListener('library:refresh', syncRow);
    syncRow();
    return r;
}

export function initSettingsPage() {
    const panel = $('fileMenu');
    const body = panel?.querySelector('.page-body');
    if (!panel || !body || panel.dataset.pageBuilt) return;
    panel.dataset.pageBuilt = '1';

    // ---- gather the controls from the static markup before it is replaced by the page ----
    const take = (id) => $(id);
    const instrumentGroup = take('instrumentModeGuitar')?.closest('.hud-pill-group');
    const finishGrid = take('themeModalGrid');
    const finishCurrent = take('finishCurrent');
    const swatch = take('drawerThemeSwatch');
    const themeName = take('drawerThemeName');
    const defaultsBtn = take('defaultsModalBtn');
    const syncBtn = take('syncDataBtn');
    const syncStatus = take('syncStatusLine');
    if (syncStatus) syncStatus.remove();
    const backupBtn = take('backupDataBtn');
    const restoreBtn = take('restoreDataBtn');
    const moreData = body.querySelector('.settings-advanced-details');
    const updates = take('updateSettingsCard');
    const quitBtn = take('menuQuitAppBtn');
    const aboutBtn = take('aboutModalBtn');
    const privacy = body.querySelector('a[href*="privacy"]');
    const support = body.querySelector('a[href*="issues"]');
    const clearCache = take('clearCacheBtn');
    const deleteAll = take('deleteAllDataBtn');

    // ---- build the page ----
    const shell = el('div', 'setshell settings-page');
    shell.dataset.pane = 'list';
    // The page's one h1, shown at the top like Tools
    const pageTitle = el('h1', 'set-title', 'Settings');
    shell.appendChild(pageTitle);
    const head = el('div', 'sethead');
    head.setAttribute('data-tauri-drag-region', '');
    const back = el('button', 'btn btn-sm setback');
    back.type = 'button';
    back.setAttribute('aria-label', 'Back to Settings');
    back.innerHTML = '<i class="bi-chevron-left" aria-hidden="true"></i> <span>Settings</span>';
    const sectionTitle = el('h2', 'sethead-section');
    sectionTitle.setAttribute('data-tauri-drag-region', '');
    head.appendChild(back);
    head.appendChild(sectionTitle);
    const wrap = el('div', 'setwrap');
    wrap.dataset.pane = 'list';
    const nav = el('nav', 'setnav');
    nav.setAttribute('aria-label', 'Settings sections');
    const page = el('div', 'setpage');
    const panes = {};
    SECTIONS.forEach((s) => {
        if (s.nativeOnly && !isNative()) return;
        if (s.needsLibrary && !libraryHere()) return;   // a browser without its library flag (libraryHere.js): no sync, data management, web search or SoundFonts
        const b = el('button', '', `<i class="${s.icon}" aria-hidden="true"></i><span>${s.label}</span><i class="bi-chevron-right chev" aria-hidden="true"></i>`);
        b.type = 'button';
        b.dataset.section = s.id;
        nav.appendChild(b);
        const p = el('section', 'setsec');
        p.dataset.section = s.id;
        p.hidden = true;
        page.appendChild(p);
        panes[s.id] = p;
    });

    // Player
    if (instrumentGroup) {
        instrumentGroup.classList.remove('w-100');
        instrumentGroup.querySelectorAll('i').forEach((ic) => ic.remove());
        panes.player.appendChild(group('Who is playing',
            row('Preferred instrument', 'Sets the instrument the app assumes.', instrumentGroup)));
    }
    panes.player.appendChild(group('Your instrument', makeLeftHandedRow(), makeStringingRow()));

    // Appearance
    if (finishGrid) {
        const sc = el('div', 'fin-ctl');
        if (swatch) sc.appendChild(swatch);
        if (themeName) sc.appendChild(themeName);
        finishCurrent?.remove();
        panes.appearance.appendChild(group('Theme', row('App theme', 'Pick the color theme for the app.', sc)));
        const g = el('div', 'sgroup');
        g.appendChild(finishGrid);
        panes.appearance.appendChild(g);
    }

    // Reading: how a new tab opens. The defaults modal's own rows live here now, so there is no second Settings
    if (defaultsBtn) {
        const defaultsModal = $('defaultsModal');
        const defaultRows = (title, sectionIndex, helps) => {
            const sec = defaultsModal?.querySelectorAll('.defaults-section')[sectionIndex];
            if (!sec) return null;
            const rows = [...sec.querySelectorAll('.defaults-row')].map((r, i) => {
                const label = r.querySelector('.defaults-row-label')?.textContent.trim() || '';
                const pills = r.querySelector('.defaults-pills');
                pills?.querySelectorAll('i').forEach((ic) => ic.remove());
                return row(label, helps[i] || '', pills);
            });
            return group(title, ...rows);
        };
        const viewGroup = defaultRows('A new tab opens as', 0, ['', '', '']);
        const stringGroup = defaultRows('Default strings', 1, [
            'Always show 6 strings, or 7 or 8 for extended range guitars. "From file" keeps what the tab was saved with.',
            'Always show 4 strings, or 5 or 6 for extended range basses.'
        ]);
        const notationRow = row('A new tab shows', 'Tab only, or tab with the standard staff above it. Change it for one song in View.', makeNotationDefault());
        if (viewGroup) {
            viewGroup.querySelector('.srows').appendChild(notationRow);
            panes.reading.appendChild(viewGroup);
        } else {
            panes.reading.appendChild(group('Notation', notationRow));
        }
        if (stringGroup) panes.player.appendChild(stringGroup);
        const soundGroup = defaultRows('Default sound', 2, [
            'What a song plays when it opens. Without that part it opens on full band, backing or your instrument alone, the first it has. A recording keeps the part you last chose.'
        ]);
        if (soundGroup) panes.player.appendChild(soundGroup);
        const resetBtn = $('defaultsResetBtn');
        if (resetBtn) {
            resetBtn.className = 'btn btn-sm srow-ghost';
            resetBtn.textContent = 'Reset';
            const resetRow = row('Reset these defaults', 'Back to Vertical for score and text, Page for PDF, default string counts from the file and full band (in Player).', resetBtn);
            const host = viewGroup?.querySelector('.srows');
            if (host) host.appendChild(resetRow); else panes.reading.appendChild(group('', resetRow));
        }
        defaultsBtn.remove();
        defaultsModal?.remove();
        panes.reading.appendChild(note('Size, paper and pages shown are in the reader’s View menu, next to the score.'));

        const makeMinBarsSelector = () => {
            let current = 4;
            try {
                const stored = parseInt(localStorage.getItem('majestictab.sectionMinBars'), 10);
                if ([1, 2, 4, 8].includes(stored)) current = stored;
            } catch (_) {}
            const seg = el('div', 'hud-pill-group defaults-pills');
            seg.setAttribute('role', 'radiogroup');
            seg.setAttribute('aria-label', 'Minimum section size');
            [1, 2, 4, 8].forEach(val => {
                const b = el('button', 'btn btn-sm' + (val === current ? ' active' : ''));
                b.type = 'button';
                b.textContent = `${val} ${val === 1 ? 'bar' : 'bars'}`;
                b.addEventListener('click', () => {
                    try { localStorage.setItem('majestictab.sectionMinBars', String(val)); } catch (_) {}
                    seg.querySelectorAll('button').forEach(btn => btn.classList.remove('active'));
                    b.classList.add('active');
                    window.dispatchEvent(new Event('resize'));
                });
                seg.appendChild(b);
            });
            return seg;
        };
        panes.reading.appendChild(group('Bar numbers', ...makeBarNumberRows()));
        panes.reading.appendChild(group('While playing', makeTurnCountRow()));
        panes.reading.appendChild(group('Song sections', row('Minimum section size', 'Shorter labeled sections are joined with adjacent parts.', makeMinBarsSelector())));
    }

    // Controls: the key, pedal and gamepad reference lives in the page, not in a popup
    const controlsRef = take('controllerHelpModal');
    if (controlsRef) {
        const g = el('div', 'sgroup');
        g.appendChild(el('h3', '', 'Keys, pedals and gamepad'));
        g.appendChild(el('p', 'snote', 'What each key, foot pedal or controller button does.'));
        g.appendChild(controlsRef);
        panes.controls.appendChild(g);
    }

    // Web search: the tab search providers (native clients only)
    if (panes.websearch) {
        initWebSearchSettings(panes.websearch);
    }

    // Sound
    const sfSection = $('soundFontSection');
    if (sfSection && panes.sound) {
        panes.sound.appendChild(sfSection);
    }

    // Cloud sync, and Data management (backup, upkeep). The Library switch lives in Appearance.
    // The data tasks are rows like every other setting. Choosing one opens it in place under its row, and only one
    // is open at a time. They are the same screens the old popup had.
    const taskRow = (tab, title, help, label, danger, name = title) => {
        const isSync = tab === 'sync';
        // The verb is the visible action; the button stretches over its row so the whole row is the target
        const btn = el('button', 'btn btn-sm srow-ghost srow-hit' + (danger ? ' is-danger' : ''), label);
        btn.type = 'button';
        if (isSync) btn.id = 'syncTaskBtn';
        btn.dataset.label = label;
        btn.setAttribute('aria-label', name);
        btn.setAttribute('aria-expanded', 'false');
        // The first open reads every stored tab once; start that as soon as the pointer is near
        const warm = () => import('../fileStore.js').then((m) => m.prewarmStoredFiles()).catch(() => {});
        btn.addEventListener('pointerenter', warm, { once: true });
        btn.addEventListener('focus', warm, { once: true });
        const slot = el('div', 'data-task-slot');
        slot.dataset.task = tab;
        slot.hidden = true;
        btn.addEventListener('click', async () => {
            if (isSync) {
                const sync = await import('../syncUi.js');
                return btn.getAttribute('aria-expanded') === 'true' ? sync.closeSyncModal() : sync.openSyncModal();
            }
            if (tab === 'tabsets') return (await import('../tabSetsUi.js')).toggleTabSetsTask(slot);
            if (tab === 'convert') return (await import('../conversionUi.js')).toggleConversionTask(slot);
            if (tab === 'libplace') return (await import('../libraryPlaceUi.js')).toggleLibraryPlaceTask(slot);
            if (tab === 'oldlib') return (await import('../oldLibraryRemovalUi.js')).toggleOldLibraryTask(slot);   // after a finished conversion only
            if (tab === 'oldlayout') return (await import('../oldLayoutRemovalUi.js')).toggleOldLayoutTask(slot);   // the old layout in the sync location
            const mod = await import('../backupRestore.js');
            if (btn.getAttribute('aria-expanded') === 'true') mod.closeBackupModal();
            else mod.openBackupModal(tab);
        });
        const r = row(title, help, btn);
        r.classList.add('srow-task');
        return [r, slot];
    };
    const taskGroup = (title, ...tasks) => {
        const g = group(title, ...tasks.flat());
        return g;
    };
    const syncTask = taskRow('sync', 'Sync with cloud storage', 'Keep this device and your backup location matching.', 'Not synced');
    if (libraryHere()) panes.appearance.appendChild(group('Library', makeHideNoTabSongsRow()));
    const historyBtn = el('button', 'btn btn-sm srow-ghost srow-hit', 'View');
    historyBtn.type = 'button';
    historyBtn.setAttribute('aria-label', 'View recent syncs');
    historyBtn.addEventListener('click', async () => (await import('../syncUi.js')).openSyncHistory());
    const historyRow = row('Recent syncs', 'What the last syncs sent, received, combined or removed. Kept on this device only.', historyBtn);
    historyRow.classList.add('srow-task');
    // Remove the old library from the sync location (oldLayoutRemovalUi.js): shown only when its preconditions hold
    const oldLayoutTask = taskRow('oldlayout', 'Remove the old library from your sync location', 'The library in its earlier layout, kept beside your library in folders. Devices with an older version of MajesticTab stop syncing until they\'re updated.', 'Remove', true, 'Remove the old library from your sync location');
    oldLayoutTask[0].hidden = true;
    if (panes.cloud && libraryHere()) {
        import('../oldLayoutRemovalUi.js').then(async (m) => { const st = await m.oldLayoutStatus(); if (st.ok) oldLayoutTask[0].hidden = false; }).catch(() => {});
    }
    if (panes.cloud) panes.cloud.appendChild(group('Cloud storage', ...syncTask, makeAutoSyncRow(), historyRow, makeHybridSyncRow(), makeEvictLocalFilesRow(), ...oldLayoutTask));
    if (!isApp()) panes.library?.appendChild(group('Library', makeBrowserLibraryRow()));
    if (androidLibraryFilesAvailable() && libraryHere()) panes.library?.appendChild(group('Library files', makeAndroidLibraryFilesRow()));
    // A browser without its library flag (libraryHere.js) has no Data management pane: nothing below is shown (the flag is set in localStorage)
    const libraryRows = libraryHere();
    // Storage first: what is on this device and what is in cloud storage
    if (libraryRows) panes.library?.appendChild(createStorageDiagram());
    // Convert this library: shown only until the conversion is done (an unfinished one, or an undo an earlier build started, still shows it)
    const convertTask = taskRow('convert', 'Convert this library', 'Copy your library from its earlier form into folders. Your earlier library is not changed.', 'Convert', false, 'Convert this library');
    convertTask[0].hidden = true;
    if (libraryRows) {
        (async () => {
            const { getFolderLibrary } = await import('../folderLibraryPath.js');
            const lib = getFolderLibrary();
            if (!lib?.enabled) { convertTask[0].hidden = false; return; }
            const ctx = await lib.conversionContext();
            const m = await (await import('../storage/libraryConversion.js')).conversionStatus(ctx.kv);
            if (m?.state !== 'done') convertTask[0].hidden = false;
        })().catch(() => { convertTask[0].hidden = false; });
    }
    if (libraryRows) panes.library?.appendChild(taskGroup('Back up and restore',
        ...[taskRow('backup', 'Create a backup', 'Save your library to one file you keep.', 'Create'),
            taskRow('restore', 'Restore from a backup', 'Bring a backup file back.', 'Restore'),
            ...convertTask,
            taskRow('libplace', 'Library folder', 'Where this device keeps your library, and moving it to another folder.', 'Open', false, 'Library folder')]));
    // Upkeep for the library in folders. The earlier library's repairs (duplicates, tab sets, missing files, orphaned files and the rest) are not
    // offered: they work on the library from before the conversion, which stays only as the source of a conversion
    const upkeep = taskGroup('Upkeep',
        ...[taskRow('reload', 'Reload library metadata', 'Refresh covers, durations and album details.', 'Reload'),
            makeNeedsAttentionRow()]);
    if (libraryRows) panes.library?.appendChild(upkeep);
    // Classical tab sits in Data management, above the Danger zone; renderClasstabPane fills it
    const classtabHost = el('div', 'classtab-host');
    panes.library?.appendChild(classtabHost);
    // Remove the old library (oldLibraryRemoval.js): shown only after a finished conversion
    const oldLibTask = taskRow('oldlib', 'Remove the old library', 'Frees the space your library took before it was converted.', 'Remove', true, 'Remove the old library');
    oldLibTask[0].hidden = true;
    if (libraryRows) {
        import('../oldLibraryRemoval.js').then(async (m) => {
            const { getFolderLibrary } = await import('../folderLibraryPath.js');
            if (!(await m.oldLibraryRemovable(getFolderLibrary()))) return;
            const used = await m.oldLibrarySize();
            const help = oldLibTask[0].querySelector('.st span');
            if (help) help.textContent = `Frees ${formatBytes(used.bytes)} your library took before it was converted.`;
            oldLibTask[0].hidden = false;
        }).catch(() => {});
    }
    const danger = taskGroup('Danger zone',
        ...[...oldLibTask, taskRow('cache', 'Clear cached data', 'Covers and downloads, kept only to load faster.', 'Clear', true),
            taskRow('delete', 'Delete all data', 'Removes your library, setlists and settings from this device.', 'Delete', true)]);
    danger.classList.add('danger');
    panes.library?.appendChild(danger);
    // keep the originals referenced so their ids stay unique if anything still looks them up
    void syncBtn; void moreData; void clearCache; void deleteAll; void backupBtn; void restoreBtn;

    // Classical tab (in Data management): what the downloaded archive takes up, updating it, who it comes from, and removing it.
    let classtabBusy = false;
    const renderClasstabPane = async () => {
        const { getCatalogRecord, removeArchive } = await import('../classtab/archive.js');
        const { formatUpdated } = await import('../classtab/catalog.js');
        const rec = await getCatalogRecord();
        const pane = classtabHost;
        pane.replaceChildren();
        const credit = async () => {
            const { CLASSTAB_HOME } = await import('../classtab/download.js');
            const open = el('button', 'btn btn-sm srow-ghost srow-hit', 'Open');
            open.type = 'button';
            open.setAttribute('aria-label', 'Open classtab.org');
            open.addEventListener('click', () => {
                const opener = window.__TAURI__?.opener;
                if (opener?.openUrl) opener.openUrl(CLASSTAB_HOME); else window.open(CLASSTAB_HOME, '_blank', 'noopener');
            });
            const r = row('Source', 'Tabs and MIDI files from classtab.org, a free archive of classical guitar tabs.', open);
            r.classList.add('srow-task');
            return r;
        };
        if (!rec) {
            pane.appendChild(group('Classical tab', row('No archive', 'Download the Classtab archive from the Classical tab browser in Tools.'), await credit()));
            return;
        }
        const mb = (rec.bytes / 1048576).toFixed(1);
        const upd = el('button', 'btn btn-sm srow-ghost srow-hit', 'Update');
        upd.type = 'button';
        upd.setAttribute('aria-label', 'Update archive');
        let updArmed = null;
        upd.addEventListener('click', async () => {
            if (classtabBusy) return;
            if (!updArmed) {
                upd.textContent = 'Press again to replace the library (your songs stay)';
                updArmed = setTimeout(() => { updArmed = null; upd.textContent = 'Update'; }, 4000);
                return;
            }
            clearTimeout(updArmed);
            updArmed = null;
            classtabBusy = true;
            upd.disabled = true;
            upd.textContent = 'Updating\u2026';
            const { showToast } = await import('./toast.js');
            try {
                const dl = await import('../classtab/download.js');
                const { installArchive } = await import('../classtab/archive.js');
                let bytes;
                if (dl.canDownloadArchive()) bytes = await dl.downloadArchive({});
                else {
                    const input = document.createElement('input');
                    input.type = 'file';
                    input.accept = '.zip,application/zip';
                    const f = await new Promise((resolve) => {
                        input.addEventListener('change', () => resolve(input.files?.[0] || null));
                        input.addEventListener('cancel', () => resolve(null));
                        input.click();
                    });
                    if (f) bytes = await dl.readLocalZip(f);
                }
                if (bytes) {
                    const res = await installArchive(bytes);
                    showToast(`Classical tab browser updated \u00b7 ${res.added} new, ${res.changed} changed`, 'success');
                }
            } catch (e) {
                if (e?.code !== 'cancelled') showToast(e?.message || "Couldn't update the archive.", 'warning');
            }
            classtabBusy = false;
            renderClasstabPane();
        });
        const btn = el('button', 'btn btn-sm srow-ghost srow-hit is-danger', 'Remove');
        btn.type = 'button';
        btn.setAttribute('aria-label', 'Remove archive');
        let armed = null;
        btn.addEventListener('click', async () => {
            if (!armed) {
                btn.textContent = 'Press again to remove';
                armed = setTimeout(() => { armed = null; btn.textContent = 'Remove'; }, 4000);
                return;
            }
            clearTimeout(armed);
            await removeArchive();
        });
        const removeRow = row('Remove archive', 'Deletes the downloaded archive. Songs you added to your library stay as they are.', btn);
        removeRow.classList.add('srow-task');
        pane.appendChild(group('Classical tab',
            row('Size on this device', `${mb} MB \u00b7 ${rec.counts.pieces.toLocaleString()} pieces by ${rec.counts.composers.toLocaleString()} composers`),
            row('Update archive', `Last updated ${formatUpdated(rec.updatedAt)}. Downloads the archive again. Your songs stay.`, upd),
            row('Backup', 'Not part of your backup. Download it again anytime. Songs you added to your library are backed up.'),
            await credit(),
            removeRow));
    };
    renderClasstabPane();
    import('../classtab/archive.js').then((m) => m.onArchiveChange(renderClasstabPane));

    // Updates: its own section above About. The card is kept as the container because updater.js shows it
    // (self-updating builds) or removes it (store builds); the section follows it.
    if (updates) {
        const channelGroup = updates.querySelector('.hud-pill-group');
        channelGroup?.classList.remove('w-100', 'mb-2');
        channelGroup?.querySelectorAll('label').forEach((l) => l.classList.remove('w-33'));
        const checkBtn = $('updateCheckBtn');
        const status = $('updateStatus');
        if (checkBtn) { checkBtn.className = 'btn btn-sm srow-ghost srow-hit'; checkBtn.textContent = 'Check'; checkBtn.setAttribute('aria-label', 'Check for updates'); }
        const checkRow = row('Check for updates', 'Look for a newer version now.', checkBtn);
        checkRow.classList.add('srow-task');
        if (status) { status.className = 'small text-white-50 mt-1'; checkRow.querySelector('.st').appendChild(status); }
        updates.className = '';
        updates.removeAttribute('style');
        updates.replaceChildren(group('App updates',
            row('Update channel', 'None turns automatic checks off. Canary gets early builds.', channelGroup),
            checkRow));
        panes.updates.appendChild(updates);
    }

    // About
    const abt = [];
    if (typeof window !== 'undefined' && !window.__TAURI__) {
        const dlBtn = el('a', 'btn btn-sm btn-theme-primary', 'Download');
        dlBtn.href = 'https://majestictab.zathu.net/#download';
        dlBtn.target = '_blank';
        dlBtn.rel = 'noopener noreferrer';
        abt.push(row('Desktop & mobile apps', 'Permanent offline storage and local Jam hosting.', dlBtn));
    }
    const guide = el('a', 'btn btn-sm btn-theme-outline', 'Read');
    guide.href = 'https://majestictab.zathu.net/guide/';
    guide.target = '_blank';
    guide.rel = 'noopener noreferrer';
    abt.push(row('User guide', 'How to use MajesticTab, step by step.', guide));
    if (privacy) { privacy.className = 'btn btn-sm btn-theme-outline'; privacy.textContent = 'Read'; abt.push(row('Privacy policy', 'What stays on your device.', privacy)); }
    if (support) { support.className = 'btn btn-sm btn-theme-outline'; support.textContent = 'Report'; abt.push(row('Support', 'Report a problem or ask for a feature.', support)); }
    if (quitBtn && canQuitApp()) {
        // Quitting is not destructive: a plain row at the end of the list, not a colored button or its own group
        quitBtn.className = 'btn btn-sm btn-theme-outline';
        quitBtn.textContent = 'Quit';
        abt.push(row('Quit', 'Close MajesticTab.', quitBtn));
    }
    $('fileMenuFooter')?.remove();
    const brand = el('div', 'about-brand', brandMarkSvg('about-mark') + '<span class="about-wordmark">Majestic<b>Tab</b></span>');
    panes.about.appendChild(brand);
    if (abt.length) {
        const aboutGroup = group('', ...abt);
        panes.about.appendChild(aboutGroup);
        // The version is the first row. Only the native apps carry build-info.js; the web build has no row.
        import('../build-info.js').then(async ({ default: info }) => {
            const { formatBuildVersion } = await import('../updater.js');
            const v = el('span', 'small text-white-50', formatBuildVersion(info));
            aboutGroup.querySelector('.srows')?.prepend(row('Version', '', v));
        }).catch(() => {});
    }
    const aboutModal = $('aboutModal');
    const aboutBody = aboutModal?.querySelector('.theme-modal-body');
    if (aboutBody) {
        const credBox = el('div', 'about-credits-box');
        credBox.appendChild(aboutBody);
        panes.about.appendChild(group('Credits and licences', credBox));
    }
    aboutBtn?.remove();
    aboutModal?.remove();

    // ---- put it together; the static markup is emptied of its controls and removed ----
    wrap.appendChild(nav);
    wrap.appendChild(page);
    shell.appendChild(head);
    shell.appendChild(wrap);
    // What is left of the markup it was taken from (the controls above now live in the rows)
    body.querySelectorAll(':scope > *').forEach((n) => n.remove());
    body.appendChild(shell);
    parking = body;

    // The Updates entry shows only while the update card is there and visible
    const updatesNav = nav.querySelector('button[data-section="updates"]');
    const syncUpdatesNav = () => { if (updatesNav) updatesNav.hidden = !updates || !updates.isConnected || updates.hidden; };
    syncUpdatesNav();
    if (updates) {
        const watch = new MutationObserver(syncUpdatesNav);
        watch.observe(updates, { attributes: true, attributeFilter: ['hidden'] });
        watch.observe(panes.updates, { childList: true });
    }

    function show(id, { focus = false } = {}) {
        if (!panes[id]) return;
        const sec = SECTIONS.find((s) => s.id === id);
        if (sec) sectionTitle.textContent = sec.label;
        nav.querySelectorAll('button').forEach((b) => b.setAttribute('aria-current', String(b.dataset.section === id)));
        Object.entries(panes).forEach(([k, p]) => { p.hidden = k !== id; });
        wrap.dataset.pane = 'page';
        shell.dataset.pane = 'page';
        wrap.dataset.section = id;
        shell.dataset.section = id;
        // The data screens count every stored tab; read them while the page is being looked at
        if (id === 'library') (window.requestIdleCallback || setTimeout)(() => import('../fileStore.js').then((m) => m.prewarmStoredFiles()).catch(() => {}));
        if (focus) page.scrollTop = 0;
    }
    nav.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-section]');
        if (b) show(b.dataset.section, { focus: true });
    });
    back.addEventListener('click', () => {
        wrap.dataset.pane = 'list';
        shell.dataset.pane = 'list';
    });
    // Wide: a section is always showing. Narrow: start on the list.
    const wide = () => window.matchMedia('(min-width: 900px)').matches;
    show(panes.cloud ? 'cloud' : panes.library ? 'library' : SECTIONS.find((sec) => panes[sec.id])?.id);
    if (!wide()) {
        wrap.dataset.pane = 'list';
        shell.dataset.pane = 'list';
    }
    window.matchMedia('(min-width: 900px)').addEventListener?.('change', (e) => {
        if (e.matches && wrap.dataset.pane === 'list') {
            wrap.dataset.pane = 'page';
            shell.dataset.pane = 'page';
        }
    });

    // Entering Settings on a narrow screen starts on the section list
    built = {
        shell,
        resetToList() {
            if (!wide()) {
                wrap.dataset.pane = 'list';
                shell.dataset.pane = 'list';
            }
        }
    };
}

// Settings is a library view (see libraryModal.js). The page is built once, because its controls keep their state and
// listeners; it is mounted into the library's content area while Settings is the destination and parked, hidden, in
// #fileMenu otherwise, where the rest of the app can still find its controls by id.
let built = null;
let parking = null;

/** Show the Settings page inside `container` (the library's content area). */
export function mountSettingsPage(container) {
    if (!built) return;
    const soundPane = built.shell?.querySelector('section[data-section="sound"]');
    const sf = document.getElementById('soundFontSection');
    if (soundPane && sf && !soundPane.contains(sf)) {
        soundPane.appendChild(sf);
    }
    built.resetToList();
    container.replaceChildren(built.shell);
}

/** Take the Settings page out of the library's content area, before that area is redrawn or emptied. */
export function parkSettingsPage() {
    if (!built || !parking || built.shell.parentElement === parking) return;
    parking.appendChild(built.shell);
}
