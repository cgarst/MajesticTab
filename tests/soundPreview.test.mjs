import test from 'node:test';
import assert from 'node:assert/strict';
import { previewLines, stemPartTexts, synthNote, NOTHING } from '../src/audioSync/soundPreview.js';

const now = { original: 'Studio take', backing: 'Backing video' };
const set = (...names) => names.map((instrument) => ({ instrument }));
const texts = (lines) => lines.map((l) => l.text);
const changed = (lines) => lines.filter((l) => l.changes).map((l) => l.part);

test('a video or file changes only the part it goes to', () => {
    const video = previewLines(now, { type: 'video', part: 'solo' });
    assert.deepEqual(texts(video), ['Studio take', 'Backing video', 'The video you add']);
    assert.deepEqual(changed(video), ['solo']);
    const file = previewLines(now, { type: 'file', part: 'backing', name: 'live.flac' });
    assert.deepEqual(texts(file), ['Studio take', 'live.flac', NOTHING]);
    assert.deepEqual(changed(file), ['backing']);
});

test('another version of Full band changes nothing that plays', () => {
    const lines = previewLines(now, { type: 'file', part: 'original', name: 'live.flac', alternate: true });
    assert.deepEqual(changed(lines), []);
    assert.equal(lines[0].text, 'Studio take');
});

test('with no part chosen nothing changes', () => {
    assert.deepEqual(changed(previewLines(now, null)), []);
    assert.deepEqual(texts(previewLines({}, null)), [NOTHING, NOTHING, NOTHING]);
});

test('stems serve all three parts', () => {
    const lines = previewLines(now, { type: 'stems', stems: set('guitar', 'bass', 'drums', 'vocals') });
    assert.deepEqual(texts(lines), ['All 4 stems', 'Without the guitar', 'Guitar alone']);
    assert.deepEqual(changed(lines), ['original', 'backing', 'solo']);
});

test('bass mode mutes and solos the bass', () => {
    assert.deepEqual(stemPartTexts(set('guitar', 'bass'), 'bass'), { original: 'All 2 stems', backing: 'Without the bass', solo: 'Bass alone' });
});

test('a set with no guitar offers no Solo and mutes nothing', () => {
    const lines = previewLines(now, { type: 'stems', stems: set('bass', 'drums') });
    assert.equal(lines[1].text, 'All stems, no guitar to mute');
    assert.equal(lines[2].text, 'Not offered: needs a guitar and one other');
    assert.deepEqual(changed(lines), ['original', 'backing']);
});

test('a set of guitars only leaves Backing with nothing', () => {
    const t = stemPartTexts(set('guitar', 'guitar'));
    assert.equal(t.backing, 'Nothing left to play');
    assert.equal(t.solo, 'Not offered: needs a guitar and one other');
});

test('a split not made yet is described by what it looks for', () => {
    assert.deepEqual(stemPartTexts([]), { original: 'All stems', backing: 'Without the guitar', solo: 'Guitar alone' });
});

test('the synth note names only the parts it covers, in the dock order', () => {
    assert.equal(synthNote([]), '');
    assert.equal(synthNote(['original']), 'On this tab, the synth plays Full band until you add a recording.');
    assert.equal(synthNote(['solo', 'original', 'backing']), 'On this tab, the synth plays Full band, Backing and Guitars until you add a recording.');
    assert.equal(synthNote(['backing', 'solo'], 'bass'), 'On this tab, the synth plays Backing and Bass until you add a recording.');
});
