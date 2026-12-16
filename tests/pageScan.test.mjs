import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanPage, pageSize, scanFileName, pictureType, pictureError, isSpread, findGutter, PAGE_WIDTH_PT } from '../src/pageScan/cleanup.js';

/** A page lit from the left (paper 230 down to 90), with 2px staff lines and a mark at 40% of the paper's brightness. */
function shadedPage(width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    const lineAt = (y) => y >= 100 && y < 200 && y % 20 < 2;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const paper = 230 - (140 * x) / width;
            const value = lineAt(y) ? paper * 0.4 : paper;
            data.set([value, value, value, 255], (y * width + x) * 4);
        }
    }
    return data;
}

test('uneven light comes out as white paper and dark lines', () => {
    const width = 800, height = 600;
    const data = shadedPage(width, height);
    cleanPage(data, width, height);
    for (const x of [5, 200, 400, 600, 794]) {
        assert.ok(data[(50 * width + x) * 4] > 240, `paper at ${x}: ${data[(50 * width + x) * 4]}`);
        assert.ok(data[(100 * width + x) * 4] < 100, `line at ${x}: ${data[(100 * width + x) * 4]}`);
    }
});

test('a PDF page is always the same width', () => {
    assert.deepEqual(pageSize(2000, 2600), [PAGE_WIDTH_PT, 796]);
});

test('a title becomes a safe file name', () => {
    assert.equal(scanFileName('AC/DC: Riff?'), 'AC DC Riff.pdf');
    assert.equal(scanFileName('  '), 'Scanned tab.pdf');
    assert.equal(scanFileName('..hidden'), 'hidden.pdf');
});

test('a picture is known by its bytes, not its name', () => {
    const of = (...parts) => pictureType(new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p))));
    assert.equal(of([0xFF, 0xD8, 0xFF, 0xE0]), 'image/jpeg');
    assert.equal(of([0, 0, 0, 24], 'ftypheic'), 'image/heic');
    assert.equal(of([0, 0, 0, 24], 'ftypmif1'), 'image/heic');
    assert.equal(of('nothing'), '');
    assert.match(pictureError('a.jpg', 'image/heic'), /is a HEIC picture/);
});

test('a wide outline is an open book, cut at the shadow of its spine', () => {
    const quad = (w, h) => ({ topLeft: { x: 0, y: 0 }, topRight: { x: w, y: 0 }, bottomRight: { x: w, y: h }, bottomLeft: { x: 0, y: h } });
    assert.equal(isSpread(quad(1600, 1100)), true);
    assert.equal(isSpread(quad(850, 1100)), false);
    const w = 200, h = 100;
    const sheet = (dark) => {
        const data = new Uint8ClampedArray(w * h * 4).fill(230);
        for (let y = 0; y < h; y++) for (const [x, v] of dark(y)) data.fill(v, (y * w + x) * 4, (y * w + x) * 4 + 3);
        return data;
    };
    assert.equal(findGutter(sheet(() => [[110, 150]]), w, h), 110);
    // A bar line down part of the page is not the spine
    assert.equal(findGutter(sheet((y) => (y < 50 ? [[90, 0]] : [])), w, h), 100);
});
