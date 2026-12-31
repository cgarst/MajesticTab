// Packs and the small JSON files of song folders, for the gather parity test. Made with the repo's own writer; made-up bytes, no tabs.
import '../helpers/packWasm.mjs';   // builds and loads the .mpak code
import { buildMpak, concatParts, zipParts } from '../../src/mpak/pack.js';
import { sha256 } from '../../src/utils/sha256.js';
import { scoreEntry } from '../helpers/scoreEntry.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const json = (o) => Buffer.from(JSON.stringify(o));
const pack = async (manifest, files, opts) => Buffer.from(await concatParts((await buildMpak(manifest, files, opts)).parts));
const rawZip = async (files) => Buffer.from(await concatParts((await zipParts(Object.entries(files).map(([name, data]) => ({ name, data })))).parts));
const POINTS = (...ms) => ms.map((timeMs, bar) => ({ timeMs, bar, occurrence: 0, pos: 0 }));
const sync = (recording, score, points = POINTS(0, 1000, 2000)) => ({ version: 1, recording, score, anchorType: 'bar', points });

/** Packs in a folder of their own each, so a failure names the one that differs. */
export async function packFixture() {
    const f = {};
    const score = u8('score of a pack');
    const tab = { id: 's1', ...(await scoreEntry('score.gp5', score)) };
    const alt = { id: 's1b', ...(await scoreEntry('score2.gp5', u8('another take of it')) ) };
    const syncBytes = json(sync('rec1', 's1'));

    // a good pack: an alternate score, a YouTube recording, a stored audio file, a sync file with and without an `entries` record, a beat file, stems
    const syncInfo = { size: syncBytes.length, sha256: await sha256(syncBytes) };
    f['Bundles/Good/Good.mpak'] = await pack({
        format: 'mpak', version: 1, id: 'good-pack', createdAt: '2026-01-02T03:04:05Z', generator: { name: 'test' },
        song: { title: 'Good', artist: 'Someone', year: 1999, ids: { musicbrainz: { recording: '11111111-2222-3333-4444-555555555555' } } },
        entries: { 'sync/rec1.json': syncInfo },
        scores: [{ ...tab, label: 'Lead', alternates: [alt] }],
        recordings: [
            { id: 'rec1', role: 'original', label: 'Album', sources: [{ type: 'youtube', videoId: 'abc123abc12' }, { type: 'file', path: 'audio/take.flac', size: 5 }], sync: { s1: 'sync/rec1.json' }, beats: 'beats/rec1.json' },
            { id: 'mix1', role: 'backing', sources: [{ type: 'file', path: 'audio/mix.flac' }], stems: [{ id: 'st1', label: 'Drums', stem: { instrument: 'drums' }, sources: [{ type: 'file', path: 'audio/drums.flac' }] }], stemsComplete: true },
            { id: 'rec2', role: 'solo', sources: [{ type: 'embedded' }], syncFrom: 'rec1', syncOffsetMs: 250 },
        ],
    }, {
        'score.gp5': score, 'score2.gp5': u8('another take of it'), 'sync/rec1.json': syncBytes, 'audio/take.flac': u8('audio'), 'audio/mix.flac': u8('mix'), 'audio/drums.flac': u8('d'),
        'beats/rec1.json': json({ version: 1, recording: 'rec1', beats: [{ timeMs: 0, downbeat: true }, { timeMs: 500 }], sections: [{ name: 'Intro', timeMs: 0 }] }),
    });

    // a pack that opens with warnings of every kind
    const badBeats = json({ version: 1, recording: 'r1', beats: [{ timeMs: 5 }, { timeMs: 5 }] });
    f['Bundles/Warns/Warns.mpak'] = await pack({
        format: 'mpak', version: 1, id: 'warn-pack',
        entries: { 'sync/a.json': { size: 1, sha256: '0'.repeat(64) }, 'beats/b.json': { size: badBeats.length, sha256: '1'.repeat(64) } },
        scores: [{ id: 's1', path: 'score.mid', format: 'midi', sha256: 'f'.repeat(64), size: 3 }],
        recordings: [
            { id: 'r1', role: 'original', sources: [{ type: 'embedded' }, { type: 'file', path: 'audio/gone.flac' }, { type: 'file', path: 'audio/x.flac', size: 99 }], sync: { s1: 'sync/a.json' }, beats: 'beats/b.json' },
            { id: 'r2', role: 'backing', sources: [], sync: { s1: 'sync/missing.json' }, beats: 'beats/missing.json' },
            { id: 'r3', role: 'solo', sources: [], sync: { s1: 'sync/c.json' } },
            { id: 'r4', role: 'other', sources: [], sync: { s1: 'sync/d.json' } },
            { id: 'r5', role: 'other', sources: [], sync: { s1: 'sync/e.json' } },
        ],
    }, {
        'score.mid': u8('midi bytes'), 'sync/a.json': json(sync('r1', 's1')), 'beats/b.json': badBeats, 'audio/x.flac': u8('xx'),
        'sync/c.json': json({ ...sync('wrong', 's1'), anchorType: 'tick', points: [{ timeMs: 0, tick: 0 }] }),
        'sync/e.json': json({ ...sync('r5', 's1'), anchorType: 'tick', points: [{ timeMs: 5, tick: 0 }, { timeMs: 5, tick: 1 }] }),
        'sync/d.json': json({ version: 1, recording: 'r4', score: 's1', anchorType: 'tick', points: [{ timeMs: 0 }] }),
    });

    // manifests that are refused
    // sync maps keyed by ids that are also array indices: JavaScript lists "2" and "10" before "a", whatever the order they were written in
    const one = (id, name, text) => scoreEntry(name, u8(text)).then((e) => ({ id, ...e }));
    // (the manifest text is written by hand: a JavaScript object would put "2" and "10" first before it was ever written)
    const keyOrder = JSON.stringify({
        format: 'mpak', version: 1, scores: [await one('a', 'a.gp5', 'a'), await one('10', 'ten.gp5', 'ten'), await one('2', 'two.gp5', 'two')],
        recordings: [{ id: 'r1', role: 'original', sources: [], sync: 'SYNC' }],
    }).replace('"SYNC"', '{"a":"sync/ma.json","10":"sync/m10.json","2":"sync/m2.json"}');
    f['Bundles/KeyOrder/KeyOrder.mpak'] = await rawZip({ 'manifest.json': Buffer.from(keyOrder), 'a.gp5': u8('a'), 'ten.gp5': u8('ten'), 'two.gp5': u8('two') });
    // archives that are refused, each for its own reason
    const refused = { format: 'mpak', version: 1, scores: [{ id: 'a b', format: 'zip', sha256: 'nope' }], recordings: [{ id: 'r', role: '', sources: 'x' }] };
    f['Bundles/Invalid/Invalid.mpak'] = await rawZip({ 'manifest.json': json(refused) });
    f['Bundles/Newer/Newer.mpak'] = await rawZip({ 'manifest.json': json({ ...refused, version: 2 }) });
    f['Bundles/NoManifest/NoManifest.mpak'] = await rawZip({ 'other.txt': u8('x') });
    f['Bundles/Bom/Bom.mpak'] = await rawZip({ 'manifest.json': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), json({ format: 'mpak', version: 1 })]) });
    f['Bundles/NotJson/NotJson.mpak'] = await rawZip({ 'manifest.json': u8('{ not json') });
    f['Bundles/MissingScore/MissingScore.mpak'] = await rawZip({ 'manifest.json': json({ format: 'mpak', version: 1, scores: [tab] }) });
    f['Bundles/External/External.mpak'] = await rawZip({ 'manifest.json': json({ format: 'mpak', version: 1, scores: [{ id: 's1', externalPath: 'x.pdf', format: 'pdf', sha256: 'a'.repeat(64) }, { id: 's2', externalPath: 'a/./b.pdf', format: 'pdf', sha256: 'a'.repeat(64) }] }) });
    f['Bundles/Garbage/Garbage.mpak'] = Buffer.from('this is not a zip file at all');
    f['Bundles/Tiny/Tiny.mpak'] = Buffer.from('tiny');

    // the same as Good, but forced to ZIP64
    f['Bundles/Zip64/Zip64.mpak'] = await pack({ format: 'mpak', version: 1, scores: [tab], recordings: [{ id: 'r1', role: 'original', sources: [{ type: 'file', path: 'audio/a.flac', size: 4 }] }] }, { 'score.gp5': score, 'audio/a.flac': u8('abcd') }, { zip64Threshold: 100 });

    // bar times need the score's played bars: left to the JavaScript
    f['Bundles/BarTimes/BarTimes.mpak'] = await pack({ format: 'mpak', version: 1, scores: [tab], recordings: [{ id: 'r1', role: 'original', sources: [], sync: { s1: 'sync/bars.json' } }] }, { 'score.gp5': score, 'sync/bars.json': json({ version: 1, recording: 'r1', score: 's1', anchorType: 'bar', points: [0, 1.5, 3] }) });
    return f;
}

const SHA_A = 'a'.repeat(64), SHA_B = 'b'.repeat(64);

/** song.json, book.json, stems.json and sync files: good ones and ones with every kind of problem. */
export function docFixture() {
    const f = {};
    const song = (o) => json({ format: 'majestictab_song', version: 1, ...o });
    // a plain song.json with tabs, recordings and sync entries (one named, one not in the folder, one outside sync/)
    f['Docs/Plain/Plain.gp5'] = Buffer.from('plain score');
    f['Docs/Plain/song.json'] = song({
        song: { title: 'Plain', year: 2001 }, tabs: { [SHA_A]: { label: 'x' }, 'file:notes.txt': {}, 'junk': { a: 1 }, 'bad': 5 },
        recordings: [{ id: 'r1', role: 'original', sources: [{ type: 'youtube', videoId: 'abc123abc12' }, { type: 'file', path: '../up.flac' }, { type: 'file' }] }, { id: 'r1' }, { id: 'a:b' }, { role: 'x' }, 5],
        selected: { original: 'r1', backing: 'ghost' }, sync: [{ file: 'sync/a.json' }, { file: 'sync/missing.json' }, { file: 'elsewhere.json' }, { file: 'sync/a.json' }, 'text', { nofile: 1 }],
    });
    f['Docs/Plain/sync/a.json'] = json({ version: 1, anchorType: 'bar', points: [] });
    f['Docs/Plain/sync/b.json'] = Buffer.from('{ not json');
    f['Docs/Plain/elsewhere.json'] = json({ version: 2, anchorType: 'bar', points: [] });
    // a song.json that is unreadable in each way a file can be (each in a folder of its own)
    f['Docs/Wrong/Wrong.gp5'] = Buffer.from('x'); f['Docs/Wrong/song.json'] = json({ format: 'other', version: 1 });
    f['Docs/Array/Array.gp5'] = Buffer.from('x'); f['Docs/Array/song.json'] = Buffer.from('[1,2]');
    f['Docs/Newer/Newer.gp5'] = Buffer.from('x'); f['Docs/Newer/song.json'] = json({ format: 'majestictab_song', version: 9, extra: true, tabs: [], recordings: {}, sync: 'x', selected: 1, song: 'no' });
    f['Docs/BadVersion/BadVersion.gp5'] = Buffer.from('x'); f['Docs/BadVersion/song.json'] = json({ format: 'majestictab_song', version: 1.5 });
    f['Docs/Bom/Bom.gp5'] = Buffer.from('x'); f['Docs/Bom/song.json'] = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), song({ song: { title: 'Bom' } })]);
    f['Docs/NotJson/NotJson.gp5'] = Buffer.from('x'); f['Docs/NotJson/song.json'] = Buffer.from('{ nope');
    // tab folders with sync files of every verdict
    f['Docs/Tabs/song.json'] = song({});
    f['Docs/Tabs/Lead/Lead.gp5'] = Buffer.from('lead'); f['Docs/Tabs/Lead/sync/ok.json'] = json({ version: 1, anchorType: 'tick', points: [] });
    f['Docs/Tabs/Bass/Bass.gp5'] = Buffer.from('bass'); f['Docs/Tabs/Bass/sync/null.json'] = Buffer.from('null'); f['Docs/Tabs/Bass/sync/zero.json'] = Buffer.from('0');
    f['Docs/Tabs/Drums/Drums.gp5'] = Buffer.from('drums'); f['Docs/Tabs/Drums/sync/kind.json'] = json({ version: 1, anchorType: 'what', points: [] });
    // stem groups: good, with problems, unreadable, not an object
    const stems = (o) => json({ format: 'majestictab_stems', version: 1, ...o });
    f['Docs/Stems/song.json'] = song({});
    f['Docs/Stems/Good/stems.json'] = stems({ mix: 'r1', stems: [{ file: 'a.flac', name: 'A', sha256: SHA_A, size: 3 }] }); f['Docs/Stems/Good/a.flac'] = Buffer.from('aaa');
    f['Docs/Stems/Bad/stems.json'] = stems({ mix: '', stems: [{ file: 'a/b.flac' }, { file: 'x.flac', sha256: 'z', size: -1, name: 3, instrument: [] }, { file: 'x.flac' }, 7, {}, { file: 5, size: 'x' }] });
    f['Docs/Stems/Wrong/stems.json'] = json({ format: 'majestictab_song', version: 1 });
    f['Docs/Stems/Odd/stems.json'] = Buffer.from('[]');
    // a book with a described PDF and slices (one names a page range of the book)
    f['Docs/Albums/A/Books/Book/book.json'] = json({ format: 'majestictab_book', version: 1, book: { title: 'Book', artist: 'A' }, pdfs: { [SHA_B]: { label: 'Vol 1', pages: 10 }, notsha: {} }, ignored: [] });
    f['Docs/Albums/A/Books/Book/Book.pdf'] = Buffer.from('%PDF fake');
    f['Docs/Albums/A/Books/Book/Slice/song.json'] = song({ song: { artist: 'A', album: 'B' } });
    f['Docs/Albums/A/Books/Book/Slice/Slice.gp5'] = Buffer.from('slice');
    f['Docs/Albums/A/Song/Song.gp5'] = Buffer.from('album song');
    f['Docs/Albums/A/Song/song.json'] = song({ tabs: { [SHA_B]: { book: 'Book', startPage: 2, endPage: 3 } } });
    f['Docs/Albums/A/Other/Other.gp5'] = Buffer.from('another');
    f['Docs/Albums/A/Other/song.json'] = song({ tabs: { [SHA_A]: { startPage: null } } });
    f['Docs/Albums/B/Books/NoJson/NoJson.pdf'] = Buffer.from('%PDF none');
    f['Docs/Albums/B/Books/NoJson/book.json'] = Buffer.from('{"format":"majestictab_book","version":1,"pdfs":[],"ignored":"x","book":3}');
    return f;
}
