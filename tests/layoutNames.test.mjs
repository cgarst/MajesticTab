// The naming and fingerprint rules of the song-folder layout (src/storage/layoutNames.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkStorePath } from '../src/storage/contract.js';
import {
    foldName, layoutNameProblems, cleanLayoutName, uniqueName, isReservedWindowsName, isInvisibleFile, listingFingerprint, MAX_NAME_CHARS,
} from '../src/storage/layoutNames.js';

test('cleaning replaces what a backend or Windows refuses and keeps the rest', () => {
    assert.equal(cleanLayoutName('AC/DC'), 'AC_DC');
    assert.equal(cleanLayoutName('What? Why: "now"'), 'What_ Why_ _now_');
    assert.equal(cleanLayoutName('  Mr. Big...  '), 'Mr. Big');
    assert.equal(cleanLayoutName('.hidden'), '_hidden');
    assert.equal(cleanLayoutName('a‮b\u0007c'), 'a_b_c');
    assert.equal(cleanLayoutName('...'), 'Untitled');
    assert.equal(cleanLayoutName('', { fallback: 'Unknown Artist' }), 'Unknown Artist');
});

test('names are NFC, and decomposed input is composed', () => {
    assert.equal(cleanLayoutName('Café'), 'Café');
    assert.deepEqual(layoutNameProblems('Café'), ['not-nfc']);
    assert.deepEqual(layoutNameProblems('Café'), []);
});

test('Windows reserved names are found with or without an extension and are made safe', () => {
    for (const n of ['CON', 'con', 'Aux.txt', 'COM1', 'lpt9.mpak', 'NUL', 'COM²']) assert.ok(isReservedWindowsName(n), n);
    for (const n of ['Console', 'COM10', 'Conan', 'Communication']) assert.ok(!isReservedWindowsName(n), n);
    assert.equal(cleanLayoutName('CON'), 'CON_');
    assert.deepEqual(layoutNameProblems('Nul'), ['reserved-windows-name']);
});

test('a folder never ends in .mpak, a file may', () => {
    assert.deepEqual(layoutNameProblems('Song.mpak', { kind: 'folder' }), ['mpak-suffix']);
    assert.deepEqual(layoutNameProblems('Song.mpak', { kind: 'file' }), []);
    assert.ok(!/\.mpak$/i.test(cleanLayoutName('Song.mpak', { kind: 'folder' })));
});

test('length is capped in characters and in bytes, without splitting a character', () => {
    assert.ok(cleanLayoutName('a'.repeat(300)).length <= MAX_NAME_CHARS);
    const long = cleanLayoutName('\u{1F3B8}'.repeat(100));
    assert.ok(new TextEncoder().encode(long).length <= 240);
    assert.ok(!/[\ud800-\udbff]$/.test(long) && [...long].every((c) => c === '\u{1F3B8}'));
    assert.ok(layoutNameProblems('a'.repeat(101)).includes('too-long'));
});

test('a long file name keeps its extension and its last part', () => {
    const base = 'Illumination Theory_ I. Paradoxe de la lumière noire _ II. Live, Die, Kill _ III. The Embracing Circle';
    const taken = new Set();
    for (const part of ['Guitar', 'Bass', 'Drums', 'Keys', 'Vocals', 'Other']) {
        const name = cleanLayoutName(`${base} - ${part}.m4a`, { kind: 'file' });
        assert.ok(name.endsWith(` - ${part}.m4a`) && name.length <= MAX_NAME_CHARS, name);
        assert.equal(uniqueName(name, taken, { kind: 'file' }), name);
        taken.add(foldName(name));
        const twin = uniqueName(name, taken, { kind: 'file' });
        assert.ok(twin.endsWith(` - ${part} (2).m4a`) && twin.length <= MAX_NAME_CHARS, twin);
    }
    assert.ok(cleanLayoutName(`${'a'.repeat(300)}.gp5`, { kind: 'file' }).endsWith('a.gp5'));
});

test('a cleaned name always passes the contract and has no problems', () => {
    for (const raw of ['AC/DC', 'x:y*z', 'a. ', '.git', 'CON', 'Tést́', 'q?"<>|', 'Song.mpak', ' lead ', '\u{1F3B8}'.repeat(90)]) {
        const name = cleanLayoutName(raw);
        assert.deepEqual(layoutNameProblems(name, { kind: 'folder' }), [], `${raw} -> ${name}`);
        assert.equal(checkStorePath(`Artist/Album/${name}`), `Artist/Album/${name}`);
    }
});

test('names that collide when folded get a numbered twin', () => {
    const taken = new Set(['song', 'song (2)', 'live.mpak'].map(foldName));
    assert.equal(uniqueName('Other', taken), 'Other');
    assert.equal(uniqueName('SONG', taken), 'SONG (3)');
    assert.equal(uniqueName('Live.mpak', taken, { kind: 'file' }), 'Live (2).mpak');
    assert.equal(foldName('Café'), foldName('CAFÉ'));
});

test('a listing fingerprint ignores order and invisible files, and changes with path, size or version', () => {
    const a = { path: 'A/B/S/s.mpak', size: 10, version: 'v1' };
    const b = { path: 'A/B/S/song.json', size: 5, version: 'v1' };
    const base = listingFingerprint([a, b]);
    assert.equal(listingFingerprint([b, a]), base);
    assert.equal(listingFingerprint([a, b, { path: 'A/B/S/.DS_Store', size: 1, version: 'x' }, { path: 'A/B/S/x.flac.part', size: 1, version: 'x' }]), base);
    assert.notEqual(listingFingerprint([{ ...a, size: 11 }, b]), base);
    assert.notEqual(listingFingerprint([{ ...a, version: 'v2' }, b]), base);
    assert.notEqual(listingFingerprint([a, { ...b, path: 'A/B/S/Song.json' }]), base);
    assert.ok(isInvisibleFile('x/._thing') && isInvisibleFile('x/Thumbs.db') && !isInvisibleFile('x/song.json'));
});
