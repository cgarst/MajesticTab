// audioSync/mapRow.js
// The Mapping row in the Sound panel (#mapRow): the map state of the recording that is playing, and the way into mapping
// it. The two recording bars know that state (scoreRecordingStrip.js for Guitar Pro tabs, textSync/textSync.js for text
// and PDF tabs) and report it here; the bars keep the time, the track and Earlier | Later. The row also puts the dot on
// Sound when a map needs checking, and offers Map it now after a recording is added.

import { closeAllReaderPanels } from '../utils/readerPanels.js';
import { showToast, dismissToast } from '../utils/toast.js';

const $ = (id) => (typeof document === 'undefined' ? null : document.getElementById(id));

const reports = new Map(); // by bar: only the one whose tab is open reports anything
let drawnKey = '';

const current = () => [...reports.values()].find(Boolean) || null;

/**
 * @param {'score'|'text'} bar which recording bar is reporting
 * @param {{ state: string, hint?: string, unmapped?: boolean, check?: boolean, run?: (() => void)|null }|null} report
 *   `run` opens mapping; without it the state is only shown. Null when this bar has no recording.
 */
export function reportMapping(bar, report) {
    reports.set(bar, report);
    draw();
}

function runMapping() {
    const run = current()?.run;
    if (!run) return;
    dismissToast('sound-added');
    closeAllReaderPanels();
    run();
}

/** Opens mapping for the recording that is playing, as pressing the row does. */
export const openMapping = () => runMapping();

function draw() {
    const row = $('mapRow');
    if (!row) return;
    const now = current();
    const key = now ? `${now.state}|${now.hint || ''}|${Boolean(now.run)}|${Boolean(now.check)}` : '';
    if (key === drawnKey) return;
    drawnKey = key;
    row.hidden = !now;
    $('soundToggleBtn')?.classList.toggle('map-check', Boolean(now?.check && now.run));
    if (!now) return;
    const btn = $('mapRowBtn');
    btn.disabled = !now.run;
    $('mapRowState').textContent = now.state;
    $('mapRowHint').textContent = now.hint || '';
    $('mapRowHint').hidden = !now.hint;
}

/**
 * Says that a recording was added, with Map it now once its bar reports that it has no map. The recording takes a moment
 * to load (a video searched for takes longer), so this waits for the report.
 * @param {string} message
 * @param {{ waitMs?: number, onlyIfUnmapped?: boolean }} [opts] `onlyIfUnmapped` says nothing otherwise
 */
export function offerMapping(message, { waitMs = 2500, onlyIfUnmapped = false } = {}) {
    const until = Date.now() + waitMs;
    const look = () => {
        const now = current();
        const offer = Boolean(now?.unmapped && now.run);
        if (!offer && Date.now() < until) { setTimeout(look, 200); return; }
        if (offer) showToast(message, 'success', 8000, 'sound-added', { label: 'Map it now', onClick: runMapping });
        else if (!onlyIfUnmapped) showToast(message, 'success');
    };
    // The bar that reported the recording before this one has until its next tick to take the report back
    setTimeout(look, 400);
}

export function initMapRow() {
    $('mapRowBtn')?.addEventListener('click', runMapping);
    drawnKey = '';
    draw();
}
