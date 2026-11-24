// stems.json: reading, checking, writing with ifVersion and the per-file merge (memoryStore).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { writeText, readText } from '../src/storage/contract.js';
import {
    newStemsJson, parseStemsJson, serializeStemsJson, validateStemsJson, mergeStemsJson, readStemsJson, updateStemsJson, saveStemsJson, STEMS_FORMAT,
} from '../src/storage/stemsJson.js';
import { JsonDocError } from '../src/storage/songJson.js';

const A = 'a'.repeat(64), B = 'b'.repeat(64);
const open = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const F = 'Artist/Album/Song/Stems';
const stem = (file, extra = {}) => ({ file, name: file.replace(/\.\w+$/, ''), instrument: 'guitar', sha256: A, size: 10, ...extra });

test('a new document is valid and round-trips with unknown fields kept', () => {
    assert.deepEqual(validateStemsJson(newStemsJson()), []);
    const { doc, problems, readOnly } = parseStemsJson('{"format":"majestictab_stems","version":1,"x-future":{"a":1},"stems":[{"file":"G.flac","future":true}]}');
    assert.deepEqual(problems, []);
    assert.equal(readOnly, false);
    const again = parseStemsJson(serializeStemsJson(doc)).doc;
    assert.deepEqual(again['x-future'], { a: 1 });
    assert.equal(again.stems[0].future, true);
    assert.ok(serializeStemsJson(doc).endsWith('\n'));
});

test('unusable files are reported, a newer version is read only', () => {
    assert.deepEqual(parseStemsJson('nope').problems, ['not-json']);
    assert.equal(parseStemsJson('{"format":"majestictab_song","version":1}').doc, null);
    const newer = parseStemsJson('{"format":"majestictab_stems","version":2,"stems":[]}');
    assert.equal(newer.readOnly, true);
    assert.deepEqual(newer.problems, ['newer-version']);
});

test('entries that fail a check are reported and kept', () => {
    const text = JSON.stringify({ format: STEMS_FORMAT, version: 1, mix: '', stems: [stem('a.flac'), stem('a.flac'), { file: '../x.flac' }, { name: 'no file' }, stem('b.flac', { sha256: 'zz', size: -1 })] });
    const { doc, problems } = parseStemsJson(text);
    assert.equal(doc.stems.length, 5, 'nothing is filtered out');
    for (const p of ['mix-not-a-recording-id', 'duplicate-stem-file:a.flac', 'stem-file-not-in-folder:../x.flac', 'stem-without-file', 'stem-sha256-bad:b.flac', 'stem-size-bad:b.flac']) assert.ok(problems.includes(p), p);
    assert.ok(validateStemsJson({ format: STEMS_FORMAT, version: 1, stems: 3 }).includes('stems-not-an-array'));
});

test('update creates the file, a no-op writes nothing, an unreadable file is never replaced', async () => {
    const s = await open();
    const made = await updateStemsJson(s, F, (d) => { d.stems.push(stem('a.flac')); d.mix = 'mix-1'; });
    assert.ok(made.version);
    assert.equal((await updateStemsJson(s, F, () => {})).unchanged, true);
    assert.equal((await readStemsJson(s, F)).doc.mix, 'mix-1');
    await writeText(s, `${F}/stems.json`, 'garbage');
    await assert.rejects(updateStemsJson(s, F, (d) => { d.stems.push(stem('b.flac')); }), JsonDocError);
    assert.equal(await readText(s, `${F}/stems.json`), 'garbage');
});

test('a conflicting write is merged per file: removals stay, additions are kept, our field edit wins', async () => {
    const s = await open();
    await updateStemsJson(s, F, (d) => { d.stems.push(stem('a.flac'), stem('b.flac')); });
    const stored = await readStemsJson(s, F);
    // another writer adds c and renames b's instrument
    await updateStemsJson(s, F, (d) => { d.stems.push(stem('c.flac')); d.stems.find((e) => e.file === 'b.flac').instrument = 'bass'; });
    // we (from the older base) remove a and rename b's name
    const next = JSON.parse(JSON.stringify(stored.doc));
    next.stems = next.stems.filter((e) => e.file !== 'a.flac');
    next.stems.find((e) => e.file === 'b.flac').name = 'Bass DI';
    const out = await saveStemsJson(s, F, { base: stored.doc, baseVersion: stored.version, next });
    assert.equal(out.merged, true);
    const doc = (await readStemsJson(s, F)).doc;
    assert.deepEqual(doc.stems.map((e) => e.file), ['b.flac', 'c.flac']);
    const b = doc.stems[0];
    assert.equal(b.name, 'Bass DI');
    assert.equal(b.instrument, 'bass');
});

test('mergeStemsJson takes our mix only where we changed it', () => {
    const base = { ...newStemsJson(), mix: 'm1' };
    const theirs = { ...base, mix: 'm2' };
    assert.equal(mergeStemsJson(base, { ...base, stems: [] }, theirs).mix, 'm2');
    assert.equal(mergeStemsJson(base, { ...base, mix: 'm3' }, theirs).mix, 'm3');
});
