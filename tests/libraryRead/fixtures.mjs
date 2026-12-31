// Folders for the native library read's tests (tests/libraryReadNative.test.mjs). Contents are made-up bytes, never tabs.
import fsp from 'node:fs/promises';
import path from 'node:path';

const T0 = 1_700_000_000_000;
const text = (s) => Buffer.from(s);

/** path -> contents. Every file gets its own fixed modified time, so versions are the same on every run. */
export function baseFixture() {
    const f = {};
    const big = Buffer.alloc(700 * 1024, 7);   // more than one hashing chunk
    // a plain song with a score, a sync folder, an unmapped file, a nested folder and a Windows-reserved name
    f['Band/Album/Tune/Tune.gp5'] = text('score of tune');
    f['Band/Album/Tune/song.json'] = text('{"version":1}');
    f['Band/Album/Tune/sync/yt.json'] = text('{"version":1,"anchorType":"bar","points":[]}');
    f['Band/Album/Tune/take.flac'] = text('audio');
    f['Band/Album/Tune/Extra/notes.bin'] = text('x');
    f['Band/Album/Tune/CON.txt'] = text('reserved name');
    f['Band/Album/Tune/Thumbs.db'] = text('invisible');
    f['Band/Album/Tune/what?.gp5'] = text('unreadable name');
    // a pack, a text tab, a big score and an empty score
    f['Band/Album/Packed/Packed.mpak'] = text('PK not really');
    f['Band/Album/Notes/lyrics.txt'] = text('la la');
    f['Band/Album/Big/Big.gp5'] = big;
    f['Band/Album/Empty/Empty.gp3'] = Buffer.alloc(0);
    // a song with two tab folders, a stem group, and a folder that is both a stem group and a score
    f['Band/Album/Multi/song.json'] = text('{"version":1}');
    f['Band/Album/Multi/Lead/Lead.gp5'] = text('lead');
    f['Band/Album/Multi/Lead/sync/a.json'] = text('{}');
    f['Band/Album/Multi/Bass/Bass.gp5'] = text('bass');
    f['Band/Album/Multi/Stems1/stems.json'] = text('{}');
    f['Band/Album/Multi/Stems1/drums.flac'] = text('d');
    f['Band/Album/Multi/Stems1/readme.md'] = text('r');
    f['Band/Album/Multi/Bad/stems.json'] = text('{}');
    f['Band/Album/Multi/Bad/x.gp5'] = text('x');
    // a book with a PDF and a slice, both markers, loose files in a container
    f['Band/Album/Books/Songbook/book.json'] = text('{"version":1}');
    f['Band/Album/Books/Songbook/Songbook.pdf'] = text('%PDF');
    f['Band/Album/Books/Songbook/Slice One/song.json'] = text('{"version":1}');
    f['Band/Album/Books/Songbook/Slice One/one.gp5'] = text('slice');
    f['Band/Album/Both/song.json'] = text('{"version":1}');
    f['Band/Album/Both/book.json'] = text('{"version":1}');
    f['Band/Album/loose.mp3'] = text('loose in a container');
    // case twins, a decomposed (non-NFC) name, and names that sort differently in UTF-16 and UTF-8
    f['Band/Album/Twin/Twin.gp5'] = text('twin a');
    f['band/album/twin/twin.gp5'] = text('twin b');
    f['Band/Album/Café/Café.gp5'] = text('nfd');
    f['Band/Album/\u{1d11e} Clef/clef.gp5'] = text('astral');
    f['Band/Album/ｱ Kana/kana.gp5'] = text('bmp high');
    // names the layout reserves, and files at the top
    f['_library/records/r.json'] = text('{}');
    f['soundfonts/a.sf2'] = text('sf');
    f['profile.json'] = text('{}');
    f['readme.txt'] = text('top');
    return f;
}

export async function writeFixture(root, files) {
    let i = 0;
    for (const [rel, bytes] of Object.entries(files)) {
        if (process.platform === 'win32' && rel.includes('?')) continue;   // Windows cannot hold the name
        const full = path.join(root, ...rel.split('/'));
        await fsp.mkdir(path.dirname(full), { recursive: true });
        await fsp.writeFile(full, bytes);
        const when = new Date(T0 + (i++) * 1000);
        await fsp.utimes(full, when, when);
    }
    await fsp.mkdir(path.join(root, 'Empty folder'), { recursive: true });
    await fsp.mkdir(path.join(root, 'Hidden and half'), { recursive: true });
    await fsp.writeFile(path.join(root, 'Hidden and half/.hidden'), 'h');
    await fsp.writeFile(path.join(root, 'Hidden and half/half.part'), 'p');
}
