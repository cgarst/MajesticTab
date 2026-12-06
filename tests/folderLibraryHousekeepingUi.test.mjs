// Run with: node --test tests/folderLibraryHousekeepingUi.test.mjs
// Wiring step 5, the screens: Manage files for a path song and Needs attention. Node cannot draw the dialogs, so this checks the model (words, rows, markup rules)
// with real data from a fake IndexedDB library, and the dialog and call sites by source pattern (guards first, old code after, two-step confirmation).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveSongJson, newSongJson } from '../src/storage/songJson.js';
import { songSections, attentionSections, sectionsHtml, rowHtml, failText, suggestionText, kindText, ASSIGN_CHOICES } from '../src/pathFilesModel.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const T = 'Band/Album/Tune';
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

async function setup() {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    for (const [p, v] of Object.entries({
        [`${T}/Tune.gp5`]: 'score', [`${T}/Tune backing.flac`]: 'backing audio', [`${T}/Tune - drums.flac`]: 'drums', [`${T}/Tune - bass.flac`]: 'bass', [`${T}/photo.jpg`]: 'jpg',
        'Band/Album/Tune live.flac': 'live', 'Band/Album/cover.jpg': 'cover', 'Other Band/Thing/Thing.gp5': 'x',
    })) await s.write(p, u8(v));
    await saveSongJson(s, T, { base: null, next: { ...newSongJson(), recordings: [{ id: 'original-aaaaaaaa', role: 'original', sources: [{ type: 'file', path: 'Gone.flac', size: 4, sha256: 'a'.repeat(64) }] }] } });
    s.close();
    const lib = createFolderLibrary({ storage: { getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY ? '1' : null) }, ...fake });
    await lib.refresh();
    return lib;
}

const BANNED = /\b(badge|chip|pill|rounded-pill|btn-theme-primary|btn-primary|bi-|emoji)\b/i;
const all = (sections) => sections.flatMap((s) => s.rows);
const textOf = (sections) => JSON.stringify(sections);

test('Manage files model: unmapped audio with suggestions, missing entries with candidates, other files and nearby Unfiled files', async () => {
    const lib = await setup();
    const up = await lib.upkeep();
    const secs = songSections(lib.manage(T), up.rows.filter((r) => r.folder === T));
    const by = Object.fromEntries(secs.map((s) => [s.key, s]));
    assert.deepEqual(by.audio.rows.map((r) => r.rel).sort(), ['Tune - bass.flac', 'Tune - drums.flac', 'Tune backing.flac']);
    assert.equal(by.audio.stemAction, true);
    assert.ok(by.audio.rows.find((r) => r.rel === 'Tune backing.flac').notes.some((n) => /suggests backing track/.test(n)));
    assert.deepEqual(by.audio.rows[0].acts.map((a) => a.label), ['Assign', 'Ignore', 'Delete']);
    assert.equal(by.audio.deleteAll, true);
    assert.equal(by.missing.rows.length, 1);
    assert.equal(by.missing.rows[0].name, 'Gone.flac');
    assert.ok(by.other.rows.some((r) => r.name === 'photo.jpg' && r.acts.some((a) => a.label === 'Delete' && a.danger) && r.acts.some((a) => a.label === 'Keep')));
    assert.ok(by.unfiled.rows.some((r) => r.name === 'Tune live.flac' && r.notes[0] === 'The name matches this song.'));
});

test('Needs attention model: Unfiled files with suggested songs and Make a song, extra files, and what needs a decision', async () => {
    const lib = await setup();
    const secs = attentionSections(await lib.upkeep());
    const by = Object.fromEntries(secs.map((s) => [s.key, s]));
    const live = by.unfiled.rows.find((r) => r.name === 'Tune live.flac');
    assert.ok(live.acts.some((a) => a.label === 'Move to Tune'));
    assert.ok(live.acts.some((a) => a.act === 'make-song') && live.acts.some((a) => a.act === 'keep-unfiled'));
    assert.ok(by.files.rows.some((r) => r.name === 'cover.jpg' && r.acts.some((a) => a.label === 'Delete')));
    assert.ok(Array.isArray(by.decide.rows));
});

test('rows are flat: no pill, chip, badge, filled button or icon in the markup, sentence case, and nothing is preselected in Assign', async () => {
    const lib = await setup();
    const up = await lib.upkeep();
    const secs = [...songSections(lib.manage(T), up.rows.filter((r) => r.folder === T)), ...attentionSections(up)];
    const html = sectionsHtml(secs);
    assert.doesNotMatch(html, BANNED);
    const r = all(secs).find((x) => x.acts.some((a) => a.act === 'assign'));
    const open = rowHtml(r, { pending: { rid: r.id, act: 'assign' }, chosen: null });
    assert.equal((open.match(/type="radio"/g) || []).length, ASSIGN_CHOICES.length);
    assert.doesNotMatch(open, /checked/);
    assert.match(open, /data-act="assign-go" disabled/, 'Assign stays off until a kind is picked');
    assert.match(rowHtml(r, { pending: { rid: r.id, act: 'assign' }, chosen: 'backing' }), /value="backing" checked/);
    // headings and actions are sentence case: no word after the first starts with a capital unless it is a proper name
    for (const s of secs) assert.doesNotMatch(s.title, /^[A-Z][a-z]+ [A-Z][a-z]/, s.title);
    for (const a of all(secs).flatMap((x) => x.acts)) assert.doesNotMatch(a.label, /^[A-Z][a-z]+ [A-Z][a-z]+ [A-Z]/, a.label);
});

test('the words say mapping, never sync; and copy is sentences', async () => {
    const lib = await setup();
    const up = await lib.upkeep();
    const text = textOf([...songSections(lib.manage(T), up.rows.filter((r) => r.folder === T)), ...attentionSections(up)]) + kindText('unnamed-sync') + failText({ reason: 'changed' });
    assert.doesNotMatch(text, /\bsync\b/i);
    assert.match(kindText('unnamed-sync'), /mapping/);
    assert.match(suggestionText({ roles: ['stem'], instrument: 'drums', reason: 'filename' }), /a drums stem/);
});

test('a delete or a move is a second step: the row shows a note and Cancel and the confirm button; only that button is the confirm', () => {
    const row = { id: 'x', name: 'a.jpg', meta: [], notes: [], acts: [{ act: 'delete', label: 'Delete', danger: true, data: { paths: ['a/a.jpg'] } }] };
    assert.doesNotMatch(rowHtml(row), /delete-go/);
    const second = rowHtml(row, { pending: { rid: 'x', act: 'delete', text: 'Deletes this file.', confirm: 'Delete', go: 'delete-go', danger: true } });
    assert.match(second, /data-act="cancel"/);
    assert.match(second, /data-act="delete-go"/);
    assert.doesNotMatch(second, /data-act="delete"/);
});

test('failure text is plain and says nothing was changed', () => {
    for (const o of [{ reason: 'changed' }, { reason: 'plan', problems: ['same-audio-already-mapped'] }, { reason: 'not-offered' }, { reason: 'pack-never-deleted' }, null, { reason: 'error' }]) assert.match(failText(o), /\.$/);
    assert.match(failText({ reason: 'error' }), /Nothing was changed/);
});

test('call sites: songFilesDialog guards a path song first and its old code follows unchanged; Settings always shows the row', () => {
    const f = src('songFilesDialog.js');
    const head = f.indexOf('export async function openSongFilesDialog(songId');
    const guard = f.indexOf('const pathLib = pathLibrary(songId);', head);
    const old = f.indexOf('const song = await getSongById(songId);', head);
    assert.ok(head > 0 && guard > head && old > guard, 'the guard comes before the old first line');
    assert.match(f, /if \(pathLib\) return \(await import\('\.\/pathFilesDialog\.js'\)\)\.openPathFilesDialog/);
    const s = src('utils/settingsPage.js');
    assert.match(s, /taskRow\('reload', 'Reload library metadata'[^\n]*\n\s*makeNeedsAttentionRow\(\)\]\);/, 'Needs attention is always there (no flag), beside Reload');
    assert.doesNotMatch(s, /advancedRows\.appendChild\(makeNeedsAttentionRow/);   // not under Advanced procedures
    assert.ok(s.indexOf("taskGroup('Upkeep'") < s.indexOf('makeNeedsAttentionRow()]'));   // in the Data management pane's Upkeep group
});

test('the dialog only sends confirmed: true from a confirm step, writes only through folderLibrary.housekeep, and never opens a store or touches library.json', () => {
    const f = src('pathFilesDialog.js');
    const all = f.split('\n');
    const hits = all.map((l, i) => [l, i]).filter(([l]) => l.includes('confirmed: true') && !l.trim().startsWith('//'));
    assert.ok(hits.length >= 4);
    for (const [l, i] of hits) assert.ok(all.slice(Math.max(0, i - 4), i + 1).some((x) => /act === '(delete|stemset|relink|move|remove-rec|remove-missing|remove-tab|remove-pack|remove-audio|bulk-delete)-go'/.test(x)), `not in a confirm handler: ${l}`);
    assert.doesNotMatch(f, /libraryStore|fileStore|localStorage|indexedDB|createIndexedDbStore|saveSongToLibrary/);
    assert.match(f, /if \(!lib\?\.enabled/, 'both entry points stop with the flag off');
    const m = src('pathFilesModel.js');
    assert.doesNotMatch(m, /document\.|window\.|import /, 'the model has no DOM and no imports');
});

test('section Delete all renders for deletable sections and requires a second step in both dialogs', async () => {
    const lib = await setup();
    const up = await lib.upkeep();
    const secs = songSections(lib.manage(T), up.rows.filter((r) => r.folder === T));
    const html = sectionsHtml(secs);
    assert.match(html, /data-act="section-delete" data-section="other"/);
    assert.match(html, /data-act="section-delete" data-section="audio"/);
    const confirmHtml = sectionsHtml(secs, { pending: { rid: '#section:other', label: 'Delete all other files', text: 'Deletes all 1 file.', confirm: 'Delete', go: 'delete-go', danger: true } });
    assert.match(confirmHtml, /data-act="cancel"/);
    assert.match(confirmHtml, /data-act="delete-go"/);
    assert.doesNotMatch(confirmHtml, /data-act="section-delete" data-section="other"/);
    const sf = src('songFilesDialog.js');
    assert.match(sf, /data-act="section-delete"/);
    assert.match(sf, /data-act="section-cancel"/);
    assert.match(sf, /data-act="section-here"/);
});

test('folder-library Manage files lists Tabs and deletes them on confirmed removeScores', async () => {
    const lib = await setup();
    const up = await lib.upkeep();
    const secs = songSections(lib.manage(T), up.rows.filter((r) => r.folder === T));
    const tabs = secs.find((s) => s.key === 'tabs');
    assert.equal(tabs.rows.length, 1);
    assert.equal(tabs.rows[0].name, 'Tune.gp5');
    assert.equal(tabs.deleteAll, true);
    const scoreId = tabs.rows[0].acts[0].data.scoreId;
    const unconfirmed = await lib.housekeep('removeScores', T, { scoreIds: [scoreId], confirmed: false });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.reason, 'not-confirmed');
    const removed = await lib.housekeep('removeScores', T, { scoreIds: [scoreId], confirmed: true });
    assert.equal(removed.ok, true);
    assert.deepEqual(removed.deleted, [`${T}/Tune.gp5`]);
    assert.equal(lib.getSong(T).scores.length, 0);
    const after = songSections(lib.manage(T), []).find((s) => s.key === 'tabs');
    assert.equal(after.rows.length, 0);
    assert.equal(after.deleteAll, false);
});

test('folder-library Manage files deletes unassigned audio only when confirmed and still unassigned', async () => {
    const lib = await setup();
    const rels = songSections(lib.manage(T), []).find((s) => s.key === 'audio').rows.map((r) => r.rel);
    assert.equal((await lib.housekeep('removeUnmapped', T, { rels })).reason, 'not-confirmed');
    assert.equal((await lib.housekeep('removeUnmapped', T, { rels: ['Tune.gp5'], confirmed: true })).reason, 'not-unmapped');
    const out = await lib.housekeep('removeUnmapped', T, { rels, confirmed: true });
    assert.equal(out.ok, true);
    assert.deepEqual(out.deleted.sort(), rels.map((r) => `${T}/${r}`).sort());
    const after = songSections(lib.manage(T), []).find((s) => s.key === 'audio');
    assert.equal(after.rows.length, 0);
    assert.equal(after.deleteAll, false);
    assert.equal(lib.getSong(T).scores.length, 1);
});
