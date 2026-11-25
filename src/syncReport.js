// syncReport.js
// The record of what one sync did, built from the result of applyPackSync (which keeps the plan's per-item detail).
// Pure: no DOM, no storage of its own, so it runs under node. The UI (syncUi.js, autoSync.js, the settings list) only
// formats what this module returns.
//
// Entry: { key, name, kind, change, direction, size, reason, ... }
//   action     the plan's action: upload | download | merge | delete-local | delete-remote
//   change     added | changed | removed | merged | conflict | failed
//   direction  toCloud (the cloud copy changed) | toDevice (this device's copy changed)
//   how        'offline' (files fetched for offline use; the cloud did not change), 'listed' (only the library entry
//              was taken in, files stay in the cloud); both are a sync mode doing its job
//   sentBack   a merge whose combined result was also written to the cloud
// A report is stored as the last 20 per device; it is never synced and its key is not in BACKUP_SETTINGS_KEYS.

import { treeSummary } from './syncTreeView.js';

export const REPORT_HISTORY_KEY = 'majestictab_sync_reports';
export const REPORT_HISTORY_MAX = 20;
/** Entries kept per stored report, so 20 reports of a large first sync stay small. The counts always cover all of them. */
export const REPORT_STORED_ENTRIES_MAX = 300;

const ACTION_TO_DIRECTION = { upload: 'toCloud', 'delete-remote': 'toCloud', download: 'toDevice', merge: 'toDevice', 'delete-local': 'toDevice' };

/** One applied item as a report entry. */
export function entryFromItem(item) {
    const direction = ACTION_TO_DIRECTION[item.action] || 'toDevice';
    let change;
    if (!item.ok) change = 'failed';
    else if (item.conflict) change = 'conflict';
    else if (item.action === 'merge') change = 'merged';
    else if (item.action === 'delete-local' || item.action === 'delete-remote') change = 'removed';
    else change = item.isNew ? 'added' : 'changed';
    const entry = { key: item.key, action: item.action, name: item.name || item.id || item.key, kind: item.kind, ...(item.artist ? { artist: item.artist } : {}), change, direction, size: item.size || 0 };
    if (!item.ok) entry.reason = item.reason || 'unknown error';
    else if (item.conflict) entry.reason = conflictReason(item);
    if (item.how) entry.how = item.how;
    if (item.sentBack) entry.sentBack = true;
    return entry;
}

function conflictReason(item) {
    if (item.action === 'merge') return 'changed on both sides, combined';
    if (item.action === 'upload') return 'removed in the cloud but changed here, sent again';
    if (item.action === 'download') return 'removed here but changed in the cloud, received again';
    return 'changed on both sides';
}

/**
 * @param {object} result  what applyPackSync resolved to
 * @param {{ at?: number, source?: 'manual'|'auto', target?: string }} [meta]
 */
export function buildSyncReport(result, { at = Date.now(), source = 'manual', target = '' } = {}) {
    const entries = (result?.items || []).map(entryFromItem);
    const rec = result?.records || {};
    return {
        at, source, target,
        entries,
        counts: countEntries(entries),
        records: { pulled: rec.pulled || 0, pushed: rec.pushed || 0, removedHere: rec.removedHere || 0, removedThere: rec.removedThere || 0 },
    };
}

/** Counts for the top of the report. `offline` and `listed` are kept apart from what changed in the cloud. */
export function countEntries(entries) {
    const c = { sent: 0, received: 0, merged: 0, removedHere: 0, removedThere: 0, conflicts: 0, failed: 0, offline: 0, listed: 0 };
    for (const e of entries) {
        if (e.change === 'failed') { c.failed++; continue; }
        if (e.how === 'offline') { c.offline++; continue; }
        if (e.how === 'listed') { c.listed++; continue; }
        if (e.change === 'conflict') c.conflicts++;
        if (e.action === 'merge') c.merged++;
        else if (e.action === 'delete-local') c.removedHere++;
        else if (e.action === 'delete-remote') c.removedThere++;
        else if (e.action === 'upload') c.sent++;
        else c.received++;
    }
    return c;
}

/** True when the sync changed something a person would want to hear about. Songs only listed or fetched for offline do not count. */
export function reportHasChanges(report) {
    const c = report?.counts || {};
    const r = report?.records || {};
    return Boolean(c.sent || c.received || c.merged || c.removedHere || c.removedThere || c.conflicts || c.failed || r.pulled || r.pushed || r.removedHere || r.removedThere);
}

/** Entries grouped by song name, in name order, for the done view and the history list. */
export function groupBySong(report) {
    const groups = new Map();
    for (const e of report?.entries || []) {
        if (!groups.has(e.key)) groups.set(e.key, { key: e.key, name: e.name, artist: e.artist || '', kind: e.kind, entries: [] });
        groups.get(e.key).entries.push(e);
    }
    return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Plain words for one entry, sentence case, no URLs. `where` names the cloud side ("Google Drive"). */
export function describeEntry(e, where = 'the cloud') {
    if (e.change === 'failed') return `Could not sync (${e.reason}). Will be tried again next time`;
    if (e.how === 'offline') return 'Downloaded for offline use';
    if (e.how === 'listed') return 'Added to the library, files stay in the cloud';
    switch (e.change) {
        case 'added': return e.direction === 'toCloud' ? `Sent to ${where}` : 'Received on this device';
        case 'changed': return e.direction === 'toCloud' ? `Updated in ${where}` : 'Updated on this device';
        case 'removed': return e.direction === 'toCloud' ? `Removed from ${where}` : 'Removed from this device';
        case 'merged': return e.sentBack ? `Combined with the copy in ${where}, result sent back` : `Combined with the copy in ${where}`;
        case 'conflict': return `Changed on both sides: ${e.reason}`;
        default: return '';
    }
}

/** One line for the counts, e.g. "2 received, 1 sent, 1 removed from this device". Empty when nothing changed. */
export function summarizeCounts(c, where = 'the cloud') {
    const parts = [
        c.received && `${c.received} received`,
        c.sent && `${c.sent} sent`,
        c.merged && `${c.merged} combined`,
        c.removedHere && `${c.removedHere} removed from this device`,
        c.removedThere && `${c.removedThere} removed from ${where}`,
        c.failed && `${c.failed} could not be synced`,
    ].filter(Boolean);
    return parts.join(', ');
}

/** The one quiet line auto sync shows. Null when nothing changed. */
export function quietLine(report, where = 'the cloud') {
    if (!reportHasChanges(report)) return null;
    const s = report.tree ? treeSummary(report.counts, where) : summarizeCounts(report.counts, where);   // a folder-library report has `tree` (flag on only)
    return s ? `Synced: ${s}` : 'Synced: library and settings updated';
}

// --- history (the last 20, device-local) ---

/** Returns a new list: this report first, older ones after, at most REPORT_HISTORY_MAX. Stored entries are capped. */
export function addToHistory(list, report) {
    const stored = report.entries.length > REPORT_STORED_ENTRIES_MAX
        ? { ...report, entries: report.entries.slice(0, REPORT_STORED_ENTRIES_MAX), entriesOmitted: report.entries.length - REPORT_STORED_ENTRIES_MAX }
        : report;
    return [stored, ...(Array.isArray(list) ? list : [])].slice(0, REPORT_HISTORY_MAX);
}

/** @param {{getItem: Function, setItem: Function}} storage  localStorage or a fake */
export function loadHistory(storage, key = REPORT_HISTORY_KEY) {
    try {
        const v = JSON.parse(storage.getItem(key) || '[]');
        return Array.isArray(v) ? v.filter((r) => r && Array.isArray(r.entries)) : [];
    } catch (_) { return []; }
}

export function recordReport(storage, report, key = REPORT_HISTORY_KEY) {
    try { storage.setItem(key, JSON.stringify(addToHistory(loadHistory(storage, key), report))); } catch (_) {}
}
