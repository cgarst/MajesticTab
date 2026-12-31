import test from 'node:test';
import assert from 'node:assert/strict';
import { AMP_HEIGHT, boardLayout } from '../src/rig/boardLayout.js';

const chain = { pre: [5, 3], post: [4, 3] };
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function check(layout) {
    const boxes = [...layout.pre, ...layout.post, { ...layout.amp, h: AMP_HEIGHT }];
    for (const [i, a] of boxes.entries()) {
        assert.ok(a.x >= 0 && a.x + a.w <= layout.width, `inside the board: ${JSON.stringify(a)}`);
        assert.ok(a.y >= 0 && a.y + a.h <= layout.height);
        for (const b of boxes.slice(i + 1)) assert.ok(!overlaps(a, b), 'nothing overlaps');
    }
    assert.doesNotMatch(layout.wire, /NaN|undefined/);
}

test('the arrangement follows the room, at every width, without overlaps', () => {
    for (let width = 280; width <= 1600; width += 7) check(boardLayout({ width, ...chain }));
    assert.equal(boardLayout({ width: 1200, ...chain }).kind, 'row');
    assert.equal(boardLayout({ width: 786, ...chain }).kind, 'snake');
    assert.equal(boardLayout({ width: 358, ...chain }).kind, 'column');
});

test('a chain longer than the room scrolls instead of squeezing', () => {
    const many = { pre: [5, 5, 5, 3], post: [4, 4] };
    const layout = boardLayout({ width: 700, ...many });
    assert.equal(layout.kind, 'snake');
    assert.ok(layout.width > 700);
    check(layout);
});

test('a side with no pedals takes no room, so the amp head is at the top', () => {
    for (const width of [520, 810, 1200]) {
        const bare = boardLayout({ width, pre: [], post: [] });
        assert.equal(bare.amp.y, 0);
        assert.equal(bare.height, AMP_HEIGHT);
    }
    const after = boardLayout({ width: 810, pre: [], post: [4, 3] });
    assert.equal(after.amp.y, 0);
    check(after);
    const before = boardLayout({ width: 810, pre: [3], post: [] });
    assert.equal(before.height, before.amp.y + AMP_HEIGHT);
    check(before);
});

test('empty sides and an open strip', () => {
    for (const width of [358, 786, 1200]) check(boardLayout({ width, pre: [], post: [] }));
    const closed = boardLayout({ width: 358, ...chain });
    const open = boardLayout({ width: 358, ...chain, open: ['post', 0] });
    assert.ok(open.post[0].h > closed.post[0].h);
    assert.ok(open.post[1].y > closed.post[1].y);
    check(open);
});
