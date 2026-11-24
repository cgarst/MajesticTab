// Run with: node --test tests/libraryRecords.test.mjs
// _library/ per-record files, tombstone pruning, device-file upkeep: memoryStore only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { writeText, readText, ConflictError } from '../src/storage/contract.js';
import {
    updateRecord, saveSetlist, recordOpen, readAllRecents, pin, unpin, readPins, listRecords, readRecord, recordPath, pinFileStem, tombstoneFileStem,
    setlistFileStem, deviceFileStem, newPin, newSetlist, mergeSetlist, mergeRecents, nameHash, RECENTS_LIMIT, LibraryRecordError,
} from '../src/storage/libraryRecords.js';
import {
    pruneTombstones, needsFullReconcile, tombstoneIndex, removedElsewhere, recordDeletion, pruneTombstoneFiles, readTombstones, findIdleDeviceFiles,
} from '../src/storage/libraryTombstones.js';

const open = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const DAY = 86400000;
const SHA = 'a'.repeat(64);

test('a setlist is one file named by its id, with entries as path plus score hash', async () => {
    const s = await open();
    await saveSetlist(s, 'setlist_1', (d) => { d.name = 'Friday'; d.entries.push({ id: 'e1', path: 'A/B/C', sha256: SHA }); }, { now: 10 });
    const got = await readRecord(s, 'setlist', 'setlist_1');
    assert.equal(got.doc.name, 'Friday');
    assert.deepEqual(got.doc.entries, [{ id: 'e1', path: 'A/B/C', sha256: SHA }]);
    assert.ok([...s.dump().keys()].includes('_library/setlists/setlist_1.json'));
    assert.ok((await readText(s, '_library/setlists/setlist_1.json')).endsWith('\n'));
});

test('an id that is not a plain file name is stored under a hash name, and the id stays inside', async () => {
    const s = await open();
    await saveSetlist(s, 'Friday gig/1', (d) => { d.name = 'x'; });
    const { records } = await listRecords(s, 'setlist');
    assert.equal(records.length, 1);
    assert.match(records[0].stem, /^s-[0-9a-f]{28}$/);
    assert.equal(records[0].doc.id, 'Friday gig/1');
});

test('two writers changing a setlist at once both keep their entries; a deleted entry stays deleted', async () => {
    const s = await open();
    await saveSetlist(s, 'l', (d) => { d.entries.push({ id: 'a', path: 'P/a', sha256: null }, { id: 'b', path: 'P/b', sha256: null }); }, { now: 1 });
    const stale = await readRecord(s, 'setlist', 'l');
    await saveSetlist(s, 'l', (d) => { d.entries.push({ id: 'c', path: 'P/c', sha256: null }); }, { now: 2 });   // device 2
    // device 1 still holds the older version: removes b and renames
    const { merged } = await (async () => {
        const next = JSON.parse(JSON.stringify(stale.doc));
        next.entries = next.entries.filter((e) => e.id !== 'b'); next.name = 'Renamed';
        const { saveFormatFile } = await import('../src/storage/songJson.js');
        const { KINDS } = await import('../src/storage/libraryRecords.js');
        return saveFormatFile(s, recordPath('setlist', 'l'), { base: stale.doc, baseVersion: stale.version, next }, KINDS.setlist);
    })();
    assert.equal(merged, true);
    const final = (await readRecord(s, 'setlist', 'l')).doc;
    assert.deepEqual(final.entries.map((e) => e.id).sort(), ['a', 'c']);
    assert.equal(final.name, 'Renamed');
});

test('merging setlists keeps our reordering when only we reordered', () => {
    const base = { ...newSetlist('l', 'n', 1), entries: [{ id: 'a', path: 'a' }, { id: 'b', path: 'b' }, { id: 'c', path: 'c' }] };
    const ours = { ...base, entries: [base.entries[2], base.entries[0], base.entries[1]] };
    const theirs = { ...base, entries: [...base.entries, { id: 'd', path: 'd' }], updatedAt: 5 };
    assert.deepEqual(mergeSetlist(base, ours, theirs).entries.map((e) => e.id), ['c', 'a', 'b', 'd']);
});

test('recents: each device writes only its own file; readers merge; only the last N opens are kept', async () => {
    const s = await open();
    for (let i = 0; i < RECENTS_LIMIT + 5; i++) await recordOpen(s, 'phone', { path: `A/B/Song ${i}`, sha256: null }, { now: 1000 + i });
    const mine = (await readRecord(s, 'recents', deviceFileStem('phone'))).doc;
    assert.equal(mine.entries.length, RECENTS_LIMIT);
    assert.equal(mine.entries[0].path, `A/B/Song ${RECENTS_LIMIT + 4}`);
    await recordOpen(s, 'laptop', { path: 'A/B/Song 19', sha256: SHA }, { now: 5000 });
    await recordOpen(s, 'phone', { path: 'A/B/Song 3', sha256: null }, { now: 6000 });
    const all = await readAllRecents(s, { limit: 3 });
    assert.deepEqual(all.entries.map((e) => [e.path, e.device]), [['A/B/Song 3', 'phone'], ['A/B/Song 19', 'laptop'], ['A/B/Song 18', 'phone']]);
    assert.deepEqual(all.devices.sort(), ['laptop', 'phone']);
});

test('a recents file belongs to its device: another device name that maps to the same file is refused', async () => {
    const s = await open();
    await recordOpen(s, 'phone', { path: 'A/B/C' }, { now: 1 });
    // Forge a file under the stem of "phone" that says it is another device's
    const path = recordPath('recents', deviceFileStem('phone'));
    const doc = JSON.parse(await readText(s, path)); doc.device = 'tablet';
    await writeText(s, path, JSON.stringify(doc));
    await assert.rejects(recordOpen(s, 'phone', { path: 'X/Y/Z' }), LibraryRecordError);
});

test('merging two copies of one recents file keeps the newest open of each path and the cap', () => {
    const a = { device: 'd', updatedAt: 1, entries: [{ path: 'x', openedAt: 5 }, { path: 'y', openedAt: 1 }] };
    const b = { device: 'd', updatedAt: 2, entries: [{ path: 'x', openedAt: 9 }, { path: 'z', openedAt: 3 }] };
    assert.deepEqual(mergeRecents(null, a, b, { limit: 2 }).entries, [{ path: 'x', openedAt: 9 }, { path: 'z', openedAt: 3 }]);
});

test('pins: artists, composers and pieces are files named by a hash; the identity is inside; unpinning deletes the file', async () => {
    const s = await open();
    await pin(s, { kind: 'artist', name: 'The Beatles' }, { now: 1 });
    await pin(s, { kind: 'composer', name: 'Fernando Sor' }, { now: 2 });
    await pin(s, { kind: 'piece', composer: 'Fernando Sor', name: 'Study in B minor' }, { now: 3 });
    await pin(s, { kind: 'artist', name: 'the  beatles' }, { now: 9 });            // folds to the same pin: keeps the earlier time
    const pins = await readPins(s);
    assert.deepEqual(pins.artists, ['The Beatles']);
    assert.deepEqual(pins.composers, ['Fernando Sor']);
    assert.deepEqual(pins.pieces, [{ composer: 'Fernando Sor', title: 'Study in B minor' }]);
    const doc = (await readRecord(s, 'pin', pinFileStem({ kind: 'artist', name: 'The Beatles' }))).doc;
    assert.deepEqual([doc.kind, doc.name, doc.pinnedAt], ['artist', 'The Beatles', 1]);
    assert.match(pinFileStem(doc), /^[0-9a-f]{28}$/);
    await unpin(s, { kind: 'artist', name: 'The Beatles' });
    assert.deepEqual((await readPins(s)).artists, []);
    assert.notEqual(pinFileStem({ kind: 'artist', name: 'x' }), pinFileStem({ kind: 'composer', name: 'x' }));
});

test('a file under a pin name that holds another pin is a collision: reported, never replaced', async () => {
    const s = await open();
    const other = newPin({ kind: 'artist', name: 'Someone else' }, 1);
    const stem = pinFileStem({ kind: 'artist', name: 'Wanted' });
    await writeText(s, recordPath('pin', stem), JSON.stringify(other));
    await assert.rejects(pin(s, { kind: 'artist', name: 'Wanted' }), LibraryRecordError);
    assert.equal(JSON.parse(await readText(s, recordPath('pin', stem))).name, 'Someone else');
});

test('unreadable files are reported and never replaced; stray files are listed as other', async () => {
    const s = await open();
    await writeText(s, '_library/setlists/broken.json', 'not json');
    await writeText(s, '_library/setlists/newer.json', JSON.stringify({ format: 'majestictab_setlist', version: 9, id: 'newer', entries: [] }));
    await writeText(s, '_library/setlists/other-format.json', JSON.stringify({ format: 'x', version: 1 }));
    await writeText(s, '_library/setlists/l (conflicted copy).txt', 'x');
    const list = await listRecords(s, 'setlist');
    assert.deepEqual(list.unreadable.map((u) => u.path).sort(), ['_library/setlists/broken.json', '_library/setlists/newer.json', '_library/setlists/other-format.json']);
    assert.deepEqual(list.other, ['_library/setlists/l (conflicted copy).txt']);
    for (const id of ['broken', 'newer', 'other-format']) {
        await assert.rejects(saveSetlist(s, id, (d) => { d.name = 'x'; }));
    }
    assert.equal(await readText(s, '_library/setlists/broken.json'), 'not json');
    assert.equal(JSON.parse(await readText(s, '_library/setlists/newer.json')).version, 9);
});

test('a write whose version moved on is retried against the stored file, not forced', async () => {
    const s = await open();
    await pin(s, { kind: 'artist', name: 'A' }, { now: 5 });
    const p = pinFileStem({ kind: 'artist', name: 'A' });
    const stored = await readRecord(s, 'pin', p);
    await writeText(s, recordPath('pin', p), JSON.stringify({ ...stored.doc, pinnedAt: 2 }));      // another device changed it
    const { saveFormatFile } = await import('../src/storage/songJson.js');
    const { KINDS } = await import('../src/storage/libraryRecords.js');
    const r = await saveFormatFile(s, recordPath('pin', p), { base: stored.doc, baseVersion: stored.version, next: { ...stored.doc, pinnedAt: 7 } }, KINDS.pin);
    assert.equal(r.merged, true);
    assert.equal((await readRecord(s, 'pin', p)).doc.pinnedAt, 2);   // the earlier pin time wins
});

test('tombstones: one file per deletion keyed by path; a later deletion of the same path keeps the later time', async () => {
    const s = await open();
    await recordDeletion(s, 'A/B/Gone', { now: 100 });
    await recordDeletion(s, 'a/b/gone', { now: 300 });          // same folded path
    const { docs } = await readTombstones(s);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].deletedAt, 300);
    assert.equal(docs[0].path, 'A/B/Gone');
    assert.ok(s.dump().has(`_library/tombstones/${tombstoneFileStem('A/B/Gone')}.json`));
});

test('the old rule, keyed by path: a tombstone newer than the item means removed elsewhere', () => {
    const index = tombstoneIndex([{ path: 'A/B/Gone', deletedAt: 500 }]);
    assert.equal(removedElsewhere({ path: 'A/B/Gone', itemTime: 400, index }), true);
    assert.equal(removedElsewhere({ path: 'a/b/gone', itemTime: 400, index }), true);
    assert.equal(removedElsewhere({ path: 'A/B/Gone', itemTime: 600, index }), false);     // added again after the deletion
    assert.equal(removedElsewhere({ path: 'A/B/Other', itemTime: 0, index }), false);
});

test('pruning by age: 90 days by default, and a file changed since listing is skipped', async () => {
    const s = await open();
    const now = 200 * DAY;
    await recordDeletion(s, 'old/one', { now: now - 100 * DAY });
    await recordDeletion(s, 'old/two', { now: now - 91 * DAY });
    await recordDeletion(s, 'new/one', { now: now - 10 * DAY });
    assert.deepEqual(pruneTombstones((await readTombstones(s)).docs, { now }).pruned.map((d) => d.path).sort(), ['old/one', 'old/two']);
    s.failNext('delete', new ConflictError('moved', 'v9'), `_library/tombstones/${tombstoneFileStem('old/two')}`);
    const r = await pruneTombstoneFiles(s, { now });
    assert.equal(r.pruned.length, 1);
    assert.equal(r.skipped.length, 1);
    assert.deepEqual(r.kept.map((d) => d.path), ['new/one']);
    assert.equal((await readTombstones(s)).docs.length, 2);
});

test('pruning never removes an unreadable tombstone file', async () => {
    const s = await open();
    await writeText(s, '_library/tombstones/junk.json', 'not json');
    await writeText(s, '_library/tombstones/bad.json', JSON.stringify({ format: 'majestictab_tombstone', version: 1, path: 'x' }));
    const r = await pruneTombstoneFiles(s, { now: 1e12 });
    assert.deepEqual(r.pruned, []);
    assert.equal(r.unreadable.length, 2);
    assert.equal(await readText(s, '_library/tombstones/junk.json'), 'not json');
});

test('a baseline older than the oldest kept tombstone forces a full reconcile', () => {
    const now = 300 * DAY;
    const kept = [{ path: 'a', deletedAt: now - 60 * DAY }, { path: 'b', deletedAt: now - 5 * DAY }];
    assert.equal(needsFullReconcile({ baselineAt: now - 61 * DAY, kept, now }), true);
    assert.equal(needsFullReconcile({ baselineAt: now - 59 * DAY, kept, now }), false);
    assert.equal(needsFullReconcile({ baselineAt: null, kept, now }), true);
    // no tombstone left: older than the prune horizon forces it too
    assert.equal(needsFullReconcile({ baselineAt: now - 91 * DAY, kept: [], now }), true);
    assert.equal(needsFullReconcile({ baselineAt: now - 10 * DAY, kept: [], now }), false);
});

test('device files untouched for months are listed for upkeep and never removed', async () => {
    const s = await open();
    await recordOpen(s, 'old-phone', { path: 'A/B/C' }, { now: 1000 });
    await recordOpen(s, 'laptop', { path: 'A/B/C' }, { now: 1000 + 150 * DAY });
    await recordOpen(s, 'me', { path: 'A/B/C' }, { now: 1000 + 160 * DAY });
    await writeText(s, '_library/recents/junk.json', 'not json');
    const now = 1000 + 400 * DAY;
    const before = [...s.dump().keys()].sort();
    const rows = await findIdleDeviceFiles(s, { now, idleDays: 120, ownDevice: 'me' });
    assert.deepEqual(rows.map((r) => r.device), ['old-phone', 'laptop']);
    const late = await findIdleDeviceFiles(s, { now: Date.now() + 400 * DAY, idleDays: 120, ownDevice: 'me' });
    assert.deepEqual(late.filter((r) => !r.readable).map((r) => r.path), ['_library/recents/junk.json']);   // unreadable: judged by the store's time
    assert.equal(rows.find((r) => r.device === 'old-phone').readable, true);
    assert.deepEqual([...s.dump().keys()].sort(), before);
    // recent enough: not listed
    assert.deepEqual(await findIdleDeviceFiles(s, { now: 1000 + 161 * DAY, idleDays: 120, ownDevice: 'me' }).then((r) => r.map((x) => x.device)), ['old-phone']);
});

test('nameHash is stable and 28 hex characters', () => {
    assert.equal(nameHash('abc'), nameHash('abc'));
    assert.match(nameHash('abc'), /^[0-9a-f]{28}$/);
    assert.notEqual(nameHash('abc'), nameHash('abd'));
    assert.equal(setlistFileStem('plain_id-1'), 'plain_id-1');
});

test('Keep above song level is one small record per path; a changed size asks again; two keeps merge', async () => {
    const s = await open();
    const { keepFile, unkeepFile, readIgnored, ignoredIndex, isIgnored, ignoreFileStem } = await import('../src/storage/libraryRecords.js');
    await keepFile(s, 'Band/Album/cover.jpg', 10, { now: 5 });
    await keepFile(s, 'band/album/COVER.jpg', 10, { now: 9 });
    const { items } = await readIgnored(s);
    assert.deepEqual(items, [{ path: 'Band/Album/cover.jpg', size: 10 }]);
    assert.ok([...s.dump().keys()].includes(`_library/ignored/${ignoreFileStem('Band/Album/cover.jpg')}.json`));
    const idx = ignoredIndex(items);
    assert.equal(isIgnored(idx, 'Band/Album/cover.jpg', 10), true);
    assert.equal(isIgnored(idx, 'Band/Album/cover.jpg', 11), false);
    assert.equal(isIgnored(idx, 'Band/Album/other.jpg', 10), false);
    await unkeepFile(s, 'Band/Album/cover.jpg');
    assert.deepEqual((await readIgnored(s)).items, []);
});
