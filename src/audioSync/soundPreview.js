// audioSync/soundPreview.js
// What Full band, Backing and Guitars (Bass) will play after a change made in Edit sounds (soundEdit.js): the three lines under each
// add form. Pure: no DOM and no storage, so every rule is tested in tests/soundPreview.test.mjs.

import { canSolo, defaultMutedIds } from './stemSet.js';
import { SLOTS, slotName } from './slots.js';

export const NOTHING = 'No recording';

/** What Edit sounds says under the three parts, `covered` being those with no recording that the Synth plays. */
export function synthNote(covered, instrumentMode = 'guitar') {
    const names = SLOTS.filter((s) => covered.includes(s)).map((s) => slotName(s, instrumentMode));
    if (!names.length) return '';
    const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
    return `On this tab, the synth plays ${list} until you add a recording.`;
}

/** The lines for a set of stems, `stems` being [{ instrument }] (an empty list stands for a split not made yet). */
export function stemPartTexts(stems, instrumentMode = 'guitar') {
    const target = instrumentMode === 'bass' ? 'bass' : 'guitar';
    // A split finds the parts only when it runs; it always looks for the guitar and the bass
    if (!stems?.length) return { original: 'All stems', backing: `Without the ${target}`, solo: `${target === 'bass' ? 'Bass' : 'Guitar'} alone` };
    const list = stems.map((s, i) => ({ ...s, audioId: String(i) }));
    const muted = defaultMutedIds(list, 'backing', instrumentMode).length;
    return {
        original: list.length === 1 ? '1 stem' : `All ${list.length} stems`,
        backing: !muted ? `All stems, no ${target} to mute` : muted === list.length ? 'Nothing left to play' : `Without the ${target}`,
        solo: canSolo(list, instrumentMode) ? `${target === 'bass' ? 'Bass' : 'Guitar'} alone` : `Not offered: needs a ${target} and one other`
    };
}

/**
 * @param {{ original?: string, backing?: string, solo?: string }} current what each part plays now (its title), if anything
 * @param {{ type: 'video'|'file'|'stems', part?: string, name?: string, alternate?: boolean, stems?: object[] }|null} change
 * @param {string} [instrumentMode] 'guitar' or 'bass'
 * @returns {{ part: string, text: string, changes: boolean }[]} one line per part, in the dock's order
 */
export function previewLines(current, change, instrumentMode = 'guitar') {
    const stems = change?.type === 'stems' ? stemPartTexts(change.stems, instrumentMode) : null;
    return SLOTS.map((part) => {
        const now = current?.[part] || NOTHING;
        if (stems) {
            // A set the third part cannot play leaves it as it was
            const offered = part !== 'solo' || !stems.solo.startsWith('Not offered');
            return { part, text: stems[part], changes: offered };
        }
        if (change && change.part === part && !change.alternate) {
            return { part, text: change.name || (change.type === 'video' ? 'The video you add' : 'The file you add'), changes: true };
        }
        return { part, text: now, changes: false };
    });
}
