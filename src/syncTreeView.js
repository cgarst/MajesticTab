// syncTreeView.js
// HTML and wording for the sync of the folder library tree (wiring step 6 UI). Builds strings only (no DOM, no storage), with the escaping
// and size formatting passed in, so it runs under node. syncUi.js puts the result on screen; syncReportView.js hands a tree report here.
// Words follow agents/ui-copy.md: sentence case, "sync" only for cloud sync, no pills, plain grey text for sizes and counts joined by a middle dot.
import { describeTreeEntry } from './storage/treeSync.js';

const ROWS_SHOWN = 200;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One line of counts, e.g. "2 received, 1 sent, 1 changed on both sides and both kept". Empty when nothing changed. */
export function treeSummary(c = {}, where = 'the cloud') {
    return [
        c.received && `${c.received} received`,
        c.sent && `${c.sent} sent`,
        c.merged && `${c.merged} combined`,
        c.conflicts && `${c.conflicts} changed on both sides, both kept`,
        c.removedHere && `${c.removedHere} removed from this device`,
        c.removedThere && `${c.removedThere} removed from ${where}`,
        c.skipped && `${c.skipped} not copied`,
        c.failed && `${c.failed} could not be synced`,
    ].filter(Boolean).join(', ');
}

const lastTwo = (key) => { const parts = String(key).split('/'); return { name: parts[parts.length - 1] || key, where: parts.slice(0, -1).join(' / ') }; };

/** Files grouped by song folder: the song's name, where it is, and one line per file with what happened to it. */
export function treeReportBody(report, { where = 'the cloud', escape = String, formatBytes = (n) => `${n} B` } = {}) {
    const head = [treeSummary(report.counts, where)].filter(Boolean).map((l) => escape(l)).join('<br>');
    const groups = new Map();
    for (const e of report.entries || []) (groups.get(e.key) || groups.set(e.key, []).get(e.key)).push(e);
    const keys = [...groups.keys()].sort((a, b) => (a === '_library' ? 1 : b === '_library' ? -1 : a.localeCompare(b)));
    const rows = keys.slice(0, ROWS_SHOWN).map((key) => {
        const t = key === '_library' ? { name: 'Setlists, pins and records', where: '' } : lastTwo(key);
        const detail = groups.get(key).map((e) => escape(`${e.name}: ${describeTreeEntry(e, where)}${e.size && e.change !== 'failed' && e.change !== 'skipped' ? ` · ${formatBytes(e.size)}` : ''}`)).join('<br>');
        return `<li class="sync-report-row"><span class="sync-report-name">${escape(t.name)}${t.where ? ` · ${escape(t.where)}` : ''}</span><span class="sync-hint">${detail}</span></li>`;
    });
    const more = keys.length - rows.length + (report.entriesOmitted || 0);
    return { head, list: rows.length ? `<ul class="sync-report-list">${rows.join('')}</ul>${more > 0 ? `<p class="sync-hint">${more} more not listed</p>` : ''}` : '' };
}

/**
 * What the review says when a sync would change more than 20 songs: the title line, the note under it, and `calm` when it only adds files to the cloud
 * (the first sync of a library, such as one just converted): then it says so plainly instead of warning. `o.inCloud`: how many files of this library are
 * already in the cloud and stay there (a converted library's recordings, copied there by the conversion).
 */
export function treeReviewText(gate, report, where = 'the cloud', { inCloud = 0, formatBytes = (n) => `${n} B` } = {}) {
    const removed = (report.counts?.removedHere || 0) + (report.counts?.removedThere || 0);
    const c = report.counts || {};
    const entries = report.entries || [];
    const onlyNewThere = entries.length > 0 && !removed && !c.received && !c.merged && !c.conflicts && !c.failed && !c.skipped
        && entries.every((e) => e.change === 'listed' || (e.action === 'upload' && e.change === 'added'));
    if (onlyNewThere) {
        const bytes = entries.reduce((n, e) => n + (e.action === 'upload' ? e.size || 0 : 0), 0);
        return {
            calm: true,
            title: `This sends ${plural(gate.songs, 'song')} to ${where}`,
            note: `They are new there: song details, scores and mappings, ${formatBytes(bytes)} in all. Nothing in ${where} is changed or removed.${inCloud ? ` The ${plural(inCloud, 'recording')} already in ${where} ${inCloud === 1 ? 'is' : 'are'} not sent again.` : ''}`,
        };
    }
    return {
        title: `This changes ${plural(gate.songs, 'song')}`,
        note: removed
            ? `${plural(removed, 'file')} will be removed. A removal on one side is carried to the other. Check the list, then sync, or cancel and look at ${where} first.`
            : `Check the list, then sync, or cancel and look at ${where} first.`,
    };
}

/** The line auto sync shows when it stops because a sync would change more than 20 songs. */
export const treePausedDetail = (gate) => plural(gate.songs, 'song');
