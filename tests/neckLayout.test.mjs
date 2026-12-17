// Where per-track fretboard necks go (src/fretboard/neckLayout.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutNecks } from '../src/fretboard/neckLayout.js';

const W = 1150;
const H = 136;
const columns = (cells) => new Set(cells.map(c => c.x)).size;

test('two necks sit side by side, centred, at about half size', () => {
    const { scale, cells } = layoutNecks([H, H], W, H);
    assert.equal(columns(cells), 2);
    assert.ok(scale > 0.48 && scale <= 0.5);
    assert.ok(Math.abs(cells[0].y - (H - cells[0].height) / 2) < 1e-9);
});

test('the taller box of the hand bar rows keeps two necks side by side', () => {
    assert.equal(columns(layoutNecks([H, H], W, H + 16).cells), 2);
});

test('three and four necks make a grid of two, five a grid of three', () => {
    assert.equal(columns(layoutNecks([H, H, H], W, H).cells), 2);
    assert.equal(columns(layoutNecks([H, H, H, H], W, H).cells), 2);
    assert.equal(columns(layoutNecks([H, H, H, H, H], W, H).cells), 3);
});

test('necks of different string counts keep their shape and stay inside the box', () => {
    const heights = [136, 111, 149];
    const { cells } = layoutNecks(heights, W, H);
    cells.forEach((c, i) => {
        assert.ok(Math.abs(c.width / c.height - W / heights[i]) < 1e-9);
        assert.ok(c.x >= 0 && c.y >= -1e-9 && c.x + c.width <= W + 1e-9 && c.y + c.height <= H + 1e-9);
    });
});
