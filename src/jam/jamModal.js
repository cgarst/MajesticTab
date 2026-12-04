// jamModal.js
// Jam Mode UI: top-bar pill, themed modal (host / client panels) and the control-request card.

import { CONTROL_POLICIES, JAM_SONG_EXTENSIONS, JAM_MAX_CLIENTS } from './jamProtocol.js';
import { jamPlayerControl } from '../gpProcessor/gpPlayer.js';
import { getInstrumentMode } from '../utils/tuningUtils.js';
import { isJamWebGuest } from './jamTransport.js';
import { trackPolicyFor, trackStateFor, normAudioMode, normListening } from './jamTrackPolicy.js';
import { isIOSDevice } from '../utils/iosAudioUnlock.js';

// Guests load the app from the host over plain HTTP on the LAN.
const WEB_SCHEME = 'http:';
const QR_SCRIPT_URL = 'https://cdn.jsdelivr.net/npm/qrcode-generator@2.0.4/dist/qrcode.js';

const POLICY_LABELS = { host: 'Host only', ask: 'Ask me', anyone: 'Anyone' };
const PEER_STATUS_LABELS = { joined: 'Joined', loading: 'Loading', synced: 'Finishing up', idle: 'Waiting for song', detached: 'Detached', error: 'Error' };

function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function createJamModal(manager, { updateSetting }) {
    const pillBtn = document.getElementById('jamToggleBtn');
    const pillLabel = document.getElementById('jamStatusLabel');
    let discovered = [];
    let discovering = false;
    let tab = 'join';
    let requests = [];
    let starting = false;

    const backdrop = document.createElement('div');
    backdrop.id = 'jamModal';
    backdrop.className = 'theme-modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'jamModalTitle');
    backdrop.setAttribute('aria-hidden', 'true');
    backdrop.innerHTML = `
      <section class="theme-modal-card jam-modal-card">
        <header class="theme-modal-header">
          <div class="theme-modal-title-group">
            <div class="theme-modal-titles">
              <h2 class="theme-modal-title mb-0" id="jamModalTitle">Jam mode</h2>
            </div>
          </div>
          <div class="theme-modal-actions">
            <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" id="jamModalCloseBtn" aria-label="Close modal"><i class="bi-x-lg"></i></button>
          </div>
        </header>
        <div class="theme-modal-body jam-modal-body" id="jamModalBody"></div>
      </section>`;
    document.body.appendChild(backdrop);
    const body = backdrop.querySelector('#jamModalBody');

    const requestCard = document.createElement('div');
    requestCard.id = 'jamRequestCard';
    requestCard.className = 'jam-request-card';
    requestCard.style.display = 'none';
    document.body.appendChild(requestCard);

    function open() {
        backdrop.classList.remove('is-closing');
        backdrop.classList.add('show');
        backdrop.style.display = 'flex';
        backdrop.setAttribute('aria-hidden', 'false');
        document.body.classList.add('modal-open');
        render();
    }

    function close() {
        if (!isOpen() || backdrop.classList.contains('is-closing')) return;
        backdrop.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('modal-open');
        const finish = () => {
            backdrop.classList.remove('show', 'is-closing');
            backdrop.style.display = 'none';
        };
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { finish(); return; }
        backdrop.classList.add('is-closing');
        setTimeout(finish, 160);
    }

    const isOpen = () => backdrop.style.display === 'flex' && !backdrop.classList.contains('is-closing');

    let renamingId = null; // roster row being renamed

    function saveRename(id) {
        manager.getHost()?.renamePeer(id, body.querySelector('#jamRenameInput')?.value);
        renamingId = null;
        body.dataset.role = '';
        render();
    }

    // A successful join drops the guest straight into the host's song; a failed one (bad PIN) stays here to retry.
    function afterJoin() {
        if (manager.getRole() === 'client') { close(); return; }
        body.dataset.role = '';
        render();
    }

    // ---- Panels ------------------------------------------------------------

    function switchHtml(id, label, checked) {
        return `<div class="form-check form-switch mb-0">
          <input class="form-check-input theme-switch" type="checkbox" id="${id}" ${checked ? 'checked' : ''}>
          <label class="form-check-label small" for="${id}">${label}</label>
        </div>`;
    }

    // Shared by host and client: each device's speaker latency is compensated on the clients.
    function trimHtml(settings) {
        return `        <div class="jam-field mb-3">
          <label class="jam-label" for="jamTrimRange">Audio latency trim: <span id="jamTrimValue">${settings.trimMs || 0}</span> ms</label>
          <div class="d-flex align-items-center gap-2">
            <button type="button" class="btn btn-sm theme-control-btn" data-jam-trim="-1">-1</button>
            <input type="range" class="flex-grow-1" id="jamTrimRange" min="-1000" max="1000" step="1" value="${settings.trimMs || 0}">
            <button type="button" class="btn btn-sm theme-control-btn" data-jam-trim="1">+1</button>
          </div>
          <div class="jam-help mt-1">Positive values play earlier. Raise it if your audio sounds late, for example with Bluetooth headphones.</div>
        </div>`;
    }

    function webGuestPanel(settings) {
        return `
        <p class="jam-help mb-3">You're joining a Jam hosted at <strong>${esc(location.host)}</strong>. Each device plays the song locally, so keep this tab open and in front.</p>
        <div class="jam-field mb-3">
          <label class="jam-label" for="jamNameInput">Your name</label>
          <input type="text" class="form-control form-control-sm" id="jamNameInput" maxlength="40" value="${esc(settings.name)}">
        </div>
        <div class="jam-field mb-3">
          <label class="jam-label" for="jamJoinPinInput">PIN (if the host set one)</label>
          <input type="text" class="form-control form-control-sm" id="jamJoinPinInput" maxlength="12" inputmode="numeric">
        </div>
        <button type="button" class="btn btn-sm btn-theme-primary" id="jamJoinBtn">Join</button>`;
    }

    function idlePanel(settings) {
        if (isJamWebGuest()) return webGuestPanel(settings);
        return `
        <div class="hud-pill-group jam-tab-group mb-3" role="group" aria-label="Jam role">
          <button type="button" class="btn btn-sm ${tab === 'join' ? 'active' : ''}" data-jam-tab="join">Join a jam</button>
          <button type="button" class="btn btn-sm ${tab === 'host' ? 'active' : ''}" data-jam-tab="host">Host a jam</button>
        </div>
        <div class="jam-field mb-3">
          <label class="jam-label" for="jamNameInput">Your name</label>
          <input type="text" class="form-control form-control-sm" id="jamNameInput" maxlength="40" value="${esc(settings.name)}">
        </div>
        ${tab === 'host' ? `
          <div class="jam-field mb-3">
            <label class="jam-label" for="jamPinInput">PIN (optional)</label>
            <input type="text" class="form-control form-control-sm" id="jamPinInput" maxlength="12" inputmode="numeric" value="${esc(settings.pin)}">
          </div>
          <p class="jam-help mb-3">Other devices on the same Wi-Fi or network can join. Each device plays the song locally (synth or YouTube), so no audio is streamed.</p>
          <button type="button" class="btn btn-sm btn-theme-primary" id="jamStartHostBtn">Start hosting</button>
        ` : `
          <div class="jam-field mb-3">
            <div class="d-flex align-items-center justify-content-between gap-2 mb-2">
              <span class="jam-label mb-0">Nearby hosts</span>
              <button type="button" class="btn btn-sm theme-control-btn flex-shrink-0" id="jamDiscoverBtn" ${discovering ? 'disabled' : ''}>${discovering ? 'Searching…' : 'Find hosts'}</button>
            </div>
            <div class="jam-list" id="jamHostList">
              ${discovered.length ? discovered.map((h, i) => `
                <div class="jam-list-row">
                  <div class="jam-row-main"><span class="fw-semibold">${esc(h.name)}</span><span class="jam-help">${esc(h.addr)}:${h.port}</span></div>
                  <button type="button" class="btn btn-sm btn-theme-outline flex-shrink-0 ms-2" data-jam-join-found="${i}">Join</button>
                </div>`).join('') : `<div class="jam-help px-1">${discovering ? 'Looking for hosts…' : 'No hosts found yet.'}</div>`}
            </div>
          </div>
          <div class="jam-field mb-3">
            <label class="jam-label" for="jamAddrInput">Address</label>
            <input type="text" class="form-control form-control-sm" id="jamAddrInput" placeholder="Shown on the host's screen" value="${esc(settings.lastHost)}">
          </div>
          <div class="jam-field mb-3">
            <label class="jam-label" for="jamJoinPinInput">PIN</label>
            <input type="text" class="form-control form-control-sm" id="jamJoinPinInput" maxlength="12" inputmode="numeric">
          </div>
          <button type="button" class="btn btn-sm btn-theme-primary" id="jamJoinBtn">Join</button>
        `}`;
    }

    function pillGroup(label, key, current, options) {
        return `<div class="jam-label mb-0">${label}</div>
          <div class="hud-pill-group jam-tab-group" role="group" aria-label="${label}">
            ${options.map(([value, text]) => `<button type="button" class="btn btn-sm ${current === value ? 'active' : ''}" data-jam-rule="${key}" data-jam-value="${value}">${text}</button>`).join('')}
          </div>`;
    }

    // What one person will see and hear, in words, from the same policy their device applies.
    function resultText(session, key, trackNames) {
        const names = (list) => list.map((i) => trackNames.get(i) || `Track ${i + 1}`).join(', ');
        const policy = trackPolicyFor(session, key);
        const hears = policy.audio ? `${names(policy.audio)} only`
            : policy.mute ? (trackStateFor(session, key) === 'assigned' ? `everything but ${names(policy.mute)}` : 'only the backing')
            : 'everything';
        const sees = policy.view ? `${names(policy.view)} only` : 'all tracks';
        return `Sees ${sees} · hears ${hears}`;
    }

    function assignmentHtml(roster, session, settings) {
        const all = session?.song && (session.song.type || 'gp') === 'gp' ? jamPlayerControl.listTracks() : [];
        if (!all.length) return '';
        const targets = all.filter((t) => t.isTarget);
        const tracks = targets.length ? targets : all;
        const trackNames = new Map(all.map((t) => [t.index, t.name]));
        const instrument = targets.length && getInstrumentMode() === 'bass' ? 'bass' : 'guitar';
        const people = [{ key: 'host', name: 'You (host)' }, ...roster.map((p) => ({ key: p.id, name: p.name }))];
        const assigned = session.trackAssignments || {};
        const anyTaken = Object.values(assigned).some((list) => list.length);
        const unsetCount = roster.filter((p) => trackStateFor(session, p.id) === 'unset').length;
        return `
        <div class="jam-label">Track assignments</div>
        <div class="jam-help mb-2">Give each person tracks, or mark them Listening. New people start as Listening.${unsetCount ? ` ${unsetCount} ${unsetCount === 1 ? 'person is' : 'people are'} Not set.` : ''}</div>
        <div class="jam-matrix-wrap mb-3">
          <div class="jam-matrix" style="--jam-cols:${tracks.length + 1}">
            <span></span>
            ${tracks.map((t) => `<span class="jam-matrix-col" title="${esc(t.name)}"><span>${esc(t.name)}</span></span>`).join('')}
            <span class="jam-matrix-col" title="Listening: no tracks, on purpose"><span>Listening</span></span>
            ${people.map((person) => {
                const state = trackStateFor(session, person.key);
                const mine = assigned[person.key] || [];
                return `
              <div class="jam-matrix-name">
                <span class="jam-matrix-person">${esc(person.name)}</span>
                <span class="jam-matrix-meta">
                  ${state === 'unset' ? '<span class="jam-matrix-badge">Not set</span>' : ''}
                  ${person.key === 'host' ? '' : `<button type="button" class="btn btn-sm btn-theme-icon p-0 px-1" data-jam-identify="${esc(person.key)}" title="Flash and beep on this device" aria-label="Identify ${esc(person.name)}"><i class="bi-broadcast"></i></button>`}
                </span>
              </div>
              ${tracks.map((t) => `<button type="button" class="btn btn-sm p-0 jam-matrix-cell ${mine.includes(t.index) ? 'btn-theme-primary' : 'btn-theme-outline'}" data-jam-assign="${esc(person.key)}" data-jam-track="${t.index}" aria-pressed="${mine.includes(t.index)}" aria-label="${esc(person.name)}: ${esc(t.name)}">${mine.includes(t.index) ? '<i class="bi-check-lg"></i>' : ''}</button>`).join('')}
              <button type="button" class="btn btn-sm p-0 jam-matrix-cell ${state === 'listening' ? 'btn-theme-primary' : 'btn-theme-outline'}" data-jam-listening="${esc(person.key)}" aria-pressed="${state === 'listening'}" aria-label="${esc(person.name)}: Listening">${state === 'listening' ? '<i class="bi-headphones"></i>' : ''}</button>
              <div class="jam-matrix-sum jam-help">${esc(resultText(session, person.key, trackNames))}</div>`;
            }).join('')}
          </div>
        </div>
        <div class="d-flex flex-column gap-2 mb-2">
          <div class="jam-label">Rules for people with tracks</div>
          ${pillGroup('Hears', 'assignedAudioMode', normAudioMode(settings.assignedAudioMode), [['all', 'Everything'], ['assigned', 'Own tracks only'], ['backing', 'All but own']])}
          ${pillGroup('Sees', 'assignedViewOnly', settings.assignedViewOnly ? 'own' : 'all', [['all', 'All tracks'], ['own', 'Own tracks only']])}
          <div class="jam-label mt-2">Rules for people who are Listening</div>
          ${pillGroup('Hears', 'listeningHears', normListening(settings.listeningHears), [['all', 'Everything'], ['backing', 'Only the backing']])}
        </div>
        <div class="jam-help mb-3">The backing is every track nobody has.${anyTaken ? '' : ' Listening rules do nothing until a track is assigned.'} Only ${instrument} tracks can be assigned. Assignments reset when the song changes; Listening stays.</div>`;
    }

    let qrUrl = null;
    function addrRow(text, withQr) {
        const open = withQr && qrUrl === text;
        return `
          <div class="jam-addr-row">
            <div class="fw-semibold jam-address">${esc(text)}</div>
            <div class="jam-addr-actions">
              <button type="button" class="btn btn-sm btn-theme-outline" data-jam-copy="${esc(text)}" aria-label="Copy ${esc(text)}">Copy</button>
              ${withQr ? `<button type="button" class="btn btn-sm ${open ? 'btn-theme-primary' : 'btn-theme-outline'}" data-jam-qr="${esc(text)}" aria-pressed="${open}" aria-label="Show QR code for ${esc(text)}">QR</button>` : ''}
            </div>
          </div>
          ${open ? `<div class="jam-qr mt-1 mb-2" id="jamQr" data-url="${esc(text)}" aria-label="QR code for ${esc(text)}"></div>` : ''}`;
    }

    // Host panel, most-used first: who plays what, who is here, who controls, then one-off setup (address, timing).
    // On wide screens the assignments get their own column; on phones everything stacks in this order.
    function hostPanel(settings) {
        const host = manager.getHost();
        const info = manager.getHostInfo();
        const roster = host?.getRoster() || [];
        const session = host?.getSession();
        const addrs = (info?.addresses || []).map((a) => `${a}:${info.port}`);
        const webUrls = (info?.addresses || []).map((a) => `${WEB_SCHEME}//${a}:${info.port}/`);
        const addressHtml = `
        <div class="jam-card mb-3">
          <div class="jam-label">Share this address</div>
          <div class="jam-help mb-1">For others who have MajesticTab installed.</div>
          ${addrs.length ? addrs.map((a) => addrRow(a, false)).join('') : `<div class="fw-semibold jam-address">${esc(`port ${info?.port ?? ''}`)}</div>`}
          ${settings.pin ? `<div class="jam-help mt-1">PIN: ${esc(settings.pin)}</div>` : ''}
          ${webUrls.length ? `<div class="jam-label mt-3">Or open in any browser</div>
          ${webUrls.map((u) => addrRow(u, true)).join('')}` : ''}
          ${session?.song ? `<div class="jam-help ${webUrls.length ? 'mt-3' : 'mt-1'}">Song: ${esc(session.song.title)}</div>` : `<div class="jam-help ${webUrls.length ? 'mt-3' : 'mt-1'}">Open a Guitar Pro, PDF, text or Music Pack file to share it with everyone. YouTube playback is shared too.</div>`}
        </div>
`;
        const playersHtml = `
        <div class="mb-3">
          ${switchHtml('jamLockSwitch', 'Lock the jam so nobody new can join', session?.locked)}
          <div class="jam-help mt-1">Players who drop out can still come back.</div>
        </div>
        <div class="jam-label">Players (${roster.length}/${JAM_MAX_CLIENTS})${session?.locked ? ' <span class="jam-status">· Locked</span>' : ''}</div>
        <div class="jam-list mb-3">
          ${roster.length ? roster.map((p) => {
            const isController = session?.controllerId === p.id;
            return `<div class="jam-list-row">
              <div class="jam-row-main">
                ${renamingId === p.id
                  ? `<div class="d-flex gap-2 align-items-center"><input type="text" class="form-control form-control-sm" id="jamRenameInput" maxlength="24" value="${esc(p.name === p.originalName ? p.name : p.name.replace(/ \(\d+\)$/, ''))}" placeholder="${esc(p.originalName)}" data-jam-rename-for="${esc(p.id)}">
                      <button type="button" class="btn btn-sm btn-theme-primary" data-jam-rename-save="${esc(p.id)}">Save</button>
                      <button type="button" class="btn btn-sm btn-theme-outline" data-jam-rename-cancel>Cancel</button></div>`
                  : `<span class="fw-semibold">${esc(p.name)}${p.name !== p.originalName ? ` <span class="jam-help">(${esc(p.originalName)})</span>` : ''}${isController ? ' <span class="jam-status">· Controller</span>' : ''}</span>`}
                <span class="jam-help">${p.ready ? 'Ready' : esc(PEER_STATUS_LABELS[p.status] || 'Loading')} · RTT ${Math.round(p.rttMs || 0)} ms${p.driftMs === null || p.driftMs === undefined ? '' : ` · drift ${p.driftMs} ms`}${p.ytDriftMs === null || p.ytDriftMs === undefined ? '' : ` · YouTube drift ${p.ytDriftMs} ms`}</span>
              </div>
              <div class="d-flex flex-wrap gap-2 flex-shrink-0 ms-2">
                <button type="button" class="btn btn-sm btn-theme-outline" data-jam-identify="${esc(p.id)}" title="Flash and beep on this device">Identify</button>
                <button type="button" class="btn btn-sm btn-theme-outline" data-jam-rename="${esc(p.id)}">Rename</button>
                <button type="button" class="btn btn-sm btn-theme-outline" data-jam-control="${esc(p.id)}">${isController ? 'Take back' : 'Hand over'}</button>
                <button type="button" class="btn btn-sm btn-theme-danger" data-jam-kick="${esc(p.id)}" data-jam-confirm="Confirm kick">Kick</button>
              </div>
            </div>`;
          }).join('') : '<div class="jam-help px-1">Nobody has joined yet.</div>'}
        </div>
`;
        const controlHtml = `
        <div class="jam-field mb-3">
          <label class="jam-label" for="jamPolicySelect">Who can control</label>
          <select class="form-select form-select-sm" id="jamPolicySelect">
            ${CONTROL_POLICIES.map((p) => `<option value="${p}" ${session?.policy === p ? 'selected' : ''}>${POLICY_LABELS[p]}</option>`).join('')}
          </select>
        </div>
        <div class="d-flex flex-column gap-2 mb-3">
          ${switchHtml('jamMuteGuestsSwitch', 'Mute audio on guests', settings.muteGuests)}
          ${switchHtml('jamWaitSwitch', 'Wait for everyone before playing', settings.waitForEveryone)}
        </div>`;
        const timingHtml = `
        <div class="jam-label">Timing</div>
        <div class="d-flex align-items-center gap-2 mb-3">
          <label class="jam-label mb-0" for="jamLeadInput">Lead time (ms, 0 = auto)</label>
          <input type="number" class="form-control form-control-sm jam-number-input" id="jamLeadInput" min="0" max="400" step="10" value="${settings.leadOverrideMs || 0}">
        </div>
        ${trimHtml(settings)}`;
        // With nobody here yet the address is the one thing the host needs, so it leads.
        const lonely = roster.length === 0;
        return `
        <div class="jam-host-layout">
          <div class="jam-host-main">
            ${lonely ? addressHtml : ''}
            ${assignmentHtml(roster, session, settings)}
            ${playersHtml}
          </div>
          <div class="jam-host-side">
            ${controlHtml}
            ${lonely ? '' : addressHtml}
            ${timingHtml}
          </div>
        </div>
        <div class="jam-danger">
          <div class="jam-label">Danger zone</div>
          <button type="button" class="btn btn-sm btn-theme-danger" id="jamStopHostBtn" data-jam-confirm="Confirm stop hosting">Stop hosting</button>
        </div>`;
    }

    function clientPanel(settings) {
        const client = manager.getClient();
        const st = client?.getStatus() || {};
        const connected = st.connected;
        const stateText = !connected ? 'Reconnecting…'
            : st.loading ? 'Loading song…'
            : !st.following ? 'Detached'
            : st.song && !st.songLoaded ? 'Different song'
            : st.synced ? 'In sync' : 'Syncing clock…';
        return `
        <div class="jam-card mb-3">
          <div class="fw-semibold">${connected ? `Connected to ${esc(st.hostName)}` : 'Connection lost'}</div>
          <div class="jam-help mt-1">You're ${esc(settings.name)}</div>
          <div class="jam-help mt-1">${esc(stateText)}${connected ? ` · RTT ${Math.round(st.rttMs || 0)} ms` : ''}${st.driftMs === null || st.driftMs === undefined ? '' : ` · drift ${Math.round(st.driftMs)} ms`}${st.ytDriftMs === null || st.ytDriftMs === undefined ? '' : ` · YouTube drift ${st.ytDriftMs} ms`}</div>
          ${st.song ? `<div class="jam-help mt-1">Song: ${esc(st.song.title)}</div>` : ''}
        </div>
        <div class="d-flex flex-wrap gap-2 mb-3">
          <button type="button" class="btn btn-sm ${st.following ? 'btn-theme-outline' : 'btn-theme-primary'}" id="jamFollowBtn">${st.following ? 'Detach' : 'Rejoin host'}</button>
          ${st.controllerId && st.canControl && st.policy !== 'anyone'
            ? '<button type="button" class="btn btn-sm btn-theme-outline" id="jamReleaseBtn">Release control</button>'
            : (st.policy === 'anyone' ? '' : '<button type="button" class="btn btn-sm btn-theme-outline" id="jamRequestBtn">Request control</button>')}
          ${st.canControl ? '<button type="button" class="btn btn-sm btn-theme-outline" id="jamShareSongBtn">Share a song</button>' : ''}
          ${connected && st.songLoaded ? '<button type="button" class="btn btn-sm btn-theme-outline" id="jamSaveSongBtn">Save to library</button>' : ''}
        </div>
        ${trimHtml(settings)}
        <div class="d-flex flex-column gap-2 mb-3">
          ${switchHtml('jamSmoothSwitch', 'Smooth drift correction', settings.smoothDrift !== false)}
          ${switchHtml('jamAlwaysSaveSwitch', 'Always save jam songs to my library', settings.alwaysSaveSongs)}
        </div>
        <div class="jam-danger">
          <div class="jam-label">Danger zone</div>
          <button type="button" class="btn btn-sm btn-theme-danger" id="jamLeaveBtn" data-jam-confirm="Confirm leave">Leave</button>
        </div>`;
    }

    function render() {
        updatePill();
        if (!isOpen()) return;
        const settings = manager.getSettings();
        const role = manager.getRole();
        backdrop.querySelector('.jam-modal-card').classList.toggle('jam-modal-wide', role === 'host');
        // Preserve focus / typed values across re-renders triggered by status ticks.
        const active = document.activeElement;
        if (role === 'off') {
            if (active && backdrop.contains(active) && active.tagName === 'INPUT' && body.querySelector('#jamAddrInput')) {
                // Don't clobber the form while typing.
                if (body.dataset.role === 'off') return;
            }
            body.innerHTML = idlePanel(settings);
        } else if (role === 'host') {
            if (active && backdrop.contains(active) && ['INPUT', 'SELECT'].includes(active.tagName) && body.dataset.role === 'host') return;
            body.innerHTML = hostPanel(settings);
            drawQr();
        } else {
            if (active && backdrop.contains(active) && active.tagName === 'INPUT' && body.dataset.role === 'client') return;
            body.innerHTML = clientPanel(settings);
        }
        body.dataset.role = role;
    }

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

    async function drawQr() {
        const el = body.querySelector('#jamQr');
        if (!el) return;
        try {
            await loadQrLib();
            const qr = globalThis.qrcode(0, 'M');
            qr.addData(el.dataset.url);
            qr.make();
            el.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
        } catch (_) {
            el.remove();
        }
    }

    function updatePill() {
        if (!pillBtn || !pillLabel) return;
        const role = manager.getRole();
        let text = isJamWebGuest() ? 'Join the jam' : 'Host or join on your network';
        let cls = '';
        if (role === 'host') {
            const n = manager.getHost()?.getRoster().length || 0;
            text = starting ? 'Starting…' : `Hosting · ${n}`;
            cls = 'jam-active';
        } else if (role === 'client') {
            const st = manager.getClient()?.getStatus() || {};
            if (!st.connected) text = 'Reconnecting…';
            else {
                const drift = st.driftMs;
                text = st.loading ? 'Loading…' : !st.following ? 'Detached' : !st.synced ? 'Syncing…' : (drift !== null && drift !== undefined && Math.abs(drift) > 60 ? 'Out of sync' : 'In sync');
                if (st.canControl) text += ' · Control';
                text += ` · ${Math.round(st.rttMs || 0)} ms`;
            }
            cls = 'jam-active';
        }
        pillLabel.textContent = text;
        pillBtn.classList.toggle('jam-active', Boolean(cls));
        pillBtn.title = role === 'off' ? 'Jam mode (play together)' : `Jam mode: ${text}`;
    }

    function setRequests(list) {
        requests = list;
        if (!requests.length) {
            requestCard.style.display = 'none';
            requestCard.innerHTML = '';
            return;
        }
        requestCard.innerHTML = requests.map((r) => `
          <div class="jam-request-row">
            <span class="small"><strong>${esc(r.name)}</strong> wants control${r.reason ? `: ${esc(r.reason)}` : ''}</span>
            <div class="d-flex gap-2 flex-shrink-0">
              <button type="button" class="btn btn-sm btn-theme-primary" data-jam-allow="${esc(r.id)}">Allow</button>
              <button type="button" class="btn btn-sm btn-theme-outline" data-jam-deny="${esc(r.id)}">Deny</button>
            </div>
          </div>`).join('');
        requestCard.style.display = 'flex';
    }

    function setStarting(on) {
        starting = on;
        updatePill();
    }

    // ---- Events ------------------------------------------------------------

    async function runDiscover() {
        discovering = true;
        render();
        try { discovered = await manager.discover(2500); } catch (_) { discovered = []; }
        discovering = false;
        body.dataset.role = '';
        render();
    }

    body.addEventListener('click', async (e) => {
        const t = e.target.closest('button');
        if (!t) return;
        const settings = manager.getSettings();
        // Destructive buttons need a second press within a few seconds.
        if (t.dataset.jamConfirm && t.dataset.armed !== '1') {
            const label = t.textContent;
            t.dataset.armed = '1';
            t.textContent = t.dataset.jamConfirm;
            setTimeout(() => { if (t.isConnected) { t.dataset.armed = ''; t.textContent = label; } }, 4000);
            return;
        }
        if (t.dataset.jamTab) { tab = t.dataset.jamTab; body.dataset.role = ''; render(); return; }
        if (t.dataset.jamCopy !== undefined) {
            const toastMod = await import('../utils/toast.js');
            try {
                await navigator.clipboard.writeText(t.dataset.jamCopy);
                toastMod.showToast('Address copied.', 'success');
            } catch (_) {
                toastMod.showToast('Could not copy the address.', 'info');
            }
            return;
        }
        if (t.dataset.jamQr !== undefined) {
            qrUrl = qrUrl === t.dataset.jamQr ? null : t.dataset.jamQr;
            body.dataset.role = '';
            render();
            return;
        }
        if (t.id === 'jamDiscoverBtn') { runDiscover(); return; }
        if (t.dataset.jamJoinFound !== undefined) {
            const h = discovered[Number(t.dataset.jamJoinFound)];
            const pin = body.querySelector('#jamJoinPinInput')?.value || '';
            if (h) { await manager.join(`${h.addr}:${h.port}`, pin); afterJoin(); }
            return;
        }
        if (t.id === 'jamJoinBtn') {
            const addr = isJamWebGuest() ? location.host : body.querySelector('#jamAddrInput')?.value.trim();
            const pin = body.querySelector('#jamJoinPinInput')?.value.trim();
            if (addr) { await manager.join(addr, pin); afterJoin(); }
            return;
        }
        if (t.id === 'jamStartHostBtn') {
            await manager.startHosting();
            body.dataset.role = '';
            render();
            return;
        }
        if (t.id === 'jamStopHostBtn') { await manager.stopHosting(); body.dataset.role = ''; render(); return; }
        if (t.id === 'jamLeaveBtn') { await manager.leave(); body.dataset.role = ''; render(); return; }
        const host = manager.getHost();
        const client = manager.getClient();
        if (t.dataset.jamRule) {
            const key = t.dataset.jamRule;
            const raw = t.dataset.jamValue;
            const value = key === 'assignedViewOnly' ? raw === 'own' : raw;
            host?.updateTracks({ [key]: value });
            updateSetting(key, value);
            body.dataset.role = '';
            render();
            return;
        }
        if (t.dataset.jamListening) {
            const key = t.dataset.jamListening;
            host?.setListening(key, !host.getSession().listeners?.includes(key));
            body.dataset.role = '';
            render();
            return;
        }
        if (t.dataset.jamAssign) {
            const key = t.dataset.jamAssign;
            const idx = Number(t.dataset.jamTrack);
            const cur = host?.getSession().trackAssignments?.[key] || [];
            host?.setTrackAssignment(key, cur.includes(idx) ? cur.filter((i) => i !== idx) : [...cur, idx].sort((a, b) => a - b));
            body.dataset.role = '';
            render();
            return;
        }
        if (t.dataset.jamIdentify) { host?.identify(t.dataset.jamIdentify); return; }
        if (t.dataset.jamRename) { renamingId = t.dataset.jamRename; body.dataset.role = ''; render(); body.querySelector('#jamRenameInput')?.focus(); return; }
        if (t.dataset.jamRenameCancel !== undefined) { renamingId = null; body.dataset.role = ''; render(); return; }
        if (t.dataset.jamRenameSave) { saveRename(t.dataset.jamRenameSave); return; }
        if (t.dataset.jamKick) { host?.kick(t.dataset.jamKick); return; }
        if (t.dataset.jamControl) {
            const session = host?.getSession();
            if (session?.controllerId === t.dataset.jamControl) host.revokeControl();
            else host?.grantControl(t.dataset.jamControl);
            body.dataset.role = '';
            render();
            return;
        }
        if (t.id === 'jamFollowBtn') {
            const st = client?.getStatus();
            if (st?.following) client.setFollowing(false); else client?.rejoin();
            body.dataset.role = '';
            render();
            return;
        }
        if (t.id === 'jamRequestBtn') { client?.requestControl(); return; }
        if (t.id === 'jamReleaseBtn') { client?.releaseControl(); return; }
        if (t.id === 'jamSaveSongBtn') {
            const saved = client?.saveCurrentSongToLibrary();
            const toastMod = await import('../utils/toast.js');
            toastMod.showToast(saved ? 'Song saved to your library.' : 'This song is already in your library.', saved ? 'success' : 'info');
            return;
        }
        if (t.id === 'jamShareSongBtn') {
            const input = document.createElement('input');
            input.type = 'file';
            // Android's and iOS's pickers grey out extensions they have no MIME type for (Guitar Pro), so no filter there
            if (!/Android/i.test(navigator.userAgent) && !isIOSDevice()) input.accept = [...JAM_SONG_EXTENSIONS, 'mpak'].map((ext) => `.${ext}`).join(',');   // a .mpak is unpacked before it is sent
            input.onchange = () => { if (input.files?.[0]) client?.openSongAsController(input.files[0]); };
            input.click();
            return;
        }
        if (t.dataset.jamTrim) {
            const next = Math.max(-1000, Math.min(1000, (settings.trimMs || 0) + Number(t.dataset.jamTrim)));
            updateSetting('trimMs', next);
            body.querySelector('#jamTrimRange').value = String(next);
            body.querySelector('#jamTrimValue').textContent = String(next);
        }
    });

    body.addEventListener('input', (e) => {
        if (e.target.id === 'jamTrimRange') {
            const v = Number(e.target.value);
            updateSetting('trimMs', v);
            body.querySelector('#jamTrimValue').textContent = String(v);
        }
        if (e.target.id === 'jamNameInput') updateSetting('name', e.target.value.trim() || 'MajesticTab');
        if (e.target.id === 'jamPinInput') updateSetting('pin', e.target.value.trim());
        if (e.target.id === 'jamLeadInput') updateSetting('leadOverrideMs', Math.max(0, Math.min(400, Number(e.target.value) || 0)));
    });

    body.addEventListener('change', (e) => {
        const id = e.target.id;
        if (id === 'jamPolicySelect') { manager.getHost()?.setPolicy(e.target.value); updateSetting('policy', e.target.value); }
        if (id === 'jamLockSwitch') manager.getHost()?.setLocked(e.target.checked);
        if (id === 'jamMuteGuestsSwitch') { manager.getHost()?.setMuteGuests(e.target.checked); updateSetting('muteGuests', e.target.checked); }
        if (id === 'jamWaitSwitch') updateSetting('waitForEveryone', e.target.checked);
        if (id === 'jamSmoothSwitch') updateSetting('smoothDrift', e.target.checked);
        if (id === 'jamAlwaysSaveSwitch') updateSetting('alwaysSaveSongs', e.target.checked);
    });

    requestCard.addEventListener('click', (e) => {
        const t = e.target.closest('button');
        if (!t) return;
        const host = manager.getHost();
        if (t.dataset.jamAllow) host?.resolveRequest(t.dataset.jamAllow, true);
        if (t.dataset.jamDeny) host?.resolveRequest(t.dataset.jamDeny, false);
    });

    pillBtn?.addEventListener('click', () => (isOpen() ? close() : open()));
    backdrop.querySelector('#jamModalCloseBtn').addEventListener('click', close);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isOpen()) close(); });
    body.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.dataset?.jamRenameFor) saveRename(e.target.dataset.jamRenameFor);
    });

    return { open, close, render, setRequests, setStarting };
}
