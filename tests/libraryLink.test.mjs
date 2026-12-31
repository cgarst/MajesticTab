import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLibraryLink } from '../src/libraryLink.js';

test('reads the address and key of a connect-library link', () => {
    const url = 'https://library.example.org/exec?a=1&b=2';
    const link = `majestictab://connect-library?url=${encodeURIComponent(url)}&key=${encodeURIComponent('a+b &c')}`;
    assert.deepEqual(parseLibraryLink(link), { url, key: 'a+b &c' });
});

test('ignores other links', () => {
    assert.equal(parseLibraryLink('majestictab://add-provider?url=x'), null);
    assert.equal(parseLibraryLink('https://library.example.org/connect-library'), null);
    assert.equal(parseLibraryLink('not a link'), null);
});
