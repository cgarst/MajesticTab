// Which tracks of a score count as guitar (utils/tuningUtils.js): a string count in a track's name is not a string section.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isTrackGuitar, extractScoreMetadata } from '../src/utils/tuningUtils.js';

const track = (name, program, strings = 6) => ({
    name, playbackInfo: { program, primaryChannel: 0 },
    staves: [{ stringTuning: { tunings: Array.from({ length: strings }, (_, i) => 40 + i * 4) } }],
});

test('a guitar whose name gives its number of strings is a guitar', () => {
    assert.ok(isTrackGuitar(track('Player | Maker Model (6 Strings) | Lead', 30)));
    assert.ok(isTrackGuitar(track('Player | Maker Model (8 Strings) | Rhythm', 30, 8)));
    assert.ok(isTrackGuitar(track('7-String Rhythm', 29, 7)));
});

test('a string section and keyboard parts are not guitars', () => {
    assert.ok(!isTrackGuitar(track('Strings', 48)));
    assert.ok(!isTrackGuitar(track('Player | Keyboard (LH)', 0, 12)));
});

test('the string count comes from the guitars, not from a keyboard part written on more strings', () => {
    const meta = extractScoreMetadata({ tracks: [track('Player (8 Strings) | Rhythm', 30, 8), track('Player | Keyboard (LH)', 0, 12)] }, 'guitar');
    assert.equal(meta.stringCount, 8);
    assert.equal(meta.tunings.length, 1);
});
