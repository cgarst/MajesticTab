import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanTrackTitleForMatching, searchMusicBrainz } from '../src/musicbrainz.js';
import { cleanTitle } from '../src/libraryStore.js';
import { SUPPORTED_TAB_EXTENSIONS } from '../src/utils/fileHandlingUtils.js';

test('cleanTrackTitleForMatching cleans instrumental and non-word characters', () => {
    assert.equal(cleanTrackTitleForMatching('Battery (Instrumental Version)'), 'battery');
    assert.equal(cleanTrackTitleForMatching('Master of Puppets - Instrumental'), 'master of puppets');
    assert.equal(cleanTrackTitleForMatching('Orion (Live at Wembley)'), 'orion live at wembley');
});

test('SUPPORTED_TAB_EXTENSIONS contains all expected tab formats', () => {
    assert.deepEqual(SUPPORTED_TAB_EXTENSIONS, ['gp', 'gp3', 'gp4', 'gp5', 'gpx', 'pdf', 'txt', 'mpak']);
});

test('searchMusicBrainz respects AbortController signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        async () => {
            await searchMusicBrainz('Metallica', 'artist', { signal: controller.signal });
        },
        (err) => err.name === 'AbortError'
    );
});

test('names in other alphabets stay distinct, and Latin accents do not matter', () => {
    const key = cleanTrackTitleForMatching;
    assert.notEqual(key('Группа крови'), key('Звезда по имени Солнце'));
    assert.equal(key('Группа крови'), 'группа крови');
    assert.notEqual(key('мой'), key('мои'));
    assert.notEqual(key('がき'), key('かき'));
    assert.equal(key('Motörhead'), key('Motorhead'));
    assert.equal(key('Motörhead'.normalize('NFD')), 'motorhead');
    assert.notEqual(key('?'), key('!!!'));
    assert.equal(cleanTitle('Björk (Remastered)'), 'bjork');
    assert.notEqual(cleanTitle('夜に駆ける'), cleanTitle('群青'));
    assert.equal(cleanTitle('(untitled)'), 'untitled');
});
