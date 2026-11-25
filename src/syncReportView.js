// syncReportView.js
// HTML for the sync report: the done view, the list of recent syncs and one past report. Builds strings only (no DOM,
// no storage), with the escaping and size formatting passed in, so it runs under node. syncUi.js puts the result on screen.
import { groupBySong, describeEntry, summarizeCounts } from './syncReport.js';
import { treeReportBody, treeSummary } from './syncTreeView.js';

const GROUP_ROWS_SHOWN = 200;

function whenText(at) {
    try { return new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); } catch (_) { return ''; }
}

/** Counts line, then songs grouped with what happened to each. */
export function reportBodyHtml(report, { where = 'the cloud', escape = String, formatBytes = (n) => `${n} B` } = {}) {
    if (report.tree) return treeReportBody(report, { where, escape, formatBytes });   // a report of the folder library's sync (flag on only); the old reports have no `tree`
    const c = report.counts || {};
    const lines = [summarizeCounts(c, where)];
    if (c.offline) lines.push(`${c.offline} downloaded for offline use`);
    if (c.listed) lines.push(`${c.listed} added to the library, files stay in ${where}`);
    const r = report.records || {};
    if (r.pulled || r.pushed || r.removedHere || r.removedThere) lines.push('Library and settings updated');
    const head = lines.filter(Boolean).map((l) => escape(l)).join('<br>');
    const groups = groupBySong(report);
    const rows = groups.slice(0, GROUP_ROWS_SHOWN).map((g) => {
        const title = g.artist ? `${g.name} · ${g.artist}` : g.name;
        const detail = g.entries.map((e) => escape(describeEntry(e, where) + (e.size && e.change !== 'failed' ? ` · ${formatBytes(e.size)}` : ''))).join('<br>');
        return `<li class="sync-report-row"><span class="sync-report-name">${escape(title)}</span><span class="sync-hint">${detail}</span></li>`;
    });
    const more = groups.length - rows.length + (report.entriesOmitted || 0);
    return { head, list: rows.length ? `<ul class="sync-report-list">${rows.join('')}</ul>${more > 0 ? `<p class="sync-hint">${more} more not listed</p>` : ''}` : '' };
}

/** The recent syncs, newest first, one row each. Each row opens that report. */
export function historyHtml(history, { where = 'the cloud', escape = String } = {}) {
    if (!history.length) return '<p class="sync-hint">No syncs recorded on this device yet.</p>';
    return `<ul class="sync-report-list">${history.map((r, i) => {
        const text = (r.tree ? treeSummary(r.counts || {}, where) : summarizeCounts(r.counts || {}, where)) || 'Nothing changed';
        return `<li><button type="button" class="sync-report-open" data-sync-action="open-report:${i}"><span class="sync-report-name">${escape(whenText(r.at))}</span><span class="sync-hint">${escape(`${r.source === 'auto' ? 'Automatic' : 'Manual'} · ${text}`)}</span></button></li>`;
    }).join('')}</ul>`;
}

export { whenText };
