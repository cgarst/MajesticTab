// Run with: node --test tests/emptyVoices.test.mjs
// Voices a staff never uses are left out before alphaTab parses a Guitar Pro 7+ file; every bar of a staff keeps the same number.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { trimGpifVoices, withoutEmptyVoices } from '../src/utils/emptyVoices.js';

const fflate = createRequire(new URL('../build/tauri/package.json', import.meta.url))('fflate');

/** `staves` is a list of staves, each a list of its bars' voices. */
const gpif = (staves) => {
    const count = staves[0].length;
    const id = (staff, bar) => staff * count + bar;
    const masters = staves[0].map((_, bar) => `<MasterBar><Bars>${staves.map((_s, staff) => id(staff, bar)).join(' ')}</Bars></MasterBar>`);
    const bars = staves.flatMap((staff, s) => staff.map((voices, b) => `<Bar id="${id(s, b)}"><Clef>G2</Clef><Voices>${voices}</Voices></Bar>`));
    return `<GPIF><MasterBars>${masters.join('')}</MasterBars><Bars>\n${bars.join('\n')}\n</Bars></GPIF>`;
};
const voicesIn = (xml) => [...xml.matchAll(/<Voices>([^<]*)</g)].map((m) => m[1]);

test('a staff with one voice keeps one', () => {
    assert.deepEqual(voicesIn(trimGpifVoices(gpif([['0 -1 -1 -1', '1 -1 -1 -1']]))), ['0', '1']);
});

test('one bar with a second voice keeps it in every bar of that staff, and in no other staff', () => {
    const out = trimGpifVoices(gpif([['0 -1 -1 -1', '1 2 -1 -1', '3 -1 -1 -1'], ['4 -1 -1 -1', '5 -1 -1 -1', '6 -1 -1 -1']]));
    assert.deepEqual(voicesIn(out), ['0 -1', '1 2', '3 -1', '4', '5', '6']);
});

test('an unused voice before a used one stays, so the used one keeps its place', () => {
    assert.deepEqual(voicesIn(trimGpifVoices(gpif([['-1 0 -1 -1', '-1 -1 1 -1']]))), ['-1 0 -1', '-1 -1 1']);
});

test('nothing to trim, and bars laid out in a way this does not know, are left alone', () => {
    assert.equal(trimGpifVoices(gpif([['0 1 2 3', '4 -1 -1 -1']])), null);
    const plain = gpif([['0 -1 -1 -1', '1 -1 -1 -1']]);
    assert.equal(trimGpifVoices(plain.replace('<Bars>1</Bars>', '<Bars>0</Bars>')), null, 'a bar used twice');
    assert.equal(trimGpifVoices(plain.replace('<Bars>1</Bars>', '<Bars>-1</Bars>')), null, 'a staff without a bar');
    assert.equal(trimGpifVoices(plain.replace('<Bars>1</Bars>', '<Bars>1 0</Bars>')), null, 'staves that come and go');
});

test('the copy holds the other files as they were, and the given bytes do not change', () => {
    globalThis.fflate = fflate;
    try {
        const style = new Uint8Array([1, 2, 3]);
        const bytes = fflate.zipSync({ 'Content/score.gpif': fflate.strToU8(gpif([['0 -1 -1 -1']])), 'Content/BinaryStylesheet': style });
        const before = bytes.slice();
        const out = fflate.unzipSync(withoutEmptyVoices(bytes));
        assert.deepEqual(voicesIn(fflate.strFromU8(out['Content/score.gpif'])), ['0']);
        assert.deepEqual(out['Content/BinaryStylesheet'], style);
        assert.deepEqual(bytes, before);
        for (const other of [new Uint8Array([24, 70, 73]), new Uint8Array([0x50, 0x4b, 9, 9]), fflate.zipSync({ 'a.txt': style })]) assert.equal(withoutEmptyVoices(other), other);
    } finally { delete globalThis.fflate; }
});
