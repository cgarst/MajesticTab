// readerViewMenu.js
// The reader's View menu. Holds the options you change while playing: size, paper tone
// (Auto, Light, Dark, Theme) and the page layout. The controls live in the settings markup
// (#readerViewOptions) with their original ids so the modules that bind to them keep working;
// this file moves that block into the menu and handles open, close and placement.

import { markChanged } from './changedDot.js';
import { makeMenuFoot } from './menuFoot.js';
import { gamepadManager, READING_MODE_KEY } from './gamepadManager.js';
import { PHONE_READER_QUERY } from './viewModeUtils.js';
import { pathLibrary, pathScoreTabs } from '../folderLibraryPath.js';
import { isTabletop } from '../foldState.js';
import { showPanel, hidePanel, isShown, placePanel, outsideTapCloses } from './readerPanels.js';
import { initSoundSwitch } from './soundSwitch.js';
import { textState, setTextLayoutMode, setTextVersion, renderTextPage } from '../textProcessor/textHandler.js';
import { gpState, setGpLayoutMode, renderGPPage } from '../gpProcessor/gpHandler.js';
import { wireModal, closeModal } from '../gpProcessor/mixerPanel.js';
import { makeChoice } from './settingsPage.js';
import { getSongPref, setSongPref, setSongLayout, getViewSongType, getDefaultMinSectionBars, getDefaultLayout, getDefaultPageAdvance, VIEW_PREFS_EVENT } from './viewPrefs.js';
import { getDefaultGpDisplayScalePercentSetting, getDefaultGpDensity, getDefaultGpNotationMode } from '../gpProcessor/gpProcessor.js';
import { getSavedSheetMode } from '../themeEngine.js';
import { getDefaultShowScoreCursor } from './scoreCursor.js';
import { getDefaultTabTrackColors, setTabTrackColorsForSong } from './trackColors.js';
import { getDefaultLandscapeLayoutSetting } from './viewModeUtils.js';
import { getDefaultBarNumbers, getDefaultBarNumberColor, BAR_NUMBERS_EVENT } from './barNumbers.js';
import { getDefaultShowTurnCount } from './turnCount.js';
const $ = (id) => document.getElementById(id);

export function initReaderViewMenu() {
    initPhoneChrome();
    initSoundButton();
    initSoundSwitch();
    arrangeSongPanel();
    initPracticePanels();
    const toggleBtn = $('viewToggleBtn');
    const menu = $('viewMenu');
    const options = $('readerViewOptions');
    if (!toggleBtn || !menu || !options) return;

    arrangeViewOptions(options);
    menu.appendChild(options);
    // Defaults: Settings, Reading. Reset puts this song's choices back on them.
    const foot = makeMenuFoot({ section: 'reading', onDefaults: () => close(), onReset: () => resetViewToSettings() });
    options.appendChild(foot.el);
    initChangedDot(toggleBtn, foot);

    const isOpen = () => isShown(menu);

    const place = () => placePanel(menu, toggleBtn);

    function open() {
        options.querySelectorAll('.defaults-pills').forEach((seg) => seg.refresh?.());
        const countdown = options.querySelector('.view-countdown');
        if (countdown) countdown.hidden = getViewSongType() === 'pdf';
        showPanel(menu);
        place();
        toggleBtn.setAttribute('aria-expanded', 'true');
        window.refreshSlidingPills?.(menu, true);
    }

    function close() {
        if (!isOpen()) return;
        hidePanel(menu);
        toggleBtn.setAttribute('aria-expanded', 'false');
    }

    toggleBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (isOpen()) close(); else open();
    });
    document.addEventListener('pointerdown', (event) => {
        if (outsideTapCloses() && isOpen() && !menu.contains(event.target) && !toggleBtn.contains(event.target)) close();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && isOpen()) { close(); toggleBtn.focus(); }
    });
    window.addEventListener('resize', () => { if (isOpen()) place(); });
}


// ---- A dot on the View button, and on each setting in it, where this song differs from Settings, Reading ----
const SETTINGS_VALUES = {
    layout: () => getDefaultLayout(),
    size: getDefaultGpDisplayScalePercentSetting,
    density: getDefaultGpDensity,
    paper: getSavedSheetMode,
    notation: getDefaultGpNotationMode,
    cursor: getDefaultShowScoreCursor,
    trackColors: getDefaultTabTrackColors,
    landscape: getDefaultLandscapeLayoutSetting,
    pageTurn: getDefaultPageAdvance,
    barNumbers: getDefaultBarNumbers,
    barNumberColor: getDefaultBarNumberColor,
    turnCount: getDefaultShowTurnCount,
    minBars: getDefaultMinSectionBars,
};

// Compared now, not when chosen: Settings may have changed to the song's value since
const differs = (name) => getSongPref(name) !== undefined && getSongPref(name) !== SETTINGS_VALUES[name]();
const anyDiffers = () => Object.keys(SETTINGS_VALUES).some(differs);

/** Puts every option that differs back on its Settings value, through the option's own setter so the song is redrawn. */
async function resetViewToSettings() {
    const checkRadio = (name, value) => {
        const radio = [...document.querySelectorAll(`input[name="${name}"]`)].find((r) => r.value === String(value));
        if (!radio) return;
        radio.checked = true;
        radio.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const main = () => import('../main.js');
    const handler = () => import('../gpProcessor/gpHandler.js');
    const apply = {
        layout: (g) => { setSongLayout(g); showViewLayout(g); },
        size: async (g) => (await main()).applyGpSheetScale(g),
        density: async (g) => (await main()).applyGpDensity(g),
        paper: (g) => checkRadio('sheetModeRadio', g),
        notation: async (g) => (await handler()).applyGpNotationMode(g),
        cursor: (g) => checkRadio('scoreCursorRadio', g ? 'show' : 'hide'),
        trackColors: (g) => setTabTrackColorsForSong(g),
        landscape: (g) => checkRadio('landscapePageLayoutRadio', g),
        pageTurn: (g) => checkRadio('pageAdvanceRadio', g),
        barNumbers: (g) => { setSongPref('barNumbers', g, g); window.dispatchEvent(new Event(BAR_NUMBERS_EVENT)); },
        barNumberColor: (g) => { setSongPref('barNumberColor', g, g); window.dispatchEvent(new Event(BAR_NUMBERS_EVENT)); },
        turnCount: (g) => setSongPref('turnCount', g, g),
        minBars: (g) => { setSongPref('minBars', g, g); window.dispatchEvent(new Event('resize')); },
    };
    for (const name of Object.keys(SETTINGS_VALUES).filter(differs)) await apply[name]?.(SETTINGS_VALUES[name]());
    document.querySelectorAll('#viewMenu .defaults-pills').forEach((seg) => seg.refresh?.());
}

function initChangedDot(button, foot) {
    const sync = () => {
        button.classList.toggle('has-state', anyDiffers());
        foot?.setResetEnabled(anyDiffers());
        document.querySelectorAll('[data-view-pref]').forEach((label) => markChanged(label, differs(label.dataset.viewPref)));
    };
    window.addEventListener(VIEW_PREFS_EVENT, sync);
    // A change in Settings has no event of its own
    document.addEventListener('click', () => setTimeout(sync, 0), true);
    document.addEventListener('change', () => setTimeout(sync, 0), true);
    sync();
}


// ---- Sound: the labelled button opens the settings of the selected sound (Synth or Original).
// The two panels keep their own settings; this only chooses which one the word opens. The selection is made by pressing a
// source in the sections both panels show (soundSwitch.js).
function initSoundButton() {
    const btn = $('soundToggleBtn');
    const synthPanel = $('synthDropdownPanel');
    const originalPanel = $('ytDropdownPanel');
    const synthSwitch = $('mobileSynthToggleBtn');
    const originalSwitch = $('mobileYtToggleBtn');
    if (!btn || !synthPanel || !originalPanel) return;

    const visible = (el) => Boolean(el) && el.style.display !== 'none';
    const selected = () => {
        if (originalSwitch?.classList.contains('active-audio-mode')) return 'original';
        if (synthSwitch?.classList.contains('active-audio-mode')) return 'synth';
        return visible(synthSwitch) ? 'synth' : 'original';
    };

    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (btn.disabled) return;
        const original = selected() === 'original';
        const panel = original ? originalPanel : synthPanel;
        // Each panel opens and closes through its own button and close control (they also pause the other sound)
        if (isShown(panel)) $(original ? 'ytPanelCloseBtn' : 'synthPanelCloseBtn')?.click();
        else $(original ? 'ytToggleBtn' : 'synthToggleBtn')?.click();
    });

    // Like the other menus: a press outside or Escape closes it. The Synth | Original switch (in the panels) and the dock's Full band | Backing are left alone, since the first
    // swaps the panel to the other sound.
    const closeOpen = () => {
        if (isShown(synthPanel)) $('synthPanelCloseBtn')?.click();
        if (isShown(originalPanel)) $('ytPanelCloseBtn')?.click();
    };
    document.addEventListener('pointerdown', (e) => {
        if (!outsideTapCloses() || !(isShown(synthPanel) || isShown(originalPanel))) return;
        if (synthPanel.contains(e.target) || originalPanel.contains(e.target) || btn.contains(e.target) || e.target.closest('.dock-src')) return;
        closeOpen();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && (isShown(synthPanel) || isShown(originalPanel))) { closeOpen(); btn.focus(); }
    });

    const sync = () => {
        const available = visible(synthSwitch) || visible(originalSwitch);
        btn.disabled = !available;
        btn.title = available ? 'Sound: settings for the selected sound, Synth or Original' : 'Sound: nothing to play for this file';
        btn.setAttribute('aria-expanded', String(isShown(synthPanel) || isShown(originalPanel)));
    };
    const watch = (el, filter) => { if (el) new MutationObserver(sync).observe(el, { attributes: true, attributeFilter: filter }); };
    [synthSwitch, originalSwitch].forEach((el) => watch(el, ['style', 'class']));
    [synthPanel, originalPanel].forEach((el) => watch(el, ['style', 'class']));
    sync();
}

/** Draws the open song as 'page', 'continuous' (vertical) or 'horizontal'. */
export function showViewLayout(mode) {
    const pageRadio = $('pageModeRadio');
    const scrollRadio = $('continuousModeRadio');
    const isGp = document.body.classList.contains('gp-file-active');
    if (mode === 'page') {
        if (isGp) setGpLayoutMode('page');
        else setTextLayoutMode('page');
        pageRadio?.click();
        return;
    }
    const layoutMode = mode === 'horizontal' ? 'horizontal' : 'vertical';
    if (isGp) setGpLayoutMode(layoutMode);
    else setTextLayoutMode(layoutMode);
    if (!scrollRadio?.checked) {
        scrollRadio?.click();
        return;
    }
    // Already scrolling: the radio does not change, so draw it here
    const out = $('output');
    if (!out) return;
    if (isGp) renderGPPage(out, false, scrollRadio);
    else renderTextPage(out, false);
}

// The options that Settings, Reading also lists below the layout: here they change the open song only
function makeSongOptions() {
    const option = (title, className, choices, name, getGlobal, apply) => {
        const box = document.createElement('div');
        box.className = className;
        const label = document.createElement('label');
        label.className = 'form-label d-block mb-1 small text-white-50';
        label.textContent = title;
        label.dataset.viewPref = name;
        const seg = makeChoice(title, choices, () => getSongPref(name) ?? getGlobal(), (value) => {
            setSongPref(name, value, getGlobal());
            apply?.();
        });
        seg.classList.add('w-100');
        box.append(label, seg);
        return box;
    };
    const barsChanged = () => window.dispatchEvent(new Event(BAR_NUMBERS_EVENT));
    const bars = option('Bar numbers', 'view-gp-only', [['First of each line', 'line'], ['Every bar', 'all'], ['Hidden', 'hidden'], ['From file', 'file']],
        'barNumbers', getDefaultBarNumbers, barsChanged);
    bars.querySelector('.hud-pill-group').classList.add('bar-number-pills');
    return [
        bars,
        option('Bar number color', 'view-gp-only', [['Gray', 'gray'], ['Red', 'red']], 'barNumberColor', getDefaultBarNumberColor, barsChanged),
        option('Page turn countdown', 'view-countdown', [['On', true], ['Off', false]], 'turnCount', getDefaultShowTurnCount),
        option('Minimum section size', 'view-gp-only', [['1 bar', 1], ['2 bars', 2], ['4 bars', 4], ['8 bars', 8]], 'minBars', getDefaultMinSectionBars,
            () => window.dispatchEvent(new Event('resize'))),
    ];
}

// Tracks: which tracks are drawn (remembered for the song) and Color by track, in their own dialog like the Mixer.
// gpHandler shows the section only when the file has more than one; View's button follows it, so it is never a dead control.
function arrangeTracksModal() {
    const tracks = $('synthTrackVisibilitySection');
    const body = $('viewTracksBody');
    if (!tracks || !body) return null;
    const title = tracks.querySelector('label.form-label');
    title?.classList.add('invisible');   // the dialog's title says it; the row keeps Show all
    const colorLabel = tracks.querySelector('label[for="tabTrackColorSwitch"]');
    colorLabel?.setAttribute('title', 'Match the tab colors to the fretboard track colors');
    if (colorLabel) colorLabel.dataset.viewPref = 'trackColors';
    // Color by track sits above the list it colors
    const colorRow = tracks.querySelector('.form-check.form-switch');
    const list = $('synthTrackList');
    if (colorRow && list) { colorRow.classList.remove('mt-2'); colorRow.classList.add('mb-1'); list.before(colorRow); }
    tracks.classList.remove('mb-3');
    body.appendChild(tracks);

    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'viewTracksBtn';
    button.className = 'btn btn-sm view-window-btn w-100';
    button.textContent = 'Tracks';
    button.dataset.viewPref = 'trackColors';   // its dot leads to Color by track, in the dialog
    button.setAttribute('aria-haspopup', 'dialog');
    button.addEventListener('click', () => $('viewToggleBtn')?.click());   // View closes so the score shows behind the dialog
    const sync = () => {
        button.hidden = tracks.style.display === 'none';
        if (button.hidden && $('viewTracksModal').classList.contains('show')) closeModal('viewTracksModal');
    };
    new MutationObserver(sync).observe(tracks, { attributes: true, attributeFilter: ['style'] });
    sync();
    window.addEventListener('majestictab:file-loaded', () => {
        if ($('viewTracksModal').classList.contains('show')) closeModal('viewTracksModal');
    });
    queueMicrotask(() => wireModal('viewTracksModal', 'viewTracksBtn'));   // once the button is in the menu
    return button;
}

// The View menu reads: Layout, the screen buttons, Tracks (a dialog, only when the file has more than one track to show),
// Size, Note spacing, Paper, Notation, Cursor over notes, pages shown in landscape, page turn, bar numbers and their color, the page turn countdown,
// the minimum section size, then Defaults (Settings, Reading) and Reset. All but Tracks start from Settings and change this song only.
// The four original groups keep their controls and ids; this only reorders and relabels them.
function arrangeViewOptions(root) {
    const groups = Array.from(root.children).filter((el) => el.tagName === 'DIV');
    const find = (sel) => groups.find((g) => g.querySelector(sel));
    const paper = find('#drawerSheetModeAuto');
    const size = find('#gpSheetScale');
    const landscape = find('#landscapeLayoutDual');
    const advance = find('#pageAdvance1');

    const relabel = (group, text) => {
        const label = group?.querySelector('label.form-label');
        if (label) label.textContent = text;
    };
    relabel(paper, 'Paper');
    relabel(landscape, 'Pages shown in landscape');
    relabel(advance, 'Page turn');
    [landscape, advance].forEach((group) => group?.querySelectorAll('.btn-check + label').forEach((l) => {
        l.textContent = l.textContent.trim();
    }));
    paper?.querySelectorAll('.btn-check + label').forEach((l) => { l.textContent = l.textContent.trim(); });

    // Size: the label row carries the value
    if (size) {
        const label = size.querySelector('label.form-label');
        const value = $('gpSheetScaleValue');
        const scaleRow = size.querySelector('.d-flex.justify-content-between');
        if (label && value) {
            label.classList.add('view-size-label');
            label.textContent = 'Size';
            label.appendChild(value);
        }
        scaleRow?.remove();
    }

    // Which saved choice each label stands for, so it can show a dot (initChangedDot)
    const tag = (group, name) => { const label = group?.querySelector('label.form-label'); if (label) label.dataset.viewPref = name; };
    tag(paper, 'paper');
    tag(size, 'size');
    tag(landscape, 'landscape');
    tag(advance, 'pageTurn');

    // Layout proxies the Page / Scroll radios in the top bar (and Horizontal ribbon for staff text tabs)
    const layout = document.createElement('div');
    layout.innerHTML = '<label class="form-label d-block mb-1 small text-white-50" data-view-pref="layout">Layout</label>'
        + '<div class="hud-pill-group w-100" role="group" aria-label="Layout">'
        + '<button type="button" class="btn btn-sm flex-fill" data-layout="page">Page</button>'
        + '<button type="button" class="btn btn-sm flex-fill" data-layout="scroll">Vertical</button>'
        + '<button type="button" class="btn btn-sm flex-fill" data-layout="horizontal" hidden>Horizontal</button></div>';
    const pageRadio = $('pageModeRadio');
    const scrollRadio = $('continuousModeRadio');
    const pageBtn = layout.querySelector('[data-layout="page"]');
    const scrollBtn = layout.querySelector('[data-layout="scroll"]');
    const horizBtn = layout.querySelector('[data-layout="horizontal"]');
    const syncLayout = () => {
        const hasBars = document.body.classList.contains('txt-has-bars');
        const isGp = document.body.classList.contains('gp-file-active');
        const supportsHoriz = hasBars || isGp;
        const isPage = Boolean(pageRadio?.checked);
        const isHoriz = !isPage && ((hasBars && textState.layoutMode === 'horizontal') || (isGp && gpState.layoutMode === 'horizontal'));
        const isScroll = !isPage && !isHoriz && Boolean(scrollRadio?.checked);
        if (horizBtn) horizBtn.hidden = !supportsHoriz;
        pageBtn?.classList.toggle('active', isPage);
        scrollBtn?.classList.toggle('active', isScroll);
        horizBtn?.classList.toggle('active', isHoriz);
    };
    layout.addEventListener('click', (e) => {
        const b = e.target.closest('[data-layout]');
        if (!b) return;
        const mode = b.dataset.layout === 'scroll' ? 'continuous' : b.dataset.layout;
        setSongLayout(mode);
        showViewLayout(mode);
        setTimeout(() => {
            syncLayout();
            window.refreshSlidingPills?.(layout, true);
        }, 0);
    });
    [pageRadio, scrollRadio].forEach((r) => r?.addEventListener('change', syncLayout));
    new MutationObserver(syncLayout).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('click', () => setTimeout(syncLayout, 0), true);
    syncLayout();

    // Notation: tab only, or tab with the standard staff. A temporary override of the Settings default.
    const notation = $('scoreOptionsNotationStyleSection');
    if (notation) {
        const nl = notation.querySelector('label.form-label');
        if (nl) nl.textContent = 'Notation';
        notation.querySelectorAll('.btn-check + label i').forEach((i) => i.remove());
        notation.querySelectorAll('.btn-check + label').forEach((l) => {
            l.textContent = l.textContent.trim().replace('Tab Only', 'Tab only').replace('Tab + Standard', 'Tab and standard');
        });
    }

    // Window: fullscreen (hidden by main.js where the platform has its own) and Reading mode
    // Fullscreen, Reading mode and the TV are single buttons: one row, each named by its own label, under no heading
    const screenRow = $('screenRow');
    const cast = $('castPill');   // cast/castUi.js shows it only while a Guitar Pro tab is open
    if (cast) screenRow?.querySelector('.view-screen-pair')?.append(cast);
    $('readingToggleBtn')?.addEventListener('click', () => {
        $('viewToggleBtn')?.click();
        gamepadManager.toggleTopBar();
    });
    // Phones have the toggle in the bottom strip, so View does not repeat it
    $('readingCell')?.classList.add('desktop-only-control');

    const tracksButton = arrangeTracksModal();

    const density = $('gpDensitySection');
    const cursor = groups.find((g) => g.querySelector('#scoreCursorShow'));
    const songOptions = makeSongOptions();
    tag(density, 'density');
    tag(notation, 'notation');
    tag(cursor, 'cursor');
    // The buttons come before the first heading, so none of them reads as part of the section above it
    const order = [screenRow, tracksButton, layout, size, density, paper, notation, cursor, landscape, advance, ...songOptions].filter(Boolean);
    root.innerHTML = '';
    order.forEach((el) => root.appendChild(el));
}


// Tracks the dock and top bar heights (--dock-h, --dock-own-h, --strip-h, --topbar-h) that the panels and the phone chrome stop at.
function initPracticePanels() {
    const dock = $('mobilePlaybackDock');
    if (dock && 'ResizeObserver' in window) {
        // --dock-h is the whole stack above the bottom row (transport, plus the page strip on PDF and text tabs);
        // --dock-own-h and --strip-h are its two parts, which the phone chrome needs to hide them one by one.
        const strip = $('pageStrip');
        const syncDock = () => {
            const root = document.documentElement.style;
            const own = dock.offsetHeight;
            const stripH = strip && !strip.hidden && !strip.classList.contains('in-dock') ? strip.offsetHeight : 0;
            root.setProperty('--dock-own-h', `${own}px`);
            root.setProperty('--strip-h', `${stripH}px`);
            root.setProperty('--dock-h', `${own + stripH}px`);
        };
        window.addEventListener('resize', syncDock);
        const ro = new ResizeObserver(syncDock);
        ro.observe(dock);
        if (strip) ro.observe(strip);
        syncDock();
    }
    const bar = $('topBar');
    if (bar && 'ResizeObserver' in window) {
        new ResizeObserver(() => document.documentElement.style.setProperty('--topbar-h', `${bar.offsetHeight}px`)).observe(bar);
    }
}


// ---- Song menu (opens from the song's name): save and share, PDF options, section marks ----
// Moves the original controls into place (ids kept). Notation went to View and strings and tuning to Guitar.
function arrangeSongPanel() {
    const body = document.querySelector('#scoreOptionsDropdownPanel .synth-panel-body');
    const tracks = $('synthTrackVisibilitySection');
    if (!body || !tracks) return;

    const group = (id, title, ...nodes) => {
        const g = document.createElement('div');
        g.className = 'score-options-group';
        g.id = id;
        const t = document.createElement('div');
        t.className = 'score-options-group-title';
        t.textContent = title;
        g.append(t, ...nodes.filter(Boolean));
        return g;
    };

    // Hear: Full band, Guitars only, No guitars. It is a synth sound option, so it opens with the Synth button
    const hear = $('synthTrackModeContainer');
    const soundRow = $('soundFontModalBtn')?.closest('.mb-3');
    if (hear && soundRow) {
        const l = hear.querySelector('label.form-label');
        if (l) l.textContent = 'Hear';
        soundRow.before(hear);
    }

    // Find alternate tab: the same search as the library's "find tab" for this song, to try another version
    const altBtn = document.createElement('button');
    altBtn.type = 'button';
    altBtn.id = 'songFindAltTabBtn';
    altBtn.className = 'btn btn-sm song-row-btn';
    altBtn.innerHTML = '<span><b>Find alternate tab</b><small>Look for another tab of this song</small></span>';
    altBtn.addEventListener('click', async () => {
        const { playerState } = await import('../songState.js');
        const { artist, title } = playerState;
        if (!title) return;
        $('scoreOptionsPanelCloseBtn')?.click();
        const { getCurrentFile } = await import('../main.js');
        const songId = getCurrentFile()?.librarySongId;
        const known = new Set((pathLibrary(songId) ? pathScoreTabs(songId) : []).map((t) => t.id));
        const { openAddTabForSong, openLibraryTab } = await import('../libraryModal.js');
        const { isSongTabFinderOpen, closeSongTabFinder } = await import('../songTabFinder.js');
        await openAddTabForSong({ artist, title, librarySongId: songId });
        if (!songId || !pathLibrary(songId)) return;
        // A tab attached to this song opens in the player; closing the dialog without one leaves the current tab
        const onChanged = () => {
            const added = pathScoreTabs(songId).find((t) => !known.has(t.id));
            if (added) {
                window.removeEventListener('libraryDataChanged', onChanged);
                if (isSongTabFinderOpen()) closeSongTabFinder({ restoreFocus: false });
                if (getCurrentFile()?.librarySongId === songId) openLibraryTab(songId, added.id);
            } else if (!isSongTabFinderOpen()) {
                window.removeEventListener('libraryDataChanged', onChanged);
            }
        };
        window.addEventListener('libraryDataChanged', onChanged);
    });

    // Tab info: web source, file provider used, or unknown; plus tracked added date
    const srcBtn = document.createElement('a');
    srcBtn.id = 'songSourceUrlBtn';
    srcBtn.className = 'btn btn-sm song-row-btn';
    srcBtn.target = '_blank';
    srcBtn.rel = 'noopener noreferrer';

    // Videos that came with the tab (a Classtab piece lists some): links that open in the browser
    const vidBox = document.createElement('div');
    vidBox.id = 'songVideoLinks';
    vidBox.hidden = true;

    const providerNames = {
        'local': 'This Device',
        'web-search': 'Web Search',
        'tab-downloader': 'Web Search', // the id files were saved with before it was renamed
        'url': 'Web URL'
    };

    const formatAddedDate = (ts) => {
        if (!ts) return '';
        try {
            const d = new Date(ts);
            if (isNaN(d.getTime())) return '';
            return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
        } catch {
            return '';
        }
    };

    const escapeText = (str) => {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    };

    const updateSrcBtn = async () => {
        const { getCurrentFile } = await import('../main.js');
        const file = getCurrentFile();
        vidBox.replaceChildren();
        vidBox.hidden = true;
        if (!file) {
            srcBtn.hidden = true;
            return;
        }
        const { cleanVideoLinks } = await import('../videoLinks.js');
        const videos = cleanVideoLinks(file.videoLinks);
        for (const v of videos) {
            const a = document.createElement('a');
            a.className = 'btn btn-sm song-row-btn';
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.href = v.url;
            a.innerHTML = `<span><b>${videos.length > 1 && v.performer ? `Open video · ${escapeText(v.performer)}` : 'Open video'}</b><small>${escapeText(new URL(v.url).hostname.replace(/^www\./, ''))}</small></span>`;
            vidBox.appendChild(a);
        }
        vidBox.hidden = !videos.length;
        srcBtn.hidden = false;
        const addedStr = formatAddedDate(file.addedAt || file.lastModified);
        const addedMeta = addedStr ? ` · Added ${addedStr}` : '';

        if (file.sourceUrl || file.sourceWebsite) {
            const webSource = file.sourceWebsite || file.sourceUrl;
            const linkUrl = file.sourceUrl || (file.sourceWebsite === 'Classtab' ? 'https://www.classtab.org/' : '');
            if (linkUrl) {
                srcBtn.href = linkUrl;
                srcBtn.style.cursor = 'pointer';
            } else {
                srcBtn.removeAttribute('href');
                srcBtn.style.cursor = 'default';
            }
            srcBtn.innerHTML = `<span><b>Source website</b><small>${escapeText(webSource)}${addedMeta}</small></span>`;
        } else if (file.providerId) {
            srcBtn.removeAttribute('href');
            srcBtn.style.cursor = 'default';
            const pName = providerNames[file.providerId] || file.providerId;
            srcBtn.innerHTML = `<span><b>File provider</b><small>${escapeText(pName)}${addedMeta}</small></span>`;
        } else {
            srcBtn.removeAttribute('href');
            srcBtn.style.cursor = 'default';
            srcBtn.innerHTML = `<span><b>Source</b><small>Unknown${addedMeta}</small></span>`;
        }
    };
    document.addEventListener('scoreoptions:open', updateSrcBtn);

    // Tab version selector (shown when a text tab has multiple versions in the file)
    const verRow = document.createElement('div');
    verRow.id = 'songTabVersionRow';
    verRow.className = 'mb-2';
    verRow.hidden = true;
    const verLabel = document.createElement('label');
    verLabel.className = 'form-label small mb-1 fw-semibold text-muted';
    verLabel.textContent = 'Version';
    const verGroup = document.createElement('div');
    verGroup.id = 'songTabVersionGroup';
    verGroup.className = 'hud-pill-group w-100 txt-version-pills';
    verGroup.setAttribute('role', 'group');
    verGroup.setAttribute('aria-label', 'Tab version');
    verRow.append(verLabel, verGroup);

    const syncTabVersionRow = () => {
        const versions = textState.hasSystems && Array.isArray(textState.versions) ? textState.versions : [];
        if (versions.length <= 1) {
            verRow.hidden = true;
            verGroup.replaceChildren();
            return;
        }
        verRow.hidden = false;
        verGroup.replaceChildren();
        versions.forEach((v) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `btn btn-sm${v === textState.activeVersion ? ' active' : ''}`;
            btn.style.flex = '1';
            btn.dataset.tabVersion = String(v);
            btn.textContent = `Version ${v}`;
            btn.addEventListener('click', () => {
                setTextVersion(v);
                syncTabVersionRow();
                window.refreshSlidingPills?.(verGroup, false);
            });
            verGroup.appendChild(btn);
        });
        window.refreshSlidingPills?.(verGroup, true);
    };
    document.addEventListener('scoreoptions:open', syncTabVersionRow);
    window.addEventListener('majestictab:file-loaded', syncTabVersionRow);
    window.addEventListener('majestictab:txt-version-changed', syncTabVersionRow);

    // Scores/tabs of this song (or open .mpak bundle): dropdown selector including and indicating the current score.
    // Hidden when the open score has no siblings.
    const otherTabs = document.createElement('div');
    otherTabs.id = 'songOtherTabsList';
    otherTabs.className = 'mb-2';
    otherTabs.hidden = true;
    const scoreLabel = document.createElement('label');
    scoreLabel.className = 'form-label small mb-1 fw-semibold text-muted';
    scoreLabel.htmlFor = 'songScoreSelect';
    scoreLabel.textContent = 'Score';
    const scoreSelect = document.createElement('select');
    scoreSelect.id = 'songScoreSelect';
    scoreSelect.className = 'form-select form-select-sm';
    scoreSelect.setAttribute('aria-label', 'Score');
    otherTabs.append(scoreLabel, scoreSelect);

    let activeScoreSwitch = null;
    scoreSelect.addEventListener('change', () => {
        activeScoreSwitch?.(scoreSelect.value);
    });

    let scoreSyncSeq = 0;
    const syncOtherTabs = async () => {
        const mySeq = ++scoreSyncSeq;
        try {
            const { getCurrentFile } = await import('../main.js');
            if (mySeq !== scoreSyncSeq) return;
            const file = getCurrentFile();
            let tabs = [];
            let song = null;
            const pathTabs = pathLibrary(file?.librarySongId) ? pathScoreTabs(file.librarySongId) : null;   // folder library only: the merged view's scores
            if (pathTabs) {
                song = { id: file.librarySongId };
                tabs = pathTabs;
            }
            scoreSelect.replaceChildren();
            activeScoreSwitch = null;

            if (!tabs.length && file?.mpakStandalone) {
                // A pack opened from a file: its scores, not anything from the library
                const { packScoresOf, openPackScore } = await import('../mpak.js');
                if (mySeq !== scoreSyncSeq) return;
                const scores = packScoresOf(file);
                otherTabs.hidden = scores.length <= 1;
                if (scores.length <= 1) return;
                let currentId = '';
                const optionOfScore = (sc) => {
                    const opt = document.createElement('option');
                    opt.value = sc.id;
                    opt.textContent = sc.detail ? `${sc.name || 'Score'} \u00b7 ${sc.detail}` : (sc.name || 'Score');
                    if (sc.current) {
                        opt.selected = true;
                        opt.dataset.current = 'true';
                        currentId = sc.id;
                    }
                    return opt;
                };
                // The scores of one origin are a set (src/tabSets.js), listed together under its name as the library lists them
                const { linkSets } = await import('../tabSets.js');
                if (mySeq !== scoreSyncSeq) return;
                const variantOf = linkSets(scores.map((sc) => ({ id: sc.id, origin: sc.origin })));
                const variantsOfHead = new Map();
                for (const [id, headId] of variantOf) {
                    if (!variantsOfHead.has(headId)) variantsOfHead.set(headId, []);
                    variantsOfHead.get(headId).push(scores.find((sc) => sc.id === id));
                }
                for (const sc of scores) {
                    if (variantOf.has(sc.id)) continue;
                    const members = variantsOfHead.get(sc.id);
                    if (!members?.length) { scoreSelect.appendChild(optionOfScore(sc)); continue; }
                    const g = document.createElement('optgroup');
                    g.label = sc.origin;
                    for (const m of [sc, ...members]) g.appendChild(optionOfScore(m));
                    scoreSelect.appendChild(g);
                }
                if (currentId) scoreSelect.value = currentId;
                activeScoreSwitch = (id) => {
                    if (!id || id === currentId) return;
                    $('scoreOptionsPanelCloseBtn')?.click();
                    openPackScore(file, id);
                };
                return;
            }

            otherTabs.hidden = tabs.length <= 1;
            if (tabs.length <= 1) return;
            const { visibleTuningLabel } = await import('../utils/tuningUtils.js');
            if (mySeq !== scoreSyncSeq) return;
            let currentTabId = '';
            const optionFor = (t) => {
                const opt = document.createElement('option');
                opt.value = t.id;
                const pages = (t.startPage && t.endPage) ? `Pages ${t.startPage}\u2013${t.endPage}` : '';
                const tuning = t.tuning && typeof visibleTuningLabel === 'function' ? visibleTuningLabel(song, t.tuning) : '';
                const detail = [tuning, pages].filter(Boolean).join(' \u00b7 ');
                opt.textContent = detail ? `${t.name || 'Tab'} \u00b7 ${detail}` : (t.name || 'Tab');
                if (t.id === file.tabId) {
                    opt.selected = true;
                    opt.dataset.current = 'true';
                    currentTabId = t.id;
                }
                return opt;
            };
            // The tabs of a set (src/tabSets.js) sit together under the name of their origin; the others stand alone
            const { resolveSets } = await import('../tabSets.js');
            if (mySeq !== scoreSyncSeq) return;
            const { heads, variantsOf } = resolveSets(tabs);
            const groupNames = new Map();
            for (const head of heads) {
                const members = variantsOf.get(head.id) || [];
                if (!members.length) { scoreSelect.appendChild(optionFor(head)); continue; }
                const base = head.origin || 'Set';
                const n = (groupNames.get(base) || 0) + 1;
                groupNames.set(base, n);
                const g = document.createElement('optgroup');
                g.label = n > 1 ? `${base} ${n}` : base;
                for (const t of [head, ...members]) g.appendChild(optionFor(t));
                scoreSelect.appendChild(g);
            }
            if (currentTabId) scoreSelect.value = currentTabId;
            activeScoreSwitch = async (tabId) => {
                if (!tabId || tabId === currentTabId) return;
                $('scoreOptionsPanelCloseBtn')?.click();
                const { openLibraryTab } = await import('../libraryModal.js');
                openLibraryTab(song.id, tabId);
            };
        } catch {
            if (mySeq === scoreSyncSeq) otherTabs.hidden = true;
        }
    };
    document.addEventListener('scoreoptions:open', syncOtherTabs);
    window.addEventListener('majestictab:file-loaded', syncOtherTabs);
    window.addEventListener('libraryDataChanged', syncOtherTabs);

    const altGroup = group('scoreOptionsAltTabGroup', 'Tabs', verRow, otherTabs, altBtn, srcBtn, vidBox);

    const pdf = $('scoreOptionsPdfSection');
    const save = $('scoreOptionsSaveGroup');
    const manageBtn = $('manageSongFilesBtn');
    if (manageBtn) {
        const refreshManageBtn = async () => {
            const { getCurrentFile } = await import('../main.js');
            const { getFolderLibrary } = await import('../folderLibraryPath.js');
            const file = getCurrentFile();
            const lib = getFolderLibrary();
            manageBtn.style.display = (file?.librarySongId && lib?.enabled && lib.manage(file.librarySongId)) ? '' : 'none';
        };
        document.addEventListener('scoreoptions:open', refreshManageBtn);
        manageBtn.addEventListener('click', async () => {
            const { getCurrentFile } = await import('../main.js');
            const songId = getCurrentFile()?.librarySongId;
            if (!songId) return;
            $('scoreOptionsPanelCloseBtn')?.click();
            const [
                { openPathFilesDialog },
                { AUDIO_FILES_CHANGED_EVENT },
                { SYNC_CHANGED_EVENT },
                { VIDEO_LIST_CHANGED_EVENT },
            ] = await Promise.all([
                import('../pathFilesDialog.js'),
                import('../audioSync/audioBackup.js'),
                import('../audioSync/syncStore.js'),
                import('../soundPlayer.js'),
            ]);
            openPathFilesDialog(songId, {
                onChanged: async () => {
                    const current = getCurrentFile();
                    if (current?.librarySongId === songId) {
                        const tabs = pathScoreTabs(songId);
                        const stillHere = !current.tabId || tabs.some((t) => t.id === current.tabId);
                        if (!stillHere) {
                            if (tabs.length > 0) {
                                const { openLibraryPath } = await import('../fileProviders.js');
                                await openLibraryPath(songId, null);
                            } else {
                                $('topBarBackToLibraryBtn')?.click();
                            }
                        }
                    }
                    window.dispatchEvent(new CustomEvent(AUDIO_FILES_CHANGED_EVENT));
                    window.dispatchEvent(new CustomEvent(VIDEO_LIST_CHANGED_EVENT));
                    window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
                    window.dispatchEvent(new CustomEvent('libraryDataChanged'));
                },
            });
        });
    }
    // Notation and tracks leave this panel for View, strings and tuning for Guitar; each claims its own. Until they do (they initialise after
    // this), park them in the DOM so they stay reachable by id.
    const parking = document.createElement('div');
    parking.id = 'songPanelParking';
    parking.hidden = true;
    ['scoreOptionsNotationStyleSection', 'scoreOptionsStringCountSection', 'scoreOptionsAdaptSection', 'synthTrackVisibilitySection'].forEach((id) => { const n = $(id); if (n) parking.appendChild(n); });
    document.body.appendChild(parking);
    body.replaceChildren(...[save, altGroup, pdf].filter(Boolean));
}


// ---- Phone: the top (back, song name, the four words) never moves on its own ----
// Only Reading mode hides it. No scroll, timer, tap zone or playback event does.
function initPhoneChrome() {
    const output = $('output');
    if (!output) return;
    const body = document.body;
    const narrow = () => window.matchMedia(PHONE_READER_QUERY).matches;
    // body.phone-reader switches on the phone layout in design.css (the same query as isPhoneReader)
    const mq = window.matchMedia(PHONE_READER_QUERY);
    const syncPhoneClass = () => {
        document.body.classList.toggle('phone-reader', mq.matches || isTabletop());
    };
    // Portrait phone: the four words live in the bottom row, outside the (transformed) top bar
    const portraitMq = window.matchMedia('(max-width: 640px)');
    const placeTabs = () => {
        const zone = $('topFlexZone');
        if (!zone) return;
        if (portraitMq.matches || isTabletop()) { if (zone.parentNode !== document.body) document.body.appendChild(zone); }
        else if (zone.parentNode === document.body) $('rightSection')?.insertBefore(zone, $('navButtons'));
    };
    syncPhoneClass();
    placeTabs();
    mq.addEventListener?.('change', () => { syncPhoneClass(); placeTabs(); });
    portraitMq.addEventListener?.('change', placeTabs);
    // An iPhone Duo folded with the crease across uses the same chrome, Reading mode included
    window.addEventListener('foldchange', () => {
        syncPhoneClass();
        placeTabs();
    });

    // The first render of a file is sized before the bars have settled, so a PDF page sat 9px under the top row
    // until something resized the window: refit once the file has drawn
    window.addEventListener('majestictab:file-loaded', () => {
        if (!body.classList.contains('phone-reader')) return;
        for (const ms of [300, 1000]) setTimeout(() => window.dispatchEvent(new Event('resize')), ms);
    });

    // Restore Reading mode on phones (silently: the score has not loaded yet, so there is nothing to refit)
    try { if (narrow() && localStorage.getItem(READING_MODE_KEY) === '1') gamepadManager.toggleTopBar(true, { silent: true }); } catch { /* storage blocked */ }

    $('readingDockBtn')?.addEventListener('click', () => gamepadManager.toggleTopBar());
}
