// Show or hide the cursor over the notes (Guitar Pro cursor, text reading marker, PDF marker) in every layout.
// Settings, Reading holds the default (scoreCursorDefaultRadio); View changes the open song (scoreCursorRadio).
import { getSongPref, setSongPref } from './viewPrefs.js';

const KEY = 'showScoreCursor';

export function getDefaultShowScoreCursor() {
    return localStorage.getItem(KEY) !== 'false';
}

export const getShowScoreCursor = () => getSongPref('cursor') ?? getDefaultShowScoreCursor();

export function syncScoreCursor() {
    const show = getShowScoreCursor();
    document.body.classList.toggle('cursor-off', !show);
    const check = (name, on) => document.querySelectorAll(`input[name="${name}"]`).forEach((r) => {
        r.checked = r.value === (on ? 'show' : 'hide');
    });
    check('scoreCursorRadio', show);
    check('scoreCursorDefaultRadio', getDefaultShowScoreCursor());
}

export function setDefaultShowScoreCursor(show) {
    localStorage.setItem(KEY, show ? 'true' : 'false');
    syncScoreCursor();
}

export function initScoreCursor() {
    syncScoreCursor();
    document.querySelectorAll('input[name="scoreCursorDefaultRadio"]').forEach((r) => {
        r.addEventListener('change', () => { if (r.checked) setDefaultShowScoreCursor(r.value === 'show'); });
    });
    document.querySelectorAll('input[name="scoreCursorRadio"]').forEach((r) => {
        r.addEventListener('change', () => {
            if (!r.checked) return;
            setSongPref('cursor', r.value === 'show', getDefaultShowScoreCursor());
            syncScoreCursor();
        });
    });
}
