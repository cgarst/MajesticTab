// pathMoveModel.js
// The words of the folder library's edit, move and delete of a path song (storage/pathMove.js). Pure, tested in node; the dialog is pathMoveDialog.js.
// Sentence case, no "&" (agents/ui-copy.md). A move is confirmed in a second step that says what changes; a delete says what is removed and that it cannot be undone.
import { formatSize, plural } from './pathFilesModel.js';

/** Why a plan was refused, as a sentence the person can act on. */
export const PLAN_PROBLEM_TEXT = Object.freeze({
    'same-path': 'That is the name it already has.',
    exists: 'Something with that name is already in the library. Choose another name.',
    'parent-is-file': 'A file in the library already has part of that name. Choose another name.',
    'into-itself': 'It cannot be moved into itself.',
    depth: 'That name cannot be used here.',
    reserved: 'That name is kept for the library.',
    book: 'A book is changed in Manage files.',
    'nothing-there': 'The files are not in the library any more.',
    'not-a-song': 'Only a song can be deleted here.',
    'holds-other-songs': 'This folder holds other songs. Delete them one at a time.',
    'not-a-book': 'Only a book can be removed here.',
});
const NAME_TEXT = 'That name cannot be used. Leave out slashes and these characters: : * ? " < > |';

export function planProblemText(problems = []) {
    for (const p of problems) {
        if (PLAN_PROBLEM_TEXT[p]) return PLAN_PROBLEM_TEXT[p];
        if (String(p).startsWith('name:')) return NAME_TEXT;
    }
    return 'That cannot be done.';
}

const where = (path) => path.split('/').join(' / ');

/** The second step of a move: what moves and what follows it. */
export function moveSummary(plan) {
    const songs = plan.songs?.length || 0;
    const what = plan.level === 'song' ? plural(plan.count, 'file', 'files') : `${plural(songs, 'song', 'songs')} (${plural(plan.count, 'file', 'files')})`;
    return {
        title: `Move to ${where(plan.to)}?`,
        lines: [
            `${what}, ${formatSize(plan.bytes)}, move from ${where(plan.from)}.`,
            'Setlists, recents and pins that use it follow. Each file is checked after it is copied, and nothing is removed until it is.',
        ],
        confirm: 'Move',
        back: 'Back',
    };
}

/** The second step when the name belongs to another song: the two become one (storage/songCombine.js). */
export function combineSummary(plan, title) {
    const lines = [plan.count ? `${plural(plan.count, 'file', 'files')}, ${formatSize(plan.bytes)}, move into ${where(plan.to)}.` : `Everything is already in ${where(plan.to)}.`];
    if (plan.same.length) lines.push(`${plural(plan.same.length, 'file that is', 'files that are')} in both is kept once.`);
    lines.push('Details that one song is missing come from the other. Where both have one, the song already there keeps its own, except what you typed here.');
    return { title: `Combine with "${title}"?`, lines, confirm: 'Combine', back: 'Back' };
}

/** The second step when the name belongs to another album or artist: the two merge into one (storage/folderMerge.js). */
export function mergeSummary(plan, title) {
    const songs = plan.songs?.length || 0;
    const what = `${plural(songs, 'song', 'songs')} (${plural(plan.count, 'file', 'files')})`;
    const lines = [
        plan.count
            ? `${what}, ${formatSize(plan.bytes)}, move from ${where(plan.from)} into ${where(plan.to)}.`
            : `Everything in ${where(plan.from)} is already in ${where(plan.to)}.`,
    ];
    if (plan.combineCount) lines.push(`${plural(plan.combineCount, 'song already there is', 'songs already there are')} combined, keeping files from both.`);
    lines.push('Setlists, recents and pins that use them follow. Each file is checked after it is copied, and nothing is removed until it is.');
    return { title: `Merge into "${title}"?`, lines, confirm: 'Merge', back: 'Back' };
}

/** The confirmation of a delete. */
export function deleteSummary(plan, title) {
    const packs = plan.packs ? ` It includes ${plural(plan.packs, 'pack', 'packs')}.` : '';
    return {
        title: `Delete "${title}"?`,
        lines: [`This deletes its folder, ${plural(plan.count, 'file', 'files')} and ${formatSize(plan.bytes)}, from your library.${packs} It cannot be undone.`],
        confirm: 'Delete files',
        back: 'Cancel',
    };
}

/** The note before a book is removed: its folder goes with every song made from its pages (each named), and their mappings. */
export function deleteBookSummary(plan, title) {
    const slices = (plan.slices || []).map((p) => p.slice(p.lastIndexOf('/') + 1));
    const lines = [`This removes the book's folder, ${plural(plan.count, 'file', 'files')} and ${formatSize(plan.bytes)}, from your library. It cannot be undone.`];
    if (slices.length) {
        const shown = slices.length > 8 ? `${slices.slice(0, 8).join(', ')} and ${slices.length - 8} more` : slices.join(', ');
        lines.push(`${plural(slices.length, 'song made from its pages goes', 'songs made from its pages go')} with it: ${shown}.`);
    }
    if (plan.mappings) lines.push(`${plural(plan.mappings, 'mapping goes', 'mappings go')} with them.`);
    return { title: `Remove "${title}"?`, lines, confirm: 'Remove book', back: 'Cancel' };
}

/** The toast or status after a move or delete. `out` is applyMove, applyDelete or a refused plan. */
export function resultText(out, { what = 'move', title = '' } = {}) {
    if (out?.ok) {
        const warn = out.warnings?.length ? ` ${plural(out.warnings.length, 'list', 'lists')} could not be updated.` : '';
        return { kind: warn ? 'info' : 'success', text: (what === 'delete' ? `Deleted "${title}".` : `Moved "${title}".`) + warn };
    }
    switch (out?.reason) {
        case 'not-confirmed': return { kind: 'danger', text: 'Nothing was changed.' };
        case 'plan': return { kind: 'danger', text: planProblemText(out.problems) };
        case 'changed': return { kind: 'danger', text: 'A file changed in the meantime. Nothing was lost. Try again.' };
        case 'exists': return { kind: 'danger', text: PLAN_PROBLEM_TEXT.exists };
        default: break;
    }
    if (what === 'delete') return { kind: 'danger', text: out?.deleted?.length ? `Some files could not be deleted. ${plural(out.kept?.length || 0, 'file', 'files')} are still in the library.` : 'Nothing was deleted.' };
    if (out?.stuck?.length) return { kind: 'danger', text: `Some files could not be put back. ${plural(out.stuck.length, 'file', 'files')} are in ${out.to ? where(out.to) : 'the new folder'}.` };
    return { kind: 'danger', text: 'Nothing was moved. No files were lost.' };
}

export const NAMES_NOT_SAVED = 'The album name was not saved in every song, so nothing was moved';
export const FACTS_NOT_SAVED = 'The track number and year were not saved';
export const FACTS_BAD_TRACK = 'The track number must be a whole number from 1 to 999.';
export const FACTS_BAD_YEAR = 'The year must be four digits, such as 1998.';
export const FACTS_BAD_DISC = 'The CD number must be a whole number from 1 to 99.';

/** The track number and year typed in Edit song: { trackNumber, year } (null = empty) or { error }. `disc` is in the answer only when the form has a CD number. Pure. */
export function parseFacts({ track = '', year = '', disc } = {}) {
    const t = String(track).trim(), y = String(year).trim();
    if (t && !/^\d{1,3}$/.test(t)) return { error: FACTS_BAD_TRACK };
    if (y && !/^\d{4}$/.test(y)) return { error: FACTS_BAD_YEAR };
    const trackNumber = t ? Number(t) : null, yr = y ? Number(y) : null;
    if (trackNumber === 0) return { error: FACTS_BAD_TRACK };
    if (yr !== null && yr < 1000) return { error: FACTS_BAD_YEAR };
    if (disc === undefined) return { trackNumber, year: yr };
    const d = String(disc).trim();
    if (d && (!/^\d{1,2}$/.test(d) || Number(d) === 0)) return { error: FACTS_BAD_DISC };
    return { trackNumber, year: yr, disc: d ? Number(d) : null };
}

/** True when the typed track, year or CD number differs from what the song has now (a song with no CD number is on CD 1). */
export const factsChanged = (facts, song) => (facts.trackNumber ?? null) !== (song?.trackNumber ?? null) || (facts.year ?? null) !== (song?.year ?? null)
    || (facts.disc !== undefined && (facts.disc ?? 1) !== (song?.mediumNumber ?? 1));
