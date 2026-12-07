// syncReport.js
// The history of what recent syncs did and the quiet line auto sync shows. The reports are built by storage/treeSync.js.
// Pure: no DOM, no storage of its own, so it runs under node. A report is stored as the last 20 per device; it is never synced
// and its key is not in BACKUP_SETTINGS_KEYS.

import { treeSummary } from './syncTreeView.js';

export const REPORT_HISTORY_KEY = 'majestictab_sync_reports';
export const REPORT_HISTORY_MAX = 20;
/** Entries kept per stored report, so 20 reports of a large first sync stay small. The counts always cover all of them. */
export const REPORT_STORED_ENTRIES_MAX = 300;

/** True when the sync changed something a person would want to hear about. Songs only listed or fetched for offline do not count. */
export function reportHasChanges(report) {
    const c = report?.counts || {};
    return Boolean(c.sent || c.received || c.merged || c.removedHere || c.removedThere || c.conflicts || c.failed);
}

/** The one quiet line auto sync shows. Null when nothing changed. */
export function quietLine(report, where = 'the cloud') {
    if (!reportHasChanges(report)) return null;
    const s = treeSummary(report.counts, where);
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
        return Array.isArray(v) ? v.filter((r) => r?.tree && Array.isArray(r.entries)) : [];   // reports of the earlier pack sync are not shown
    } catch (_) { return []; }
}

export function recordReport(storage, report, key = REPORT_HISTORY_KEY) {
    try { storage.setItem(key, JSON.stringify(addToHistory(loadHistory(storage, key), report))); } catch (_) {}
}
