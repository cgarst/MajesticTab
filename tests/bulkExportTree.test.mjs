// Run with: node --test tests/bulkExportTree.test.mjs
// Wiring step 6 UI: bulk export of the folder library (real folder library over a fake IndexedDB) and the words of export, backup and restore. Nothing here was looked at in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTestFolderLibrary as createFolderLibrary, inExportApp } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { runPackExport, packExportStatus, packExportDetails, exportArtists } from '../src/bulkExport/bulkExportTree.js';
import { backupTreeNote, restoreInspectNote, restoreTreeParts, exportWarningSentences, exportWarningLine } from '../src/folderLibraryText.js';

const enc = new TextEncoder();
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const noPack = async () => { throw new Error('no pack'); };

async function library() {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack, deviceId: 'd1' });
    const st = createIndexedDbStore(fake); await st.open({ create: true });
    await st.write('Band/Album/One/one.gp5', enc.encode('score one')); await st.write('Band/Album/One/take.flac', enc.encode('audio'));
    await st.write('Band/Album/Two/two.gp5', enc.encode('score two'));
    await st.write('Band/Album/Audio only/take.flac', enc.encode('audio'));
    await lib.refresh();
    await lib.recordOpen('Band/Album/One', null);
    return lib;
}
const namesOf = (r) => r.files.map((f) => f.name).sort();

test('song packs: one .mpak per song; a song with no score is listed as failed, the rest are exported', () => inExportApp(async () => {
        const lib = await library();
        const r = await runPackExport({ lib });
        assert.deepEqual(namesOf(r), ['Band - One.mpak', 'Band - Two.mpak']);
        assert.equal(r.exported, 2); assert.equal(r.failed.length, 1);
        assert.equal(packExportStatus(r), 'Exported 2 songs, 1 could not be exported');
        assert.match(packExportDetails(r)[0], /^Band\/Album\/Audio only: nothing to export/);
}));

test('artist filter: only that artist is exported', () => inExportApp(async () => {
        const lib = await library();
        assert.deepEqual(exportArtists(lib), [{ name: 'Band', songs: 3 }]);
        assert.equal((await runPackExport({ lib, artist: 'Band' })).exported, 2);
        assert.equal((await runPackExport({ lib, artist: 'Nobody' })).empty, true);
}));

test('cancelling stops the export without files; an empty library says so; flag off exports nothing', () => inExportApp(async () => {
        const lib = await library();
        const ctl = new AbortController();
        const r = await runPackExport({ lib, signal: ctl.signal, onProgress: () => ctl.abort() });
        assert.equal(r.cancelled, true); assert.equal(packExportStatus(r), 'Export cancelled');
        const off = createFolderLibrary({ storage: flag(false), ...createFakeIndexedDb() });
        const none = await runPackExport({ lib: off });
        assert.equal(none.empty, true); assert.equal(packExportStatus(none), 'No songs to export');
}));

test('backup, inspection and restore words: empty with no library files, so the old text is unchanged', () => {
    assert.deepEqual(backupTreeNote({ summary: { packs: 3 } }), { text: '', warn: false });
    assert.equal(restoreInspectNote({ songs: 1 }), '');
    assert.deepEqual(restoreTreeParts({ songs: 1 }), { parts: [], warn: false });
    assert.deepEqual(backupTreeNote({ summary: { treeFiles: 12 }, treeSkipped: [{ path: '.DS_Store', reason: 'a system file' }] }), { text: ' · 12 library files', warn: false });
    const bad = backupTreeNote({ summary: { treeFiles: 1 }, treeSkipped: [{ path: 'A/B/C/x.flac', reason: 'disk error' }] });
    assert.equal(bad.warn, true); assert.match(bad.text, /1 library file could not be read: A\/B\/C\/x\.flac/);
    assert.equal(restoreInspectNote({ treeFiles: 1 }), '1 library file');
    assert.deepEqual(restoreTreeParts({ tree: { counts: { added: 2, kept: 1, skipped: 0, failed: 1, unchanged: 3 } } }), { parts: ['2 library files restored', '1 already here and different, kept', '1 library file could not be restored'], warn: true });
    assert.deepEqual(restoreTreeParts({ treeSkipped: 4 }), { parts: ['4 library files left in the backup. Turn on the folder library to restore them'], warn: true });
});

test('export warnings: one sentence per kind, one line for a single export (proposed wording)', () => {
    const w = [{ code: 'book-pdf-whole' }, { code: 'book-pdf-whole' }, { code: 'alternates-not-exported' }, { code: 'unknown-new-code' }];
    assert.equal(exportWarningSentences(w).length, 3);
    assert.equal(exportWarningLine([]), '');
    assert.equal(exportWarningLine([{ code: 'source-skipped' }]), 'An audio file could not be read and was left out.');
    assert.equal(exportWarningLine(w), 'Exported, but some details could not be included.');
});

test('call sites (source pattern): the backup card and the PDF export say what the library left out', () => {
    const back = src('backupRestore.js');
    assert.ok(back.includes('backupTreeNote(made)') && back.includes('restoreTreeParts(r)') && back.includes('restoreInspectNote(info)'));
    const exp = src('exportPdf.js');
    assert.ok(exp.includes('exportWarningLine(folderPack.warnings)'));
    for (const f of ['folderLibraryText.js', 'bulkExport/bulkExportTree.js']) assert.ok(!/https?:\/\//.test(src(f)), f);
});
