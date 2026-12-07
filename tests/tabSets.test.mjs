// tests/tabSets.test.mjs
// Tab sets: the link rule for one pack and reading sets back (with broken links). All data here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSets, resolveSets, visibleTabs } from '../src/tabSets.js';

test('linkSets: scores with one origin are a set, the first is the head, no origin stands alone', () => {
    const m = linkSets([
        { id: 'gp' }, { id: 'a', origin: 'X' }, { id: 'b', origin: 'X' }, { id: 'c', origin: 'X' }, { id: 'mine' },
    ]);
    assert.deepEqual([...m], [['b', 'a'], ['c', 'a']]);
});

test('linkSets: the primary score heads its set, origins compare byte for byte, a set of one is nothing', () => {
    assert.deepEqual([...linkSets([{ id: 'p', origin: 'X' }, { id: 'q', origin: 'x' }, { id: 'r', origin: 'X' }])], [['r', 'p']]);
    assert.equal(linkSets([{ id: 'p', origin: 'X' }, { id: 'q', origin: 'Y' }]).size, 0);
    assert.equal(linkSets([{ id: 'p', origin: '' }, { id: 'q', origin: '' }]).size, 0);
    assert.equal(linkSets(undefined).size, 0);
});

test('resolveSets: heads are listed once, variants hang off them, a broken link stands alone', () => {
    const tabs = [
        { id: 'h' }, { id: 'v1', variantOf: 'h' }, { id: 'v2', variantOf: 'h' }, { id: 'solo' },
        { id: 'gone', variantOf: 'missing' }, { id: 'self', variantOf: 'self' }, { id: 'chain', variantOf: 'v1' },
    ];
    const { heads, variantsOf, headIdOf } = resolveSets(tabs);
    assert.deepEqual(heads.map((t) => t.id), ['h', 'solo', 'gone', 'self', 'chain']);
    assert.deepEqual(variantsOf.get('h').map((t) => t.id), ['v1', 'v2']);
    assert.equal(headIdOf.get('v2'), 'h');
    assert.equal(headIdOf.get('chain'), 'chain');
});

test('visibleTabs', () => {
    const song = { tabOptions: [{ id: 'gp' }, { id: 'h' }, { id: 'v', variantOf: 'h' }] };
    assert.deepEqual(visibleTabs(song).map((t) => t.id), ['gp', 'h']);
    assert.deepEqual(visibleTabs({}), []);
});
