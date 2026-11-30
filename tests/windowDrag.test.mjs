// Run with: node --test tests/windowDrag.test.mjs
// The one rule for moving the window on macOS and Windows (src/windowDrag.js): the top band moves it on every screen, except on what can be clicked or typed in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isTitleBarPress } from '../src/windowDrag.js';

// a stand-in element: `closest` answers for the selectors the element or an ancestor matches
const el = ({ interactive = false, marked = false } = {}) => ({ closest: () => (interactive ? {} : null), hasAttribute: (a) => marked && a === 'data-tauri-drag-region' });

test('a press in the top band on plain content moves the window, wherever it is (a full-window prompt included)', () => {
    assert.equal(isTitleBarPress({ y: 10, target: el() }), true);
    assert.equal(isTitleBarPress({ y: 40, target: el() }), true);
    assert.equal(isTitleBarPress({ y: 41, target: el() }), false, 'below the band');
});

test('controls, Tauri\'s own marked regions, fullscreen and Reading mode below its strip are left alone', () => {
    assert.equal(isTitleBarPress({ y: 10, target: el({ interactive: true }) }), false);
    assert.equal(isTitleBarPress({ y: 10, target: el({ marked: true }) }), false, 'Tauri handles a marked element itself');
    assert.equal(isTitleBarPress({ y: 10, target: el(), fullscreen: true }), false);
    assert.equal(isTitleBarPress({ y: 15, target: el(), readingMode: true }), true);
    assert.equal(isTitleBarPress({ y: 30, target: el(), readingMode: true }), false, 'the score under the Reading mode strip stays clickable');
});

test('wiring: installed on macOS and Windows only', async () => {
    const fs = await import('node:fs');
    const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
    assert.equal((main.match(/installWindowDrag\(appWindow\);/g) || []).length, 2);
    assert.match(main, /root\.classList\.add\('tauri-macos'\);\n\s*const appWindow = [^\n]+\n\s*installWindowDrag\(appWindow\);/);
    assert.match(main, /root\.classList\.add\('tauri-windows'\);\n\s*const appWindow = [^\n]+\n\s*installWindowDrag\(appWindow\);/);
});
