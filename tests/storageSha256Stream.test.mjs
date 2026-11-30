// Run with: node --test tests/storageSha256Stream.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSha256, sha256OfChunks } from '../src/storage/sha256Stream.js';
import { sha256 } from '../src/mpak/core/index.js';

const bytes = (n, seed = 1) => { const b = new Uint8Array(n); let x = seed; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24; } return b; };

test('matches Web Crypto for every length around the block and padding edges, in any chunking', async () => {
    for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000, 65537]) {
        const b = bytes(n, n + 1);
        const want = await sha256(b);
        assert.equal(createSha256().update(b).digest(), want, `whole ${n}`);
        for (const step of [1, 7, 63, 64, 65, 4096]) {
            const s = createSha256();
            for (let i = 0; i < n; i += step) s.update(b.subarray(i, Math.min(n, i + step)));
            assert.equal(s.digest(), want, `${n} in steps of ${step}`);
        }
    }
});

test('known vector, chunk iterable helper, and a digest can be taken once', async () => {
    assert.equal(createSha256().update(new TextEncoder().encode('abc')).digest(), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const b = bytes(10000);
    async function* gen() { for (let i = 0; i < b.length; i += 999) yield b.subarray(i, i + 999); }
    assert.equal(await sha256OfChunks(gen()), await sha256(b));
    const s = createSha256(); s.digest();
    assert.throws(() => s.digest());
    assert.throws(() => s.update(b));
});

test('a larger input (8 MB) in 1 MB chunks matches', async () => {
    const b = bytes(8 << 20, 9);
    const s = createSha256();
    for (let i = 0; i < b.length; i += 1 << 20) s.update(b.subarray(i, i + (1 << 20)));
    assert.equal(s.digest(), await sha256(b));
});
