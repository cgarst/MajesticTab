// settingsPage.js
// Settings as a page: a title, a section list (Data management, Player, Appearance, Reading, Controls, Sound,
// About) and grouped rows (title, one line of help, the control). The controls are the ones already in the
// settings markup, moved into rows, so their ids and handlers keep working. Things you change while playing
// (size, paper, pages) live in the reader's View menu, not here. Notation and the tuning are defaults here; the
// reader's View and Guitar panels override them for the song that is open.

import { getDefaultGpNotationMode, setGpNotationMode, getDefaultGpDisplayScalePercentSetting, getDefaultGpDisplayScalePercent, getDefaultGpDensity } from '../gpProcessor/gpProcessor.js';
import { getDefaultMinSectionBars, setDefaultMinSectionBars, getDefaultPageAdvance, setDefaultPageAdvance } from './viewPrefs.js';
import { addOtherTuningField, OTHER_TUNING } from './otherTuning.js';
import { getDefaultTuning, setDefaultTuning, shownStringCounts, tuningChoices, tuningId } from './tuningUtils.js';
import { getDefaultLandscapeLayoutSetting } from './viewModeUtils.js';
import { getDefaultSheetMode, setSheetMode } from '../themeEngine.js';
import { setDefaultShowScoreCursor } from './scoreCursor.js';
import { brandMarkSvg } from '../brandMark.js';
import { getDefaultShowTurnCount, setShowTurnCount } from './turnCount.js';
import { getDefaultBarNumbers, setBarNumbers, getDefaultBarNumberColor, setBarNumberColor } from './barNumbers.js';
import { getDefaultTabTrackColors, setDefaultTabTrackColors } from './trackColors.js';
import { canQuitApp } from './quitApp.js';
import { shareAppLog, sharesLog } from './appLogShare.js';
import { isNative } from '../webSearch.js';
import { initWebSearchSettings } from './webSearchSettings.js';
import { canWatch, watchSetting, setWatchSetting, enableWatch } from '../downloadsWatch.js';
import { formatBytes } from '../backupRestore.js';
import { createStorageDiagram } from './storageUsage.js';
import { libraryHere, isWebRemote } from '../libraryHere.js';
import { MB_INSTANCE_KEY, ART_INSTANCE_KEY, cleanInstanceAddress, getInstance, setInstance } from '../instances.js';
import { webHostAvailable, webHostOn, setWebHost, webHostStatus, webHostAllowsChanges, setWebHostChanges, webHostAllowsHttp, setWebHostHttp, webHostRequiresCode, setWebHostCode, removeWebDevice, onWebHostChange } from '../webHost.js';
import { backgroundAvailable, inMenuBar, keepRunningOn, setKeepRunning, openAtLogin, setOpenAtLogin } from '../desktopBackground.js';
import { androidLibraryFilesAvailable, isAndroidLibraryFilesOn, setAndroidLibraryFilesOn } from '../androidLibraryFiles.js';
import { openFileInput } from './iosPick.js';

const $ = (id) => document.getElementById(id);

// Reading's controls show what is saved: each is redrawn when the page is mounted again (a restore, a reset)
const refreshers = [];
const refreshReading = () => refreshers.forEach((refresh) => refresh());
const save = (key, value) => { try { localStorage.setItem(key, value); } catch (_) { /* optional */ } };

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
    { id: 'library', label: 'Data management', icon: 'bi-collection', needsLibrary: true },
    { id: 'player', label: 'Player', icon: 'bi-person' },
    { id: 'appearance', label: 'Appearance', icon: 'bi-palette' },
    { id: 'reading', label: 'Reading', icon: 'bi-book' },
    { id: 'sound', label: 'Sound', icon: 'bi-soundwave', needsLibrary: true },
    { id: 'controls', label: 'Controls', icon: 'bi-controller' },
    { id: 'websearch', label: 'Web search', icon: 'bi-globe2', needsLibrary: true },
    { id: 'webaccess', label: 'Remote access', icon: 'bi-phone', desktopOnly: true },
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


/** An instance address field: empty means the public instance, named by the placeholder. */
function makeInstanceRow(key, title, help, publicHost) {
    const input = el('input', 'form-control form-control-sm');
    Object.assign(input, { type: 'text', inputMode: 'url', placeholder: publicHost, spellcheck: false, autocomplete: 'off' });
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('autocorrect', 'off');
    input.setAttribute('aria-label', title);
    input.value = getInstance(key);
    refreshers.push(() => { input.value = getInstance(key); });
    input.addEventListener('change', async () => {
        const address = cleanInstanceAddress(input.value);
        if (address === null) {
            (await import('./toast.js')).showToast('Enter a web address, such as a host name and port.', 'warning');
            input.value = getInstance(key);
            return;
        }
        setInstance(key, address);
        input.value = getInstance(key);
        const { forgetInstanceAnswers } = await import('../musicbrainz.js');
        await forgetInstanceAnswers();
    });
    return row(title, help, input);
}

/** The separation model in use, with a way to give another; nothing where this build cannot split. */
async function fillModelGroup(host) {
    const [{ splitStatus, useDefaultModel }, { chooseModel, MODEL_GUIDE }] = await Promise.all([
        import('../audioSync/stemSplit.js'), import('../audioSync/chooseModel.js'),
    ]);
    const info = await splitStatus({ fresh: true });
    if (!info) return;
    const button = (label, onClick) => {
        const b = el('button', 'btn btn-sm srow-ghost', label);
        b.type = 'button';
        b.addEventListener('click', () => onClick(b));
        return b;
    };
    const redraw = () => fillModelGroup(host);
    const choose = button('Choose file', (b) => chooseModel({
        onBusy: (busy) => { b.disabled = busy; b.textContent = busy ? 'Checking' : 'Choose file'; },
        onDone: redraw,
    }));
    const back = info.customModel && button('Use the default', async () => {
        try {
            await useDefaultModel();
        } catch (e) {
            (await import('./toast.js')).showToast(String(e?.message || e), 'warning');
        }
        redraw();
    });
    const r = row('Stem separation model', 'Accepts Demucs htdemucs_6s as an ONNX file.', back, choose);
    const help = r.querySelector('.st span');
    const link = el('a', '', 'How to get one');
    Object.assign(link, { href: MODEL_GUIDE, target: '_blank', rel: 'noopener noreferrer' });
    if (info.customModel) help.textContent = `Using your file: ${info.customModel}.`;
    help.append(' ', link);
    host.replaceChildren(group('Stem separation', r));
}

/** A row of choices. `current` reads the value shown; the returned element's refresh() reads it again. */
export function makeChoice(label, options, current, onPick) {
    const seg = el('div', 'hud-pill-group defaults-pills');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', label);
    const buttons = options.map(([text, val]) => {
        const b = el('button', 'btn btn-sm');
        b.type = 'button';
        b.textContent = text;
        b.addEventListener('click', () => {
            onPick(val);
            seg.refresh();
        });
        seg.appendChild(b);
        return [b, val];
    });
    seg.refresh = () => {
        const value = current();
        buttons.forEach(([b, val]) => b.classList.toggle('active', val === value));
    };
    seg.refresh();
    return seg;
}

/** makeChoice for a saved default. */
function makeDefault(label, options, current, onPick) {
    const seg = makeChoice(label, options, current, onPick);
    refreshers.push(seg.refresh);
    return seg;
}

// ---- Defaults for every song: notation ----
const makeNotationDefault = () => makeDefault('Notation', [['Tab only', 'tab'], ['Tab and standard', 'scoreTab']], getDefaultGpNotationMode, setGpNotationMode);

function makeTuningDefault(mode) {
    const select = el('select', 'form-select form-select-sm');
    select.setAttribute('aria-label', mode === 'bass' ? 'Default bass tuning' : 'Default guitar tuning');
    const wrap = el('div', 'settings-tuning');
    wrap.append(select);
    const save = (value) => { setDefaultTuning(value, mode); refresh(); };
    const other = addOtherTuningField(select, { getMode: () => mode, onSet: save });
    const add = (value, label) => select.add(new Option(label, value));
    const refresh = () => {
        const current = getDefaultTuning(mode);
        select.replaceChildren();
        add('native', 'As written');
        shownStringCounts(mode).forEach((n) => add(n, `As written, ${n} strings`));
        tuningChoices(mode, current).forEach((t) => add(tuningId(t), t.name));
        add(OTHER_TUNING, 'Other tuning');
        select.value = current;
        other.close();
    };
    select.addEventListener('change', () => (select.value === OTHER_TUNING ? other.open() : save(select.value)));
    refresh();
    refreshers.push(refresh);
    return wrap;
}

// ---- Size, spacing and pages ----
function makeSizeDefault() {
    const range = el('input', 'form-range');
    Object.assign(range, { type: 'range', min: 50, max: 150, step: 5 });
    range.setAttribute('aria-label', 'Size');
    const value = el('span', 'small tnum');
    const refresh = () => {
        range.value = String(getDefaultGpDisplayScalePercentSetting());
        value.textContent = `${range.value}%`;
    };
    range.addEventListener('input', () => { save('gpSheetScale', range.value); value.textContent = `${range.value}%`; });
    refresh();
    refreshers.push(refresh);
    const wrap = el('div', 'd-flex align-items-center gap-2 settings-size');
    wrap.append(range, value);
    return wrap;
}

function makePaperRow() {
    return row('Paper', 'The color of the page under the notation.',
        makeDefault('Paper', [['Auto', 'auto'], ['Light', 'light'], ['Dark', 'dark'], ['Theme', 'theme']], getDefaultSheetMode, setSheetMode));
}

function makePageRows() {
    return [
        row('Size', 'How large the tab is drawn.', makeSizeDefault()),
        row('Note spacing', 'How closely a Guitar Pro tab packs its notes.',
            makeDefault('Note spacing', [['Auto', 'auto'], ['Tight', 'tight'], ['Compact', 'compact'], ['Normal', 'normal'], ['Roomy', 'roomy']],
                getDefaultGpDensity, (v) => save('gpNoteDensity', v))),
        row('Pages shown in landscape', '',
            makeDefault('Pages shown in landscape', [['As many as fit', 'dual'], ['One page', 'single']],
                getDefaultLandscapeLayoutSetting, (v) => save('landscapePageLayout', v))),
        row('Page turn', 'How far a turn moves when more than one page shows.',
            makeDefault('Page turn', [['One page', '1'], ['Whole view', '2']], getDefaultPageAdvance, setDefaultPageAdvance)),
    ];
}

// ---- Bar numbers on Guitar Pro scores ----
function makeBarNumberRows() {
    const rows = [
        row('Bar numbers', 'Which bars of a Guitar Pro tab are numbered. From file follows what the tab saved.',
            makeDefault('Bar numbers', [['First of each line', 'line'], ['Every bar', 'all'], ['Hidden', 'hidden'], ['From file', 'file']], getDefaultBarNumbers, setBarNumbers)),
        row('Bar number color', 'Gray, or a louder red.',
            makeDefault('Bar number color', [['Gray', 'gray'], ['Red', 'red']], getDefaultBarNumberColor, setBarNumberColor))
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

/** Whether a search in the browser is followed into Downloads (downloadsWatch.js). Turning it on asks the system first. */
function makeDownloadsRow() {
    return makeSwitchRow({
        id: 'downloadsWatchSwitch',
        title: 'Find downloads',
        help: 'Offers the file you save from a web search.',
        read: () => watchSetting() === 'on',
        onChange: async (on) => {
            if (!on) { setWatchSetting(false); return; }
            if (!(await enableWatch())) { const sw = document.getElementById('downloadsWatchSwitch'); if (sw) sw.checked = false; }
        }
    });
}

function makeSwitchRow({ id, title, help, checked, read, onChange }) {
    const sw = el('input', 'form-check-input theme-switch');
    sw.type = 'checkbox';
    sw.id = id;
    sw.checked = read ? read() : checked;
    if (read) refreshers.push(() => { sw.checked = read(); });
    sw.setAttribute('aria-label', title);
    sw.addEventListener('change', () => onChange(sw.checked));
    const wrap = el('div', 'form-check form-switch mb-0');
    wrap.appendChild(sw);
    const r = row(title, help, wrap);
    r.style.cursor = 'pointer';
    r.addEventListener('click', (e) => {
        if (e.target !== sw && !sw.disabled) {
            sw.checked = !sw.checked;
            sw.dispatchEvent(new Event('change', { bubbles: true }));
        }
    });
    return r;
}

// The same key as fretboardController.js, which is loaded only when it is needed
const FRETBOARD_OPEN_KEY = 'majestictab_fretboard_open';
async function setFretboardOpen(open) {
    save(FRETBOARD_OPEN_KEY, String(open));
    try {
        const { fretboardController } = await import('../fretboard/fretboardController.js');
        fretboardController.setDefaultOpen(open);
    } catch (_) { /* not loaded: the stored value is read when it opens */ }
}

function makeFretboardRow() {
    return makeSwitchRow({
        id: 'fretboardDefaultSwitch',
        title: 'Show the fretboard',
        help: 'For Guitar Pro tabs. Showing or hiding it in the reader lasts while that song is open.',
        read: () => readFlag(FRETBOARD_OPEN_KEY),
        onChange: setFretboardOpen
    });
}

function makeTurnCountRow() {
    return makeSwitchRow({
        id: 'turnCountSwitch',
        title: 'Page turn countdown',
        help: 'In the vertical layout, count 3, 2, 1 with an arrow before the page turns while a Guitar Pro or text tab plays.',
        read: getDefaultShowTurnCount,
        onChange: setShowTurnCount
    });
}

function makeTrackColorsRow() {
    const r = makeSwitchRow({
        id: 'settingsTrackColorSwitch',
        title: 'Color by track',
        help: 'When a Guitar Pro tab shows more than one track, give each its fretboard color. To change it for one song, use View.',
        read: getDefaultTabTrackColors,
        onChange: setDefaultTabTrackColors
    });
    return r;
}

// Android only: the library folder in the Files app (androidLibraryFiles.js), read-only.
function makeAndroidLibraryFilesRow() {
    return makeSwitchRow({
        id: 'androidLibraryFilesSwitch',
        title: 'Show the library in the Files app',
        help: 'Lets other apps with file access copy your library files.',
        checked: isAndroidLibraryFilesOn(),
        onChange: async (checked) => {
            const { libraryFolderRoot } = await import('../libraryLocation.js');
            setAndroidLibraryFilesOn(checked, await libraryFolderRoot().catch(() => null));
        },
    });
}

// Desktop only: serving the library to browsers on the network (webHost.js). While it is off, the switches under Remote
// access are grayed out and the address and paired browsers are hidden.
const QR_SCRIPT_URL = 'https://cdn.jsdelivr.net/npm/qrcode-generator@2.0.4/dist/qrcode.js';
let qrLoading = null;
function loadQrLib() {
    if (globalThis.qrcode) return Promise.resolve();
    qrLoading ??= new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = QR_SCRIPT_URL;
        script.onload = resolve;
        script.onerror = () => { qrLoading = null; reject(new Error('QR library unavailable')); };
        document.head.appendChild(script);
    });
    return qrLoading;
}

const shortDate = (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const deviceText = ({ pairedAt, lastSeen, secure }) => [
    pairedAt ? `Paired ${shortDate(pairedAt)}.` : '',
    Date.now() - lastSeen < 15 * 60000 ? 'Used just now.' : `Last used ${shortDate(lastSeen)}.`,
    secure ? '' : 'Not encrypted.',
].filter(Boolean).join(' ');

function buildWebAccessPane(pane) {
    const qr = el('div', 'web-qr');
    qr.setAttribute('role', 'img');
    qr.setAttribute('aria-label', 'QR code for the address');
    let url = '';
    let code = '';
    const button = (label, onClick) => {
        const b = el('button', 'btn btn-sm btn-theme-outline', label);
        b.type = 'button';
        b.addEventListener('click', onClick);
        return b;
    };
    const open = button('Open', async () => {
        try { await window.__TAURI__.opener.openUrl(code ? `${url}/#code=${code}` : url); } catch (err) {
            (await import('./toast.js')).showToast(`The address did not open. ${err.message || err}`, 'warning');
        }
    });
    const copy = button('Copy', async () => {
        const { showToast } = await import('./toast.js');
        try { await navigator.clipboard.writeText(url); showToast('Copied the address', 'success'); } catch { showToast('The address could not be copied.', 'warning'); }
    });
    const actions = el('div', 'web-actions');
    let allAddresses = false;
    const more = button('', () => { allAddresses = !allAddresses; refresh(); });
    actions.append(open, copy, more);
    const address = row('Address', 'Starting', actions, qr);
    // Read off this screen while typing on another device, so large; two spans, so a copy has no space in it
    const digits = el('div', 'web-code');
    const codeRow = row('Pairing code', 'Type it in the browser. Scanning the QR code fills it in.', digits);
    codeRow.classList.add('web-code-row');
    const connect = group('Connect a browser', address, codeRow);
    const paired = group('Paired browsers');
    const list = paired.querySelector('.srows');
    connect.hidden = paired.hidden = true;

    let drawn = '';
    const drawQr = async (url) => {
        if (url === drawn) return;
        drawn = url;
        try {
            await loadQrLib();
            const code = globalThis.qrcode(0, 'M');
            code.addData(url);
            code.make();
            qr.innerHTML = code.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
        } catch { qr.replaceChildren(); drawn = ''; }
    };
    let options = [];
    const syncOptions = () => options.forEach((r) => {
        const off = !webHostOn();
        r.classList.toggle('is-disabled', off);
        r.querySelector('input').disabled = off;
    });
    const show = (info) => {
        syncOptions();
        connect.hidden = !info;
        paired.hidden = !info?.requireCode;   // with no code every browser gets in: there is nothing to remove
        if (!info) return;
        const others = info.otherAddresses || [];
        more.hidden = !others.length;
        more.textContent = allAddresses ? 'Show fewer' : 'Show all';
        const shown = allAddresses ? [...info.addresses, ...others] : info.addresses;
        const addresses = shown.map((a) => `https://${a}:${info.port}`);
        code = info.requireCode ? info.code : '';
        address.querySelector('.st b').textContent = addresses.join(' or ') || 'No network';
        codeRow.hidden = !code || !addresses.length;
        digits.replaceChildren(el('span', '', code.slice(0, 3)), el('span', '', code.slice(3)));
        address.querySelector('.st span').textContent = 'The browser warns about the certificate the first time.'
            + (info.allowHttp && addresses.length ? ` Without encryption: ${addresses[0].replace('https:', 'http:')}` : '');
        qr.hidden = actions.hidden = !addresses.length;
        url = addresses[0] || '';
        // The code rides in the fragment, which is never sent to the server: scanning fills it in
        if (addresses.length) drawQr(code ? `${addresses[0]}/#code=${code}` : addresses[0]);
        list.replaceChildren(...info.devices.map((device) => {
            const remove = el('button', 'btn btn-sm btn-theme-outline', 'Remove');
            remove.type = 'button';
            remove.setAttribute('aria-label', `Remove ${device.name}`);
            remove.addEventListener('click', async () => { await removeWebDevice(device.id); await refresh(); });
            const entry = row('Browser', deviceText(device), remove);
            entry.querySelector('.st b').textContent = device.name;   // typed in that browser: never markup (row() takes HTML)
            return entry;
        }));
        if (!info.devices.length) list.appendChild(row('None yet', 'Scan the code with a phone, or open the address.'));
    };
    const refresh = () => webHostStatus().then(show).catch(() => show(null));
    const toggle = makeSwitchRow({
        id: 'webAccessSwitch',
        title: 'Remote access',
        help: 'Use your library from a browser on your network.',
        read: webHostOn,
        onChange: async (on) => {
            try { show(await setWebHost(on)); } catch (err) {
                toggle.querySelector('input').checked = false;
                (await import('./toast.js')).showToast(`Remote access did not start. ${err.message || err}`, 'warning');
            }
        },
    });
    const changes = makeSwitchRow({
        id: 'webAccessChangesSwitch',
        title: 'Allow changes',
        help: 'Browsers can add, edit and delete in your library.',
        read: webHostAllowsChanges,
        onChange: setWebHostChanges,
    });
    const pairing = makeSwitchRow({
        id: 'webAccessCodeSwitch',
        title: 'Require a pairing code',
        help: 'Without it, anyone on your network can open your library.',
        read: webHostRequiresCode,
        onChange: async (require) => { await setWebHostCode(require); await refresh(); },
    });
    const plain = makeSwitchRow({
        id: 'webAccessHttpSwitch',
        title: 'Allow unencrypted connections',
        help: 'For browsers that will not accept the certificate. Others on your network can read this traffic.',
        read: webHostAllowsHttp,
        onChange: async (allow) => { await setWebHostHttp(allow); await refresh(); },
    });
    options = [pairing, changes, plain];
    syncOptions();
    pane.append(group(null, toggle, ...options), connect, paired);
    if (backgroundAvailable()) pane.append(buildBackgroundRows());
    onWebHostChange(refresh);
    refreshers.push(refresh);
    refresh();
}

// Windows and macOS: what closing the window does, and opening at login (desktopBackground.js)
function buildBackgroundRows() {
    const where = inMenuBar() ? 'menu bar' : 'system tray';
    const failed = async (what, err) => (await import('./toast.js')).showToast(`${what} ${err.message || err}`, 'warning');
    const keep = makeSwitchRow({
        id: 'keepRunningSwitch',
        title: 'Keep running when closed',
        help: `Closing the window leaves MajesticTab in the ${where}.`,
        read: keepRunningOn,
        onChange: async (on) => {
            try { await setKeepRunning(on); } catch (err) { await failed('The setting did not change.', err); }
            await refresh();
        },
    });
    const login = makeSwitchRow({
        id: 'openAtLoginSwitch',
        title: 'Open at login',
        help: `Starts in the ${where} when you sign in to this computer.`,
        checked: false,
        onChange: async (on) => {
            try { await setOpenAtLogin(on); } catch (err) { await failed('Open at login did not change.', err); }
            await refresh();
        },
    });
    login.hidden = true;
    // The system holds this one (it can be turned off there too), so it is asked each time
    const refresh = async () => {
        keep.querySelector('input').checked = keepRunningOn();
        const on = await openAtLogin().catch(() => null);
        login.hidden = on === null;
        // It can be turned on in the system's settings, and must then still be possible to turn off here
        const off = !keepRunningOn() && !on;
        login.classList.toggle('is-disabled', off);
        login.querySelector('input').disabled = off;
        login.querySelector('input').checked = Boolean(on);
    };
    refreshers.push(refresh);
    refresh();
    return group('This computer', keep, login);
}

// Hidden over web access while changes are off (webReadOnly.js)
const writesLibrary = (node) => { node.classList.add('web-writes'); return node; };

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
    const r = row('Needs attention', 'Unfiled and extra files in your library folder.', btn);
    r.classList.add('srow-task');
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
        if (s.desktopOnly && !webHostAvailable()) return;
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
    panes.appearance.appendChild(group('Score', makePaperRow(), makeTrackColorsRow()));

    // Reading: how a new tab opens. The defaults modal's own rows live here now, so there is no second Settings
    if (defaultsBtn) {
        let resetRow = null;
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
        const tuningGroup = group('Default tuning',
            row('Guitar', 'How a new tab is shown. Choose your tuning to fit every song to it.', makeTuningDefault('guitar')),
            row('Bass', 'The same, for a bass.', makeTuningDefault('bass')));
        const notationRow = row('A new tab shows', 'Tab only, or tab with the standard staff above it. View changes it for one song.', makeNotationDefault());
        if (viewGroup) {
            viewGroup.querySelector('.srows').appendChild(notationRow);
            panes.reading.appendChild(viewGroup);
        } else {
            panes.reading.appendChild(group('Notation', notationRow));
        }
        panes.player.appendChild(tuningGroup);
        const soundGroup = defaultRows('Default sound', 1, [
            'What plays when a song opens.'
        ]);
        if (soundGroup) panes.player.appendChild(soundGroup);
        const practiceGroup = defaultRows('Default practice', 2, [
            '',
            ''
        ]);
        if (practiceGroup) panes.player.appendChild(practiceGroup);
        panes.reading.appendChild(group('Page', ...makePageRows()));
        const resetBtn = $('defaultsResetBtn');
        if (resetBtn) {
            resetBtn.className = 'btn btn-sm srow-ghost';
            resetBtn.textContent = 'Reset';
            // main.js resets the radios (layouts, sound, practice); the rest is reset here
            resetBtn.addEventListener('click', () => {
                setDefaultTuning('native', 'guitar');
                setDefaultTuning('native', 'bass');
                setGpNotationMode('tab');
                setDefaultShowScoreCursor(true);
                setBarNumbers('line');
                setBarNumberColor('gray');
                setShowTurnCount(true);
                setFretboardOpen(false);
                setDefaultMinSectionBars(4);
                ['gpSheetScale', 'gpNoteDensity', 'landscapePageLayout', 'pageAdvancePages'].forEach((key) => localStorage.removeItem(key));
                refreshReading();
            });
            resetRow = row('Reset these defaults', 'Everything in Reading, and the default tuning, sound and practice in Player.', resetBtn);
        }
        defaultsBtn.remove();
        defaultsModal?.remove();

        panes.reading.appendChild(group('Fretboard', makeFretboardRow()));
        panes.reading.appendChild(group('Bar numbers', ...makeBarNumberRows()));
        panes.reading.appendChild(group('While playing', makeTurnCountRow()));
        panes.reading.appendChild(group('Song sections', row('Minimum section size', 'Shorter labeled sections are joined with adjacent parts.',
            makeDefault('Minimum section size', [[`1 bar`, 1], ['2 bars', 2], ['4 bars', 4], ['8 bars', 8]], getDefaultMinSectionBars, setDefaultMinSectionBars)), resetRow));
    }

    // Controls: the key and gamepad reference lives in the page, not in a popup
    const controlsRef = take('controllerHelpModal');
    if (controlsRef) {
        panes.controls.appendChild(el('p', 'snote', 'What each key or controller button does.'));
        panes.controls.appendChild(controlsRef);
    }

    // Web search: the tab search providers (native clients only)
    if (panes.websearch) {
        initWebSearchSettings(panes.websearch);
        if (canWatch()) panes.websearch.appendChild(makeDownloadsRow());
    }

    // Sound
    const sfSection = $('soundFontSection');
    if (sfSection && panes.sound) {
        panes.sound.appendChild(sfSection);
    }

    // Data management (backup, upkeep). The Library switch lives in Appearance.
    // The data tasks are rows like every other setting. Choosing one opens it in place under its row, and only one
    // is open at a time. They are the same screens the old popup had.
    const taskRow = (tab, title, help, label, danger, name = title) => {
        // The verb is the visible action; the button stretches over its row so the whole row is the target
        const btn = el('button', 'btn btn-sm srow-ghost srow-hit' + (danger ? ' is-danger' : ''), label);
        btn.type = 'button';
        btn.dataset.label = label;
        btn.setAttribute('aria-label', name);
        btn.setAttribute('aria-expanded', 'false');
        const slot = el('div', 'data-task-slot');
        slot.dataset.task = tab;
        slot.hidden = true;
        btn.addEventListener('click', async () => {
            if (tab === 'libplace') return (await import('../libraryPlaceUi.js')).toggleLibraryPlaceTask(slot);
            if (tab === 'oldlib') return (await import('../oldLibraryRemovalUi.js')).toggleOldLibraryTask(slot);   // after a finished conversion only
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
    // A browser without its library flag (libraryHere.js) has no Data management pane: nothing below is shown (the flag is set in localStorage)
    const libraryRows = libraryHere();
    // Library files first: what is on this device, where it is kept, and (Android) showing it in the Files app
    const placeTask = taskRow('libplace', 'Library folder', 'Where this device keeps your library, and switching to another one.', 'Open', false, 'Library folder');
    libraryPlaceHelp = placeTask[0].querySelector('.st span');
    // Web access has no folder of its own to choose, and deleting everything from a browser would empty the computer's library
    const remote = isWebRemote();
    const storage = libraryRows && !remote ? createStorageDiagram() : null;
    if (storage) refreshers.push(() => storage.refresh());   // read again each time Settings opens
    if (storage) panes.library?.appendChild(taskGroup('Library files',
        [storage],
        placeTask,
        [androidLibraryFilesAvailable() ? makeAndroidLibraryFilesRow() : null]));
    if (panes.webaccess) buildWebAccessPane(panes.webaccess);
    if (libraryRows) panes.library?.appendChild(taskGroup('Back up and restore',
        ...[taskRow('backup', 'Create a backup', 'Save your library to one file you keep.', 'Create'),
            taskRow('restore', 'Restore from a backup', 'Bring a backup file back.', 'Restore').map(writesLibrary)]));
    // Upkeep for the library in folders. The earlier library's repairs (duplicates, tab sets, missing files, orphaned files and the rest) are not
    // offered: they worked on the library from before the folders
    const upkeep = taskGroup('Upkeep',
        ...[taskRow('reload', 'Reload MusicBrainz metadata', 'Refresh covers, track times, years and album details from the MusicBrainz Catalog.', 'Reload'),
            taskRow('tabmeta', 'Reload tab metadata', 'Read tunings and embedded audio from Guitar Pro tabs the library lists without them.', 'Reload', false, 'Reload tab metadata'),
            makeNeedsAttentionRow()]);
    if (libraryRows) panes.library?.appendChild(writesLibrary(upkeep));   // every upkeep task writes
    // Classical tab sits in Data management, above the Danger zone; renderClasstabPane fills it
    const classtabHost = el('div', 'classtab-host');
    panes.library?.appendChild(writesLibrary(classtabHost));
    // Remove the old library (oldLibraryRemoval.js): shown only on a device that converted it
    const oldLibTask = taskRow('oldlib', 'Remove the old library', 'Frees the space your library took before it was converted.', 'Remove', true, 'Remove the old library');
    oldLibTask[0].hidden = true;
    if (libraryRows && !remote) {
        import('../oldLibraryRemoval.js').then(async (m) => {
            const { getFolderLibrary } = await import('../folderLibraryPath.js');
            if (!(await m.oldLibraryRemovable(getFolderLibrary()))) return;
            const used = await m.oldLibrarySize();
            const help = oldLibTask[0].querySelector('.st span');
            if (help) help.textContent = `Frees ${formatBytes(used.bytes)} your library took before it was converted.`;
            oldLibTask[0].hidden = false;
        }).catch(() => {});
    }
    // A person's own MusicBrainz and Cover Art Archive instances (instances.js)
    if (libraryRows) panes.library?.appendChild(group('Metadata instances',
        makeInstanceRow(MB_INSTANCE_KEY, 'MusicBrainz instance', 'Where song, artist and album details come from.', 'musicbrainz.org'),
        makeInstanceRow(ART_INSTANCE_KEY, 'Cover Art Archive instance', 'Where album covers come from.', 'coverartarchive.org')));
    // A person's own separation model, where this device splits (stemSplit.js)
    if (libraryRows && !remote) {
        const host = el('div', 'model-host');
        panes.library?.appendChild(host);
        fillModelGroup(host);
        refreshers.push(() => fillModelGroup(host));
    }
    const danger = taskGroup('Danger zone',
        ...[...oldLibTask, taskRow('cache', 'Clear cached data', 'Covers, downloads and library index, kept only to load faster.', 'Clear', true),
            remote ? [] : taskRow('delete', 'Delete all data', 'Removes settings, downloads and everything else in the app’s own storage.', 'Delete', true)]);
    danger.classList.add('danger');
    panes.library?.appendChild(danger);
    // keep the originals referenced so their ids stay unique if anything still looks them up
    void moreData; void clearCache; void deleteAll; void backupBtn; void restoreBtn;

    // Classical tab (in Data management): what the downloaded archive takes up, updating it, and removing it.
    let classtabBusy = false;
    const renderClasstabPane = async () => {
        const { getCatalogRecord, removeArchive } = await import('../classtab/archive.js');
        const { formatUpdated } = await import('../classtab/catalog.js');
        const rec = await getCatalogRecord();
        const pane = classtabHost;
        pane.replaceChildren();
        if (!rec) {
            pane.appendChild(group('Classical tab', row('No archive', 'Download the Classtab archive from the Classical tab browser in Tools.')));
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
                upd.textContent = 'Press again to update';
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
                        openFileInput(input);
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
        const removeRow = row('Remove archive', 'Deletes the archive for every device that uses this library.', btn);
        removeRow.classList.add('srow-task');
        pane.appendChild(group('Classical tab',
            row('Size', `${mb} MB \u00b7 ${rec.counts.pieces.toLocaleString()} pieces by ${rec.counts.composers.toLocaleString()} composers`),
            row('Update archive', `Last updated ${formatUpdated(rec.updatedAt)}.`, upd),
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
            row('Update channel', 'None turns automatic checks off. Alpha gets early builds.', channelGroup),
            checkRow));
        panes.updates.appendChild(updates);
    }

    // About
    const abt = [];
    if (typeof window !== 'undefined' && !window.__TAURI__ && !isWebRemote()) {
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
    const logBtn = el('button', 'btn btn-sm btn-theme-outline', sharesLog() ? 'Share' : 'Save');
    logBtn.type = 'button';
    logBtn.id = 'shareLogBtn';
    logBtn.addEventListener('click', () => shareAppLog().catch((err) => console.warn('[log] could not be handed over', err)));
    abt.push(row('App log', 'Recent errors and activity.', logBtn));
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
    show(panes.library ? 'library' : SECTIONS.find((sec) => panes[sec.id])?.id);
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
        show,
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

let wantedSection = null;
let libraryPlaceHelp = null;   // the Library folder row's text: where the library is

/** The next time the page is mounted it opens this section: for a link to it from elsewhere. */
export function openSettingsSectionOnNextMount(id) {
    wantedSection = id;
}

/** Show the Settings page inside `container` (the library's content area). */
export function mountSettingsPage(container) {
    if (!built) return;
    const soundPane = built.shell?.querySelector('section[data-section="sound"]');
    const sf = document.getElementById('soundFontSection');
    if (soundPane && sf && !soundPane.contains(sf)) {
        soundPane.appendChild(sf);
    }
    refreshReading();
    import('../libraryPlaceUi.js').then((m) => m.showLibraryPlace(libraryPlaceHelp)).catch(() => { /* the general text stays */ });
    built.resetToList();
    if (wantedSection) built.show(wantedSection);
    wantedSection = null;
    container.replaceChildren(built.shell);
}

/** Take the Settings page out of the library's content area, before that area is redrawn or emptied. */
export function parkSettingsPage() {
    if (!built || !parking || built.shell.parentElement === parking) return;
    parking.appendChild(built.shell);
}
