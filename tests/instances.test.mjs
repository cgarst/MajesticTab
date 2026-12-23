import test from 'node:test';
import assert from 'node:assert/strict';

const kept = new Map();
globalThis.localStorage = {
    getItem: (k) => kept.get(k) ?? null,
    setItem: (k, v) => kept.set(k, String(v)),
    removeItem: (k) => kept.delete(k),
};

const { MB_INSTANCE_KEY, ART_INSTANCE_KEY, cleanInstanceAddress, setInstance, getInstance, musicBrainzApi, isPublicMusicBrainz, artSource, publicArtUrl } = await import('../src/instances.js');

const cover = 'https://coverartarchive.org/release-group/abc/front-250';

test('a typed address is made into a base', () => {
    assert.equal(cleanInstanceAddress('  '), '');
    assert.equal(cleanInstanceAddress('192.168.1.20:5000'), 'http://192.168.1.20:5000');
    assert.equal(cleanInstanceAddress('nas.local:5000/ws/2/'), 'http://nas.local:5000');
    assert.equal(cleanInstanceAddress('mb.example.com/instance/'), 'https://mb.example.com/instance');
    assert.equal(cleanInstanceAddress('http://mb.example.com'), 'http://mb.example.com');
    assert.equal(cleanInstanceAddress('ftp://mb.example.com'), null);
    assert.equal(cleanInstanceAddress('user:pw@mb.example.com'), null);
    assert.equal(cleanInstanceAddress('two words'), null);
});

test('without an instance the public instances are used', () => {
    kept.clear();
    assert.equal(musicBrainzApi(), 'https://musicbrainz.org/ws/2');
    assert.equal(artSource(cover), cover);
    assert.equal(publicArtUrl(cover), cover);
});

test('an instance replaces both instances, and a cover maps back', () => {
    setInstance(MB_INSTANCE_KEY, 'http://nas.local:5000');
    setInstance(ART_INSTANCE_KEY, 'http://nas.local:8080');
    assert.equal(musicBrainzApi(), 'http://nas.local:5000/ws/2');
    assert.equal(isPublicMusicBrainz(`${musicBrainzApi()}/artist`), false);
    assert.equal(artSource(cover), 'http://nas.local:8080/release-group/abc/front-250');
    assert.equal(publicArtUrl(artSource(cover)), cover);
    assert.equal(artSource('data:image/png;base64,x'), 'data:image/png;base64,x');
});

test("the public instance's own address and an empty field remove the instance", () => {
    setInstance(MB_INSTANCE_KEY, 'https://musicbrainz.org');
    setInstance(ART_INSTANCE_KEY, '');
    assert.equal(getInstance(MB_INSTANCE_KEY), '');
    assert.equal(getInstance(ART_INSTANCE_KEY), '');
});
