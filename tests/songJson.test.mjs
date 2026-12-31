// song.json and book.json: reading, checking, writing with ifVersion and the per-entry merge when two clients conflict (memoryStore).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from './helpers/memoryStore.js';
import { writeText, readText } from '../src/storage/contract.js';
import { newSongJson, readSongJson, saveSongJson, updateSongJson, formatOps, JsonDocError } from '../src/storage/songJson.js';
import { updateBookJson, readBookJson } from '../src/storage/bookJson.js';

const { parse: parseSongJson, serialize: serializeSongJson, merge: mergeSongJson } = formatOps('song');
const { parse: parseBookJson, serialize: serializeBookJson, merge: mergeBookJson } = formatOps('book');

const SHA_A = 'a'.repeat(64), SHA_B = 'b'.repeat(64), SHA_C = 'c'.repeat(64);
const open = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const F = 'Artist/Album/Song';

test('a minimal song.json parses, missing sections read as empty, and unknown fields survive a round trip', async () => {
    const { doc, problems, readOnly } = (await parseSongJson('{"format":"majestictab_song","version":1,"x-future":{"a":1}}'));
    assert.deepEqual(problems, []);
    assert.equal(readOnly, false);
    assert.deepEqual(doc.tabs, {});
    assert.deepEqual(doc.recordings, []);
    assert.deepEqual((await parseSongJson((await serializeSongJson(doc)))).doc['x-future'], { a: 1 });
    assert.ok((await serializeSongJson(doc)).endsWith('\n'));
});

test('files the app cannot use are reported, not guessed', async () => {
    assert.deepEqual((await parseSongJson('not json')).problems, ['not-json']);
    assert.deepEqual((await parseSongJson('{"format":"other","version":1}')).problems, ['wrong-format']);
    assert.equal((await parseSongJson('{"format":"other","version":1}')).doc, null);
    const newer = (await parseSongJson('{"format":"majestictab_song","version":2}'));
    assert.deepEqual(newer.problems, ['newer-version']);
    assert.equal(newer.readOnly, true);
    assert.ok(newer.doc, 'a newer version is read as far as it is understood');
});

test('entries that fail a check are reported and kept, never filtered out', async () => {
    const text = JSON.stringify({
        format: 'majestictab_song', version: 1,
        tabs: { [SHA_A]: { label: 'ok' }, 'not-a-hash': { label: 'odd' } },
        recordings: [
            { id: 'yt:abc123', role: 'original', sources: [{ type: 'youtube', videoId: 'abc123abc12' }] },
            { id: 'bk', role: 'backing', sources: [{ type: 'file', path: '../outside.flac' }] },
            { role: 'backing' },
        ],
        sync: [{ recording: 'bk', score: SHA_A, file: 'elsewhere/x.json' }],
        selected: { original: 'gone' },
    });
    const { doc, problems } = (await parseSongJson(text));
    assert.ok(problems.includes('tab-key-not-sha256:not-a-hash'));
    assert.ok(problems.includes('recording-id-not-spec-safe:yt:abc123'), 'the colon id is kept and reported, not rewritten');
    assert.ok(problems.includes('unsafe-path:../outside.flac'));
    assert.ok(problems.includes('recording-without-id'));
    assert.ok(problems.includes('sync-file-outside-sync-folder:elsewhere/x.json'));
    assert.ok(problems.includes('selected-unknown-recording:gone'));
    assert.equal(doc.recordings.length, 3);
    assert.equal(doc.recordings[0].id, 'yt:abc123');
    assert.equal(Object.keys(doc.tabs).length, 2);
});

test('the sets of a merge keep their additions and ours, and honour our deletions', async () => {
    const doc = (ignored) => ({ ...newSongJson(), ignored });
    assert.deepEqual((await mergeSongJson(doc(['a', 'b']), doc(['a', 'c']), doc(['a', 'b', 'd']))).ignored.sort(), ['a', 'c', 'd']);
});

test('a first write creates the file only when none exists', async () => {
    const s = await open();
    const r = await saveSongJson(s, F, { base: null, next: { ...newSongJson(), pinned: true } });
    assert.equal(r.merged, false);
    assert.equal((await readSongJson(s, F)).doc.pinned, true);
});

test('two clients write conflicting song.json files and both edits survive', async () => {
    const s = await open();
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), tabs: { [SHA_A]: { label: 'Lead' } }, defaultTab: SHA_A, ignored: ['notes.txt'] } });
    // both clients read the same version
    const a = await readSongJson(s, F);
    const b = await readSongJson(s, F);
    // client B writes first: a new tab, a recording, a different default tab, and the label of tab A
    const nextB = JSON.parse(JSON.stringify(b.doc));
    nextB.tabs[SHA_B] = { label: 'Bass' };
    nextB.tabs[SHA_A].tuning = 'Drop D';
    nextB.defaultTab = SHA_B;
    nextB.recordings.push({ id: 'rec-b', role: 'backing', sources: [{ type: 'file', path: 'b.flac' }] });
    nextB.removed.push('x');
    await saveSongJson(s, F, { base: b.doc, baseVersion: b.version, next: nextB });
    // client A, working from the old version, writes: another tab, a recording, a label edit on tab A, an ignored file
    const nextA = JSON.parse(JSON.stringify(a.doc));
    nextA.tabs[SHA_C] = { label: 'Keys' };
    nextA.tabs[SHA_A].label = 'Lead guitar';
    nextA.recordings.push({ id: 'rec-a', role: 'original', sources: [{ type: 'youtube', videoId: 'abc123abc12' }] });
    nextA.ignored.push('cover.jpg');
    nextA.selected = { original: 'rec-a' };
    const result = await saveSongJson(s, F, { base: a.doc, baseVersion: a.version, next: nextA });
    assert.equal(result.merged, true);
    const { doc } = await readSongJson(s, F);
    assert.deepEqual(Object.keys(doc.tabs).sort(), [SHA_A, SHA_B, SHA_C]);
    assert.deepEqual(doc.tabs[SHA_A], { label: 'Lead guitar', tuning: 'Drop D' }, 'each side keeps its own field of the same entry');
    assert.deepEqual(doc.recordings.map((r) => r.id).sort(), ['rec-a', 'rec-b']);
    assert.deepEqual(doc.removed, ['x']);
    assert.deepEqual(doc.ignored.sort(), ['cover.jpg', 'notes.txt']);
    assert.equal(doc.defaultTab, SHA_B, 'A did not change defaultTab, so B stays');
    assert.deepEqual(doc.selected, { original: 'rec-a' });
});

test('single values take the later write only where it changed them', async () => {
    const base = { ...newSongJson(), defaultTab: SHA_A, selected: { original: 'r1', backing: 'r2' } };
    const ours = { ...base, defaultTab: SHA_B, selected: { original: 'r1', backing: 'r3' } };
    const theirs = { ...base, defaultTab: SHA_C, selected: { original: 'r9', backing: 'r2' } };
    const m = (await mergeSongJson(base, ours, theirs));
    assert.equal(m.defaultTab, SHA_B);
    assert.deepEqual(m.selected, { original: 'r9', backing: 'r3' });
});

test('an entry we removed from our copy stays removed, and one they removed but we edited is kept', async () => {
    const base = { ...newSongJson(), tabs: { [SHA_A]: { label: 'a' }, [SHA_B]: { label: 'b' } }, ignored: ['x'] };
    const ours = { ...base, tabs: { [SHA_B]: { label: 'b2' } }, ignored: [] };
    const theirs = { ...base, tabs: { [SHA_A]: { label: 'a' } }, ignored: ['x', 'y'] };
    const m = (await mergeSongJson(base, ours, theirs));
    assert.deepEqual(m.tabs, { [SHA_B]: { label: 'b2' } });
    assert.deepEqual(m.ignored, ['y']);
});

test('updateSongJson applies a change, writes nothing when nothing changed, and keeps the file small and readable', async () => {
    const s = await open();
    const r1 = await updateSongJson(s, F, (d) => { d.pinned = true; });
    assert.equal(r1.doc.pinned, true);
    const before = (await s.stat(`${F}/song.json`)).version;
    const r2 = await updateSongJson(s, F, () => {});
    assert.equal(r2.unchanged, true);
    assert.equal((await s.stat(`${F}/song.json`)).version, before);
});

test('a song.json the app cannot read is never replaced', async () => {
    const s = await open();
    await writeText(s, `${F}/song.json`, '{ not json');
    await assert.rejects(() => updateSongJson(s, F, (d) => { d.pinned = true; }), JsonDocError);
    assert.equal(await readText(s, `${F}/song.json`), '{ not json');
    await writeText(s, `${F}/song.json`, '{"format":"majestictab_song","version":9,"future":1}');
    await assert.rejects(() => updateSongJson(s, F, (d) => { d.pinned = true; }), JsonDocError);
    assert.match(await readText(s, `${F}/song.json`), /"future":1/);
});

test('a conflict against a file the other writer left unreadable stops instead of overwriting', async () => {
    const s = await open();
    await saveSongJson(s, F, { base: null, next: newSongJson() });
    const a = await readSongJson(s, F);
    await writeText(s, `${F}/song.json`, 'garbage');
    await assert.rejects(() => saveSongJson(s, F, { base: a.doc, baseVersion: a.version, next: { ...a.doc, pinned: true } }), JsonDocError);
    assert.equal(await readText(s, `${F}/song.json`), 'garbage');
});

test('book.json: parse, keep unknown fields, merge pdfs and ignored from two clients', async () => {
    const parsed = (await parseBookJson('{"format":"majestictab_book","version":1,"book":{"title":"Fake Book"},"extra":3}'));
    assert.deepEqual(parsed.doc.pdfs, {});
    assert.ok((await serializeBookJson(parsed.doc)).includes('"extra": 3'));
    assert.deepEqual((await parseBookJson('{"format":"majestictab_song","version":1}')).problems, ['wrong-format']);
    assert.ok((await parseBookJson('{"format":"majestictab_book","version":1,"pdfs":{"zz":{}}}')).problems.includes('pdf-key-not-sha256:zz'));

    const s = await open();
    const dir = 'Artist/Album/Books/Fake Book';
    await updateBookJson(s, dir, (d) => { d.book = { title: 'Fake Book' }; d.pdfs[SHA_A] = { label: 'Vol 1', pages: 300 }; });
    const a = await readBookJson(s, dir), b = await readBookJson(s, dir);
    await updateBookJson(s, dir, (d) => { d.pdfs[SHA_B] = { label: 'Vol 2' }; d.ignored.push('a.jpg'); });
    const merged = (await mergeBookJson(a.doc, { ...a.doc, pdfs: { ...a.doc.pdfs, [SHA_C]: { label: 'Vol 3' } }, ignored: ['b.jpg'] }, (await readBookJson(s, dir)).doc));
    assert.deepEqual(Object.keys(merged.pdfs).sort(), [SHA_A, SHA_B, SHA_C]);
    assert.deepEqual(merged.ignored.sort(), ['a.jpg', 'b.jpg']);
    assert.equal(b.doc.pdfs[SHA_A].pages, 300);
});

test('a write that lands between the stat and the read of readFormatFile is not lost: the version is taken before the bytes', async () => {
    const store = await open();
    const sha = SHA_A;
    await updateSongJson(store, F, (d) => { d.tabs[sha] = { label: 'one' }; });
    // A writer slips in right after our bytes were read (the read answers the old bytes, then the other write lands).
    const racy = Object.create(store);
    let armed = true;
    racy.read = async (path, opts) => {
        const bytes = await store.read(path, opts);
        if (armed) {
            armed = false;
            await updateSongJson(store, F, (d) => { d.tabs[SHA_B] = { label: 'other device' }; });
        }
        return bytes;
    };
    const seen = await readSongJson(racy, F);
    assert.equal(seen.doc.tabs[SHA_B], undefined, 'the bytes read are the old ones');
    // Our edit, based on what we read, must not silently replace the other device's entry.
    const result = await saveSongJson(store, F, { base: seen.doc, baseVersion: seen.version, next: { ...seen.doc, tabs: { ...seen.doc.tabs, [SHA_C]: { label: 'mine' } } } });
    assert.equal(result.merged, true, 'the stale version is a conflict that merges');
    const final = (await readSongJson(store, F)).doc;
    assert.deepEqual(Object.keys(final.tabs).sort(), [sha, SHA_B, SHA_C].sort());
});
