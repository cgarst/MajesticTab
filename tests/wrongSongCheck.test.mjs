// Run with: node --test tests/wrongSongCheck.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { isOtherSong } from '../src/wrongSongCheck.js';

test('another title is another song', () => {
    assert.equal(isOtherSong('Rosanna', 'Nothing Else Matters'), true);
    assert.equal(isOtherSong('Africa', 'Rosanna'), true);
});

test('a version note, a leading "The", a part number and an artist in front are the same song', () => {
    for (const [file, song] of [['Battery (Remastered)', 'Battery'], ['The Unforgiven', 'Unforgiven'], ['About to Crash Part II', 'About to Crash Part 2'],
        ['Metallica - Battery', 'Battery'], ['Dyers Eve', "Dyer's Eve"]]) assert.equal(isOtherSong(file, song), false, `${file} / ${song}`);
});

test('a missing or placeholder title says nothing', () => {
    assert.equal(isOtherSong('', 'Rosanna'), false);
    assert.equal(isOtherSong(null, 'Rosanna'), false);
    assert.equal(isOtherSong('Untitled', 'Rosanna'), false);
    assert.equal(isOtherSong('Africa', ''), false);
});
