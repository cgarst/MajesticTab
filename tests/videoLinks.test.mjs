import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanVideoLinks } from '../src/videoLinks.js';

test('keeps web links with their names and drops the rest', () => {
    const out = cleanVideoLinks([
        { performer: ' A. Player ', url: 'https://youtu.be/abc123DEF45' },
        { performer: 'Same', url: 'https://youtu.be/abc123DEF45' },
        { url: 'javascript:alert(1)' },
        { url: 'not an address' },
        { performer: 'Vimeo', url: 'https://vimeo.com/12345' },
        null
    ]);
    assert.deepEqual(out, [{ performer: 'A. Player', url: 'https://youtu.be/abc123DEF45' }, { performer: 'Vimeo', url: 'https://vimeo.com/12345' }]);
});

test('anything but a list gives none', () => {
    assert.deepEqual(cleanVideoLinks(undefined), []);
    assert.deepEqual(cleanVideoLinks('x'), []);
});
