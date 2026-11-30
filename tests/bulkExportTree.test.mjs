// Run with: node --test tests/bulkExportTree.test.mjs
// Wiring step 6 UI: bulk export of the folder library (real folder library over a fake IndexedDB) and the words of export, backup and restore. Nothing here was looked at in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { readDirectory, bytesSource } from '../src/mpak/core/index.js';
import { runTreeExport, treeExportStatus, treeExportDetails, TREE_MODES, TREE_MODE_TEXT } from '../src/bulkExport/bulkExportTree.js';
import { backupTreeNote, restoreInspectNote, restoreTreeParts, exportWarningSentences, exportWarningLine } from '../src/folderLibraryText.js';

const enc = new TextEncoder();
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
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
const entriesOf = async (blob) => (await readDirectory(bytesSource(new Uint8Array(await blob.arrayBuffer())))).map((e) => e.name).sort();

test('song packs: one .mpak per song in one ZIP; a song with no score is listed as failed, the rest are exported', async () => {
    const lib = await library();
    const r = await runTreeExport({ lib, mode: 'packs', today: '2026-11-24' });
    assert.equal(r.filename, 'MajesticTab_Song_Packs_2026-11-24.zip');
    assert.deepEqual(await entriesOf(r.blob), ['Band/Album/One.mpak', 'Band/Album/Two.mpak']);
    assert.equal(r.exported, 2); assert.equal(r.failed.length, 1);
    assert.equal(treeExportStatus(r, 'packs'), 'Exported 2 songs, 1 could not be exported');
    assert.match(treeExportDetails(r)[0], /^Band\/Album\/Audio only: nothing to export/);
});

test('library folders: every song file at its path, no _library records', async () => {
    const lib = await library();
    const r = await runTreeExport({ lib, mode: 'files', today: '2026-11-24' });
    assert.equal(r.filename, 'MajesticTab_Library_Folders_2026-11-24.zip');
    const names = await entriesOf(r.blob);
    assert.ok(names.includes('Band/Album/One/take.flac') && names.includes('Band/Album/Two/two.gp5'));
    assert.ok(!names.some((n) => n.startsWith('_library')));
    assert.equal(treeExportStatus(r, 'files'), `Exported ${r.exported} files`);
});

test('cancelling stops the export without a file; an empty library says so; flag off exports nothing', async () => {
    const lib = await library();
    const ctl = new AbortController();
    const r = await runTreeExport({ lib, mode: 'packs', signal: ctl.signal, onProgress: () => ctl.abort() });
    assert.equal(r.cancelled, true); assert.equal(treeExportStatus(r, 'packs'), 'Export cancelled');
    const off = createFolderLibrary({ storage: flag(false), ...createFakeIndexedDb() });
    const none = await runTreeExport({ lib: off, mode: 'packs' });
    assert.equal(none.empty, true); assert.equal(treeExportStatus(none, 'files'), 'No library files found');
});

test('mode wording: sentence case, mapping for audio to score, no tab site, no URL', () => {
    assert.deepEqual(TREE_MODES.map((m) => m.label), ['Song packs', 'Library folders']);
    for (const t of Object.values(TREE_MODE_TEXT)) { assert.ok(!/https?:\/\//.test(t)); }
    assert.match(TREE_MODE_TEXT.packs, /mappings/);
    assert.ok(!/\bsync\b/i.test(TREE_MODE_TEXT.packs));
});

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

test('call sites are guards with the old code after them (source pattern)', () => {
    const tool = src('bulkExport/bulkExportTool.js');
    assert.ok(tool.indexOf('if (treeLibrary()) {') < tool.indexOf("let modeContentHtml = '';"));
    assert.ok(tool.includes("if (act === 'export-tree') handleExportTree();\n        else if (act === 'export-metadata')"));
    const back = src('backupRestore.js');
    assert.ok(back.includes('backupTreeNote(made)') && back.includes('restoreTreeParts(r)') && back.includes('restoreInspectNote(i)'));
    const exp = src('exportPdf.js');
    assert.ok(exp.includes('exportWarningLine(folderPack.warnings)'));
    for (const f of ['folderLibraryText.js', 'bulkExport/bulkExportTree.js']) assert.ok(!/https?:\/\//.test(src(f)), f);
});
