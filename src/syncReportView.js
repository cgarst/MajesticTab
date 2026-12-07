// syncReportView.js
// HTML for the list of recent syncs (one report's body is syncTreeView.treeReportBody). Builds strings only (no DOM,
// no storage), with the escaping and size formatting passed in, so it runs under node. syncUi.js puts the result on screen.
import { treeSummary } from './syncTreeView.js';

function whenText(at) {
    try { return new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); } catch (_) { return ''; }
}

/** The recent syncs, newest first, one row each. Each row opens that report. */
export function historyHtml(history, { where = 'the cloud', escape = String } = {}) {
    if (!history.length) return '<p class="sync-hint">No syncs recorded on this device yet.</p>';
    return `<ul class="sync-report-list">${history.map((r, i) => {
        const text = treeSummary(r.counts || {}, where) || 'Nothing changed';
        return `<li><button type="button" class="sync-report-open" data-sync-action="open-report:${i}"><span class="sync-report-name">${escape(whenText(r.at))}</span><span class="sync-hint">${escape(`${r.source === 'auto' ? 'Automatic' : 'Manual'} · ${text}`)}</span></button></li>`;
    }).join('')}</ul>`;
}

export { whenText };
