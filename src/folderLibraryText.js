// folderLibraryText.js
// The words the folder library adds to backup, restore and export (wiring step 6 UI). Pure strings, no DOM, so they run under node.
// Each function returns '' (or an empty list) when the folder library played no part, so a caller can append the result without a flag check and the
// old text stays exactly as it was. Words follow agents/ui-copy.md: sentence case, "mapping" for audio or video to score, "sync" only for cloud sync.
// The export-warning wording is PROPOSED and waits for the user's approval (NEEDS-DECISION.md, wiring step 6).
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const EXPECTED_SKIPS = new Set(['a system file', 'not part of the song tree', "another device's recents", 'recents are kept in cache']);

/** After a backup: the part about the library folders, to follow the existing text. { text, warn }. */
export function backupTreeNote(made) {
    const n = made?.summary?.treeFiles;
    if (n === undefined) return { text: '', warn: false };
    const unread = (made.treeSkipped || []).filter((s) => !EXPECTED_SKIPS.has(s.reason));
    const text = ` · ${plural(n, 'library file')}${unread.length ? ` · ${plural(unread.length, 'library file')} could not be read: ${unread.slice(0, 3).map((s) => s.path).join(', ')}${unread.length > 3 ? '…' : ''}` : ''}`;
    return { text, warn: unread.length > 0 };
}

/** On the screen that asks before restoring: the library files in the backup (empty for a backup without a tree). */
export function restoreInspectNote(info) {
    return info?.treeFiles ? plural(info.treeFiles, 'library file') : '';
}

/** After a restore: parts to add to the result line, and whether anything needs a second look. { parts, warn } */
export function restoreTreeParts(r) {
    const parts = [];
    let warn = false;
    if (r?.tree) {
        const c = r.tree.counts;
        if (c.added) parts.push(`${plural(c.added, 'library file')} restored`);
        if (c.kept) parts.push(`${c.kept} already here and different, kept`);
        if (c.skipped) parts.push(`${plural(c.skipped, 'library file')} skipped`);
        if (c.failed) { parts.push(`${plural(c.failed, 'library file')} could not be restored`); warn = true; }
    } else if (r?.treeSkipped) {
        parts.push(`${plural(r.treeSkipped, 'library file')} left in the backup. Turn on the folder library to restore them`);
        warn = true;
    }
    return { parts, warn };
}

const WARNING_WORDS = {
    'alternates-not-exported': () => 'Alternate scores are not included.',
    'score-format-unknown': () => 'A score in a format the pack cannot hold was left out.',
    'score-hash-differs': () => 'A score file did not match its record and was left out.',
    'score-unreadable': () => 'A score file could not be read.',
    'score-skipped': () => 'A score could not be read and was left out.',
    'book-pdf-whole': () => 'This song comes from a book, so the whole book PDF is included with its page range.',
    'sync-score-missing': () => 'A mapping belongs to a score that is not included, so it was left out.',
    'sync-invalid': () => 'A mapping was not valid and was left out.',
    'syncFrom-dropped': () => 'A recording that shared another recording’s mapping now has none.',
    'source-not-exported': () => 'A recording source of a kind the pack cannot hold was left out.',
    'source-skipped': () => 'An audio file could not be read and was left out.',
    'recording-skipped': () => 'A recording had nothing that could be included and was left out.',
};

/** Sentences for export warnings, each kind once. */
export function exportWarningSentences(warnings = []) {
    const seen = new Set(), out = [];
    for (const w of warnings) {
        const s = (WARNING_WORDS[w.code] || (() => 'Something could not be included.'))();
        if (!seen.has(s)) { seen.add(s); out.push(s); }
    }
    return out;
}

/** The one line shown after a single export that had warnings (a toast), or '' when there were none. */
export function exportWarningLine(warnings = []) {
    const n = exportWarningSentences(warnings).length;
    if (!n) return '';
    return n === 1 ? exportWarningSentences(warnings)[0] : 'Exported, but some details could not be included.';
}
