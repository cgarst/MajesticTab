// castUi.js
// Cast to TV in the reader: the TV row in the View menu, the TV picker, and the cover that replaces the tab while a cast runs (the TV
// name, what it is doing, and Stop casting). The tab stays laid out underneath, so its bar and the player keep working.

import { showToast } from '../utils/toast.js';
import { isWebRemote } from '../libraryHere.js';
import { setMulticastEnabled, discoverReceivers as findReceivers, findCastTransport, castsFromServer } from './castTransport.js';
import * as session from './castSession.js';
import * as remote from './castRemote.js';
import { airplaySupported, chooseAirPlay, prepareAirPlay, stopAirPlay } from './castAirPlay.js';

// Over remote access the computer casts, and this page is its remote control. On a server container this page draws the
// video itself, as the app does
const isRemoteControl = () => isWebRemote() && !castsFromServer();
const casting = () => (isRemoteControl() ? remote : session);
const castSupported = () => casting().castSupported();
const endCast = (stopTv) => casting().endCast(stopTv);
const isCasting = () => casting().isCasting();
const onCastChange = (cb) => casting().onCastChange(cb);
const startCasting = (receiver) => casting().startCasting(receiver);
const discoverReceivers = (ms) => (isRemoteControl() ? remote.discoverReceivers() : findReceivers(ms));

/** The AirPlay row stands for Apple's own picker: the system finds the receivers, so there is no list of ours to show. */
const AIRPLAY_RECEIVER = { kind: 'airplay', id: 'airplay', name: 'AirPlay', model: 'AppleTV', addr: '', port: 0 };

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const clock = (seconds) => {
    const total = Math.max(0, Math.floor(seconds));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

const TV_WORDS = { loading: 'Starting', playing: 'Playing', paused: 'Paused', buffering: 'Buffering' };

function createPicker() {
    const backdrop = document.createElement('div');
    backdrop.id = 'castModal';
    backdrop.className = 'theme-modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'castModalTitle');
    backdrop.setAttribute('aria-hidden', 'true');
    backdrop.style.display = 'none';
    backdrop.innerHTML = `
      <section class="theme-modal-card cast-modal-card">
        <header class="theme-modal-header">
          <div class="theme-modal-title-group"><div class="theme-modal-titles"><h2 class="theme-modal-title mb-0" id="castModalTitle">Cast to TV</h2></div></div>
          <div class="theme-modal-actions">
            <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" id="castModalCloseBtn" aria-label="Close"><i class="bi-x-lg"></i></button>
          </div>
        </header>
        <div class="theme-modal-body cast-modal-body" id="castModalBody"></div>
      </section>`;
    document.body.appendChild(backdrop);
    const body = backdrop.querySelector('#castModalBody');
    let receivers = [];
    let searching = false;
    let failed = '';
    let closeTimer = null;
    let choosingAirPlay = false;

    const isOpen = () => backdrop.style.display === 'flex' && !backdrop.classList.contains('is-closing');

    function render() {
        const airplay = airplaySupported() ? `
          <button type="button" class="cast-row" data-cast-airplay>
            <span class="cast-row-name">AirPlay</span>
            <span class="cast-row-model">Apple TV and AirPlay TVs</span>
          </button>` : '';
        const rows = airplay + receivers.map((r, i) => `
          <button type="button" class="cast-row" data-cast-pick="${i}">
            <span class="cast-row-name">${esc(r.name)}</span>
            <span class="cast-row-model">${esc(r.model)}</span>
          </button>`).join('');
        const note = searching
            ? 'Looking for TVs on this network'
            : failed || (receivers.length || airplay ? '' : 'No TV found on this network');
        // Redrawing the body drops the focus inside it, so it is put back below
        const hadFocus = body.contains(document.activeElement) || document.activeElement === backdrop.querySelector('#castModalCloseBtn');
        body.innerHTML = `
          <div class="cast-list">${rows}</div>
          ${note ? `<p class="cast-note" role="status">${esc(note)}</p>` : ''}
          <div class="cast-actions"><button type="button" class="btn btn-sm btn-theme-outline" data-cast-again ${searching ? 'disabled' : ''}>Search again</button></div>`;
        if (hadFocus) (body.querySelector('.cast-row') || body.querySelector('[data-cast-again]:not([disabled])') || backdrop.querySelector('#castModalCloseBtn')).focus();
    }

    async function search() {
        if (searching) return;
        searching = true;
        failed = '';
        render();
        try {
            receivers = await discoverReceivers(3000);
        } catch (error) {
            console.warn('Cast: the search failed', error);
            failed = 'Could not search this network';
        }
        searching = false;
        if (isOpen()) render();
    }

    function open() {
        clearTimeout(closeTimer);
        backdrop.classList.remove('is-closing');
        backdrop.classList.add('show');
        backdrop.style.display = 'flex';
        backdrop.setAttribute('aria-hidden', 'false');
        document.body.classList.add('modal-open');
        setMulticastEnabled(true);
        prepareAirPlay();   // the picker acts only on an element that already has a source
        receivers = [];
        backdrop.querySelector('#castModalCloseBtn').focus();
        search();
    }

    function close() {
        if (!isOpen()) return;
        // The list closed with no cast started (and no AirPlay choice under way): the prepared element is let go
        if (!choosingAirPlay && !isCasting()) stopAirPlay();
        setMulticastEnabled(false);
        backdrop.classList.add('is-closing');
        // The View row that opened the picker is in a closed menu, so the focus goes back to the menu's button
        document.getElementById('viewToggleBtn')?.focus();
        const finish = () => {
            backdrop.classList.remove('show', 'is-closing');
            backdrop.style.display = 'none';
            backdrop.setAttribute('aria-hidden', 'true');
            document.body.classList.remove('modal-open');
        };
        if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) finish();
        else closeTimer = setTimeout(finish, 150);
    }

    backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop || event.target.closest('#castModalCloseBtn')) { close(); return; }
        if (event.target.closest('[data-cast-again]')) { search(); return; }
        if (event.target.closest('[data-cast-airplay]')) {
            if (document.getElementById('jamToggleBtn')?.classList.contains('jam-active')) { showToast('Leave the Jam to cast', 'error'); return; }
            choosingAirPlay = true;
            close();
            // Apple's picker needs this very tap, so it opens before anything is drawn; the picture is drawn once a receiver is chosen
            chooseAirPlay()
                .then(() => startCasting(AIRPLAY_RECEIVER))
                .catch((error) => {
                    if (!isCasting()) stopAirPlay();
                    if (error?.name !== 'AbortError') showToast(error.message || String(error), 'error');
                })
                .finally(() => { choosingAirPlay = false; });
            return;
        }
        const pick = event.target.closest('[data-cast-pick]');
        if (!pick) return;
        const receiver = receivers[Number(pick.dataset.castPick)];
        close();
        startCasting(receiver).catch((error) => showToast(error.message || String(error), 'error'));
    });
    document.addEventListener('keydown', (event) => {
        if (!isOpen()) return;
        if (event.key === 'Escape') { close(); return; }
        if (event.key !== 'Tab') return;
        // Tab stays inside the dialog
        const stops = [...backdrop.querySelectorAll('button:not([disabled])')];
        const at = stops.indexOf(document.activeElement);
        const next = at < 0 ? 0 : (at + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
        event.preventDefault();
        stops[next].focus();
    });
    return { open };
}

function createCover() {
    const cover = document.createElement('div');
    cover.id = 'castCover';
    cover.hidden = true;
    cover.setAttribute('aria-live', 'polite');
    cover.innerHTML = `
      <div class="cast-cover-body">
        <div class="cast-cover-title" id="castCoverTitle"></div>
        <div class="cast-cover-line" id="castCoverLine"></div>
        ${castsFromServer() ? '<div class="cast-cover-line">Keep this tab open and this device awake.</div>' : ''}
        <div class="cast-cover-track" id="castCoverTrack" role="progressbar" aria-valuemin="0" aria-valuemax="100"><div class="cast-cover-fill" id="castCoverFill"></div></div>
        <button type="button" class="btn btn-theme-primary" id="castStopBtn">Stop casting</button>
      </div>`;
    (document.getElementById('mainContent') || document.body).appendChild(cover);
    const title = cover.querySelector('#castCoverTitle');
    const line = cover.querySelector('#castCoverLine');
    const track = cover.querySelector('#castCoverTrack');
    const fill = cover.querySelector('#castCoverFill');
    cover.querySelector('#castStopBtn').addEventListener('click', () => endCast(true));

    onCastChange((s) => {
        cover.hidden = s.phase === 'idle' || s.phase === 'waiting';
        if (cover.hidden) return;
        const name = s.receiver?.name || 'the TV';
        const playing = s.phase === 'casting';
        title.textContent = playing ? `Casting to ${name}` : 'Getting the TV view ready';
        line.textContent = playing
            ? (s.stage || `${TV_WORDS[s.tv] || ''} · ${clock(s.time)} of ${clock(s.seconds)}${s.sound ? ` · ${s.sound}` : ''}${s.speed && s.speed < 1 ? ' · The TV may pause while this device catches up' : ''}`)
            : s.stage;
        track.hidden = playing;
        fill.style.width = `${Math.round(s.progress * 100)}%`;
        track.setAttribute('aria-valuenow', String(Math.round(s.progress * 100)));
    });
}

/** Wires the TV row of the View menu, the picker and the cover; the row stays hidden where this build or webview cannot cast. */
export async function initCast() {
    const pill = document.getElementById('castPill');
    if (!pill) return;
    await findCastTransport();
    if (!(await castSupported())) { pill.remove(); return; }
    // Only a Guitar Pro tab can be cast, so the row is there only while one is open
    const showFor = () => { pill.style.display = window.gpApi?.score || isCasting() ? '' : 'none'; };
    showFor();
    document.getElementById('viewToggleBtn')?.addEventListener('click', showFor, true);
    const picker = createPicker();
    createCover();
    const label = document.getElementById('castStatusLabel');
    onCastChange((s) => { if (label) label.textContent = s.phase === 'idle' ? 'Cast to TV' : 'Stop casting'; });
    // Casting and a Jam exclude each other: the one that cannot start is disabled, with the reason as its title
    const castBtn = document.getElementById('castToggleBtn');
    const jamBtn = document.getElementById('jamToggleBtn');
    const castTitle = castBtn?.title || '';
    const jamTitle = jamBtn?.title || '';
    const syncExclusion = () => {
        const jamOn = Boolean(jamBtn?.classList.contains('jam-active'));
        const casting = isCasting();
        if (castBtn) {
            castBtn.disabled = jamOn && !casting;
            castBtn.title = castBtn.disabled ? 'Leave the Jam to cast' : castTitle;
        }
        if (jamBtn) {
            jamBtn.disabled = casting && !jamOn;
            jamBtn.title = jamBtn.disabled ? 'Stop casting to start a Jam' : jamTitle;
        }
    };
    onCastChange(syncExclusion);
    if (isRemoteControl()) document.getElementById('viewToggleBtn')?.addEventListener('click', remote.lookForCast);
    if (jamBtn) new MutationObserver(syncExclusion).observe(jamBtn, { attributes: true, attributeFilter: ['class'] });
    syncExclusion();
    castBtn?.addEventListener('click', () => {
        // The View menu it sits in closes first, so the picker or the cover is what is seen
        const viewButton = document.getElementById('viewToggleBtn');
        if (viewButton?.getAttribute('aria-expanded') === 'true') viewButton.click();
        if (isCasting()) { endCast(true); return; }
        if (!window.gpApi?.score) { showToast('Open a Guitar Pro tab to cast it', 'info'); return; }
        picker.open();
    });
}
