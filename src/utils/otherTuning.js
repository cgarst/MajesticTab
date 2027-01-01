// otherTuning.js
// "Other tuning" in a tuning list (the Guitar panel's Your tuning, and Settings, Default tuning): a field for the notes
// of a tuning the list lacks.
import { parseTypedTuning, rememberOtherTuning } from './tuningUtils.js';

export const OTHER_TUNING = '__other';

let fields = 0;

/** Adds the field after `select`. `open` shows it, `close` hides it, and `onSet` gets the tuning's id. */
export function addOtherTuningField(select, { getMode, onSet }) {
    const id = `otherTuning${++fields}`;
    const field = document.createElement('div');
    field.className = 'tuning-custom tuning-other';
    field.hidden = true;
    field.innerHTML = `<label class="form-label mb-0" for="${id}">Notes, lowest string first</label>
      <input type="text" class="form-control form-control-sm" id="${id}" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" aria-describedby="${id}Error">
      <div class="tuning-custom-error" id="${id}Error" role="alert" hidden></div>
      <button type="button" class="tuning-text-action">Set tuning</button>`;
    select.after(field);
    const input = field.querySelector('input');
    const error = field.querySelector('.tuning-custom-error');
    const set = () => {
        const mode = getMode();
        const tuning = parseTypedTuning(input.value, mode);
        error.hidden = Boolean(tuning);
        if (!tuning) {
            error.textContent = mode === 'bass' ? 'Enter four to six notes, such as C G D A.' : 'Enter six to eight notes, such as C G C G C E.';
            return;
        }
        rememberOtherTuning(tuning, mode);
        field.hidden = true;
        onSet(tuning);
    };
    field.querySelector('button').addEventListener('click', set);
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); set(); }
    });
    return {
        open() {
            input.placeholder = getMode() === 'bass' ? 'C G D A' : 'C G C G C E';
            input.value = '';
            error.hidden = true;
            field.hidden = false;
            input.focus();
        },
        close() { field.hidden = true; }
    };
}
