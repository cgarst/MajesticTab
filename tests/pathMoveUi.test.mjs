// Run with: node --test tests/pathMoveUi.test.mjs
// Edit song, Edit album and Delete for a path song: the words (pathMoveModel.js), the device-local keys that follow a move (folderLibraryRename.js), and the dialog and call sites by
// source pattern (node cannot draw them): guards first and the old code after, nothing sent to the library without the confirm button, flag off unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { moveSummary, deleteSummary, resultText, planProblemText, PLAN_PROBLEM_TEXT } from '../src/pathMoveModel.js';
import { followDeviceLocal } from '../src/folderLibraryRename.js';
import { setDeviceLocalStorage, deviceLocalSet, deviceLocalGet, DEVICE_LOCAL_KEY } from '../src/folderLibraryPlayer.js';
import { targetPath } from '../src/storage/pathMove.js';

const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const T = 'Band/Album/Tune';

test('words: sentence case, no ampersand, the move note says what changes and the delete note says it cannot be undone', () => {
    const plan = { level: 'song', from: T, to: 'Band/Real/Tune', count: 4, bytes: 2048, songs: [T] };
    const m = moveSummary(plan);
    assert.match(m.title, /^Move to Band \/ Real \/ Tune\?$/);
    assert.match(m.lines.join(' '), /4 files, 2 KB, move from Band \/ Album \/ Tune/);
    assert.match(m.lines.join(' '), /Setlists, recents and pins/);
    const d = deleteSummary({ count: 3, bytes: 10, packs: 1 }, 'Tune');
    assert.match(d.lines.join(' '), /It cannot be undone\./);
    assert.match(d.lines.join(' '), /1 pack/);
    const all = [m.title, ...m.lines, m.confirm, m.back, d.title, ...d.lines, d.confirm, d.back, ...Object.values(PLAN_PROBLEM_TEXT)].join(' ');
    assert.ok(!all.includes('&'));
    for (const t of [m.confirm, m.back, d.confirm, d.back]) assert.equal(t, t[0].toUpperCase() + t.slice(1).toLowerCase());
});

test('words: every refusal and failure has its own plain sentence', () => {
    assert.match(planProblemText(['exists']), /already in the library/);
    assert.match(planProblemText(['name:invalid-character']), /Leave out slashes/);
    assert.equal(planProblemText(['something-new']), 'That cannot be done.');
    assert.equal(resultText({ ok: true, warnings: [] }, { title: 'Tune' }).text, 'Moved "Tune".');
    assert.equal(resultText({ ok: true, warnings: [] }, { what: 'delete', title: 'Tune' }).text, 'Deleted "Tune".');
    assert.match(resultText({ ok: true, warnings: [{ what: 'setlists' }] }, { title: 'Tune' }).text, /1 list could not be updated/);
    assert.match(resultText({ ok: false, reason: 'changed' }).text, /Nothing was lost/);
    assert.match(resultText({ ok: false, reason: 'error', stuck: ['a', 'b'], to: 'X/Y/Z' }).text, /2 files are in X \/ Y \/ Z/);
    assert.equal(resultText({ ok: false, reason: 'error' }).text, 'Nothing was moved. No files were lost.');
    assert.match(resultText({ ok: false, reason: 'error', deleted: ['a'], kept: ['b'] }, { what: 'delete' }).text, /1 file are still|1 file/);
});

test('targetPath: cleans each part, an empty album is Unknown Album, Custom Music keeps its folder', () => {
    assert.equal(targetPath({ artist: 'AC/DC', album: '', title: 'Back: In Black' }), 'AC_DC/Unknown Album/Back_ In Black');
    assert.equal(targetPath({ artist: 'Custom Music', title: 'Riff', folder: 'Practice' }), 'Custom Music/Practice/Riff');
    assert.equal(targetPath({ artist: 'Custom Music', title: 'Riff' }), 'Custom Music/Riff');
});

test('device-local entries (stem levels, resume position) follow the new path; others stay', () => {
    const mem = new Map();
    setDeviceLocalStorage({ getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) });
    try {
        deviceLocalSet(`stem_levels_folderlib~${encodeURIComponent(T)}|abc Band - Tune`, '{"a":1}');
        deviceLocalSet(`resume_${T}`, '{"lastBar":3}');
        deviceLocalSet('resume_Other/Album/Song', '{"lastBar":9}');
        assert.equal(followDeviceLocal(T, 'Band/Real/Tune'), 2);
        assert.equal(deviceLocalGet(`resume_${T}`), null);
        assert.equal(deviceLocalGet('resume_Band/Real/Tune'), '{"lastBar":3}');
        assert.equal(deviceLocalGet(`stem_levels_folderlib~${encodeURIComponent('Band/Real/Tune')}|abc Band - Tune`), '{"a":1}');
        assert.equal(deviceLocalGet('resume_Other/Album/Song'), '{"lastBar":9}');
        assert.ok(mem.has(DEVICE_LOCAL_KEY));
    } finally { setDeviceLocalStorage(null); }
});

test('call sites: guards come first with the old code after, and the old Remove from library text is kept for old songs', () => {
    const edit = src('libraryEditModal.js');
    assert.ok(edit.indexOf("pathLibrary(songId)") < edit.indexOf('await getSongById(songId)'));
    assert.ok(edit.indexOf("pathLibrary(`${artistName}/${albumTitle}`)") < edit.indexOf('const norm = '));
    const lm = src('libraryModal.js');
    assert.ok(lm.indexOf("if (pathLibrary(btn.dataset.songId)) { const { openEditSongModal }") < lm.indexOf("const { openCustomMusicModal } = await import('./customMusicModal.js')"));
    assert.ok(lm.indexOf('if (pathLibrary(songId)) {   // folder library (flag on): deleting') < lm.indexOf("if (btn.dataset.confirming === 'true') {\n                await deleteSongFromLibrary(songId);"));
    assert.match(lm, /song\.fromFolderLibrary \? 'Delete song\\u2026' : 'Remove from library'/);
    assert.match(lm, /btn\.textContent = 'Remove from library'/);
});

test('dialog: confirmed true is sent only from the confirm button, after the plan; a refused plan goes back to the form with the reason', () => {
    const d = src('pathMoveDialog.js');
    assert.equal((d.match(/\{ confirmed: true \}/g) || []).length, 3, 'one for the move, one for the song delete, one for the book removal');
    assert.ok(d.indexOf('lib.planMove(from, to)') < d.indexOf('lib.applyMove(plan, { confirmed: true })'));
    const book = d.slice(d.indexOf('export async function openPathDeleteBook'), d.indexOf('export async function openPathDelete('));
    assert.ok(book.indexOf('lib.planDelete(bookPath, { book: true })') < book.indexOf('lib.applyDelete(plan, { confirmed: true })'), 'the book plan comes first');
    const song = d.slice(d.indexOf('export async function openPathDelete('));
    assert.ok(song.indexOf('lib.planDelete(songId)') < song.indexOf('lib.applyDelete(plan, { confirmed: true })'));
    for (const m of d.match(/\bapply(Move|Delete)\(plan, \{ confirmed: true \}\)/g)) assert.ok(m);
    const afterConfirm = d.slice(d.indexOf("addEventListener('click', async () => {"));
    assert.ok(afterConfirm.includes('go.disabled = true'), 'a double click cannot send it twice');
    assert.match(d, /if \(!plan\.ok\) \{ back\(planProblemText\(plan\.problems\)\); return; \}/);
    assert.match(d, /followDeviceLocal\(plan\.from, plan\.to\)/);
    assert.ok(!/localStorage|library\.json/.test(d));
});
