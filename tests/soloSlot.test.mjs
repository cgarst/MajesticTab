// The third part, Solo: the role mapping, a stem set's solo mix, which recording of a pack fills it and the shared-map flag.
import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage ||= {
    getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => { store.delete(k); },
    key: (i) => [...store.keys()][i] ?? null, get length() { return store.size; },
};

const { partOfRole, roleForPart } = await import('../src/audioSync/slots.js');
const { canSolo, defaultMutedIds, getMutedIds } = await import('../src/audioSync/stemSet.js');
const { mapRecordingsToSlots } = await import('../src/mpak.js');
const { preferredSlot, setDefaultPart, slotOfFileName } = await import('../src/audioSync/libraryAudio.js');
const { isSyncSharedFromOriginal, setSyncSharedFromOriginal } = await import('../src/audioSync/syncStore.js');

const stems = [{ audioId: 'g', instrument: 'guitar' }, { audioId: 'b', instrument: 'bass' }, { audioId: 'd', instrument: 'drums' }];
const file = (id, role) => ({ id, role, sources: [{ type: 'file', path: `audio/${id}.mp3` }] });

test('a role lists a recording under its part, and a move changes the role only as far as that needs', () => {
    assert.deepEqual(['solo', 'backing', 'live', undefined].map(partOfRole), ['solo', 'backing', 'original', 'original']);
    assert.equal(roleForPart('live', 'solo'), 'solo');
    assert.equal(roleForPart('solo', 'original'), 'alternate');
    assert.equal(roleForPart('live', 'original'), 'live');
});

test('Solo of a stem set is the set with everything but the guitar muted, and cannot unmute the rest', () => {
    assert.deepEqual(defaultMutedIds(stems, 'solo'), ['b', 'd']);
    assert.deepEqual(defaultMutedIds(stems, 'solo', 'bass'), ['g', 'd']);
    assert.deepEqual(defaultMutedIds(stems, 'backing'), ['g']);
    const storage = { getItem: () => '[]' };
    assert.deepEqual(getMutedIds('A - B', 'solo', stems, 'guitar', storage), ['b', 'd']);
    assert.equal(canSolo(stems), true);
    assert.equal(canSolo([stems[0]]), false);
    assert.equal(canSolo(stems.slice(1)), false);
});

test('a solo recording of a pack takes the Solo slot, and is never taken for the full band', () => {
    const slots = mapRecordingsToSlots({ recordings: [file('o', 'original'), file('s', 'solo'), file('t', 'solo')] });
    assert.deepEqual([slots.original.id, slots.backing, slots.solo.id], ['o', null, 's']);
    const only = mapRecordingsToSlots({ recordings: [file('s', 'solo')] });
    assert.deepEqual([only.original, only.solo.id], [null, 's']);
    const first = mapRecordingsToSlots({ recordings: [file('s', 'solo'), file('l', 'live')] });
    assert.deepEqual([first.original.id, first.solo.id], ['l', 's']);
});

test('a song opens on Solo when that is its only file, or the part used last', () => {
    store.clear();
    store.set('audio_file_a%20-%20b_solo', 'x');
    assert.equal(preferredSlot('A - B'), 'solo');
    store.set('audio_file_a%20-%20b_original', 'y');
    assert.equal(preferredSlot('A - B'), 'original');
    store.set('real_audio_last_slot_a%20-%20b', 'solo');
    assert.equal(preferredSlot('A - B'), 'solo');
    store.clear();
    store.set('yt_track_a%20-%20b_solo', 'abcdefghijk');
    assert.equal(preferredSlot('A - B'), 'solo');
});

test('a song opens on the default part when it has it, else on full band, backing, then solo', () => {
    store.clear();
    const video = (slot) => store.set(`yt_track_a%20-%20b_${slot}`, 'abcdefghijk');
    setDefaultPart('backing');
    assert.equal(preferredSlot('A - B'), 'original');
    video('original'); video('solo');
    assert.equal(preferredSlot('A - B'), 'original');
    video('backing');
    assert.equal(preferredSlot('A - B'), 'backing');
    store.set('real_audio_last_slot_a%20-%20b', 'solo');
    assert.equal(preferredSlot('A - B'), 'solo');
    store.clear();
    setDefaultPart('solo');
    video('backing');
    assert.equal(preferredSlot('A - B'), 'backing');
});

test('a file name says which part it is', () => {
    assert.deepEqual(['Song (backing track).mp3', 'Song no guitar.mp3', 'Song - guitar only.mp3', 'Isolated Guitar.mp3', 'Solo Song.mp3'].map(slotOfFileName),
        ['backing', 'backing', 'solo', 'solo', 'original']);
});

test('following the original’s map is kept for Backing and Solo apart', () => {
    const m = new Map();
    const s = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
    m.set('audio_sync_share_a', '1');
    assert.deepEqual([isSyncSharedFromOriginal('a', s), isSyncSharedFromOriginal('a', s, 'solo')], [true, false]);
    setSyncSharedFromOriginal('a', true, s, 'solo');
    setSyncSharedFromOriginal('a', false, s);
    assert.deepEqual([isSyncSharedFromOriginal('a', s), isSyncSharedFromOriginal('a', s, 'solo')], [false, true]);
});
