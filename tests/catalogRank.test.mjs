// Run: node tests/catalogRank.test.mjs
// Fixture mirrors real MusicBrainz responses for the query "Metallica".
import assert from 'node:assert/strict';
import { rankCatalogArtists, rankCatalogAlbums, rankCatalogSongs, splitCatalogArtists, splitArtistFromQuery, confirmArtistIntent } from '../src/catalogRank.js';

const artists = [
  { id: 'x2', name: 'Metallica 2', disambiguation: 'Chilean tribal ambient/metal', score: 61, tagCount: 3 },
  { id: 'x3', name: 'Metallica Reloaded', disambiguation: 'Metallica tribute band', score: 60, tagCount: 0 },
  { id: 'dup', name: 'Metallica', disambiguation: 'cover act', score: 100, tagCount: 0 },
  { id: 'real', name: 'Metallica', disambiguation: '', score: 100, tagCount: 65 },
];
const ranked = rankCatalogArtists(artists, 'Metallica');
assert.equal(ranked[0].id, 'real');
assert.equal(ranked.at(-1).id, 'x3');

const albums = [
  { id: 'a1', title: 'Metallica', artist: 'Cloutchaser', artistMbid: 'c', score: 100, primaryType: 'Album' },
  { id: 'a2', title: 'Metallica (8-bit Tribute)', artist: 'Chiptune', score: 100, primaryType: 'Album' },
  { id: 'a3', title: 'Metallica', artist: 'Metallica', artistMbid: 'real', score: 100, primaryType: 'Album' },
];
assert.equal(rankCatalogAlbums(albums, 'Metallica', ranked[0])[0].id, 'a3');

const songs = [
  { title: 'Metallica', artist: 'Unrelated Band', score: 300 },
  { title: 'Enter Sandman', artist: 'Metallica', artistMbid: 'real', score: 150 },
];
assert.equal(rankCatalogSongs(songs, 'Metallica', ranked[0])[0].title, 'Enter Sandman');

// Song-title query: the title match stays on top, junk covers sink.
const s2 = [
  { title: 'Shape of You (8-bit cover)', artist: 'Chip', score: 300 },
  { title: 'Shape of You', artist: 'Ed Sheeran', score: 280 },
];
assert.equal(rankCatalogSongs(s2, 'Shape of You', null)[0].artist, 'Ed Sheeran');
// Weak partial-name artists trail the real artist's albums and songs.
const many = rankCatalogArtists([
  { id: 'x2', name: 'Metallica 2', score: 100, tagCount: 3 },
  { id: 'sk', name: 'Some Kind of Metallica', score: 100, tagCount: 1 },
  { id: 'real', name: 'Metallica', score: 100, tagCount: 65 },
], 'Metallica');
const sp = splitCatalogArtists(many, 'Metallica');
assert.deepEqual(sp.lead.map(a => a.id), ['real']);
assert.deepEqual(sp.rest.map(a => a.id).sort(), ['sk', 'x2']);
assert.equal(splitCatalogArtists(many, 'Metal').rest.length, 0);

// "king nothing metallica": artist + title in one query; the title words lead the songs
const named = [{ id: 'm', name: 'Metallica' }, { id: 'e', name: 'Elvis Presley' }];
const intent = splitArtistFromQuery('king nothing metallica', named);
assert.equal(intent.artist.id, 'm');
assert.equal(intent.rest, 'king nothing');
assert.equal(splitArtistFromQuery('metallica', named), null);
assert.equal(splitArtistFromQuery('master of puppets', named), null);
const tracks = [
  { title: 'Nothing Else Matters', artist: 'Metallica', artistMbid: 'm', score: 540 },
  { title: 'King Nothing', artist: 'Metallica', artistMbid: 'm', score: 500 },
  { title: 'King Nothing', artist: 'Somebody', score: 520 },
];
assert.deepEqual(rankCatalogSongs(tracks, 'king nothing metallica', intent.artist, intent.rest).map(s => s.artist + ':' + s.title),
  ['Metallica:King Nothing', 'Metallica:Nothing Else Matters', 'Somebody:King Nothing']);

// The guess is confirmed only by a song of that artist titled with the leftover words
assert.equal(confirmArtistIntent(intent, tracks), true);
const nothing = { id: 'n', name: 'Nothing' };
const g1 = splitArtistFromQuery('nothing else matters', [nothing]);
assert.equal(g1.rest, 'else matters');
const nem = [{ title: 'Nothing Else Matters', artist: 'Metallica', artistMbid: 'm', score: 540 }, { title: 'Dig', artist: 'Nothing', artistMbid: 'n', score: 400 }];
assert.equal(confirmArtistIntent(g1, nem), false);
const g2 = splitArtistFromQuery('kiss me', [{ id: 'k', name: 'Kiss' }]);
assert.equal(confirmArtistIntent(g2, [{ title: 'Let Me Go, Rock \'n\' Roll', artist: 'Kiss', artistMbid: 'k' }, { title: 'Kiss Me', artist: 'Someone', artistMbid: 's' }]), false);
// a title equal to the whole query is never demoted
assert.equal(rankCatalogSongs(nem, 'nothing else matters', nothing, 'else matters')[0].artist, 'Metallica');
console.log('catalogRank ok');
