// Run with: node --test tests/syncTreeUi.test.mjs
// Wiring step 6 UI: the auto sync branch for the folder library (real controller, fake library and stores) and source patterns for the call sites that cannot be imported in node
// (syncUi.js needs the DOM). Nothing here was looked at in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAutoSyncController } from '../src/autoSync.js';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { runTreeSync, emptyBaseline } from '../src/storage/treeSync.js';

const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const enc = new TextEncoder();
const mk = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };

function deps(overrides = {}) {
    const calls = { reports: [], pulled: 0, remembered: [], states: [] };
    const store = { location: 'bucket/lib' };
    return { calls, d: {
        isEnabled: () => true, getTarget: () => 's3', openStore: async () => ({ status: 'ready', store }),
        onRememberLocation: (l) => calls.remembered.push(l), onPulledChanges: () => calls.pulled++, onReport: (r) => calls.reports.push(r),
        onStateChange: (s) => calls.states.push({ ...s }), isOnline: () => true, isBusy: () => false, now: () => 1, ...overrides,
    } };
}

test('the tree is synced, the report is handed on and a change on this device is announced', async () => {
    const a = await mk(), c = await mk();
    await c.write('B/A/Two/two.gp5', enc.encode('t2'));
    const { d, calls } = deps({ treeSync: async () => runTreeSync({ local: a, remote: c, baseline: emptyBaseline(), auto: true }) });
    const res = await createAutoSyncController(d).run();
    assert.equal(res.status, 'ok');
    assert.equal(calls.reports.length, 1); assert.equal(calls.reports[0].entries[0].path, 'B/A/Two/two.gp5');
    assert.equal(calls.pulled, 1); assert.deepEqual(calls.remembered, ['s3|bucket/lib']);
});

test('more than 20 songs pauses auto sync with "review" and the number, and applies nothing', async () => {
    const a = await mk(), c = await mk();
    for (let i = 0; i < 25; i++) await c.write(`B/A/S${i}/s.gp5`, enc.encode('x'));
    const { d, calls } = deps({ treeSync: async () => runTreeSync({ local: a, remote: c, baseline: emptyBaseline(), auto: true }) });
    const ctrl = createAutoSyncController(d);
    const res = await ctrl.run();
    assert.deepEqual([res.status, res.reason], ['paused', 'needs-review']);
    assert.equal(ctrl.getState().detail, '25 songs');
    assert.equal((await a.list('')).length, 0);
    assert.equal(calls.reports.length, 0);
});

test('nothing changed: no report is announced (so no quiet line)', async () => {
    const a = await mk(), c = await mk();
    const { d, calls } = deps({ treeSync: async () => runTreeSync({ local: a, remote: c, baseline: emptyBaseline(), auto: true }) });
    await createAutoSyncController(d).run();
    assert.equal(calls.reports.length, 0); assert.equal(calls.pulled, 0);
});

test('call sites: syncUi runs the tree sync and offers the review; the default auto controller returns null where no library is kept', () => {
    const ui = src('syncUi.js');
    assert.ok(ui.includes('startTree('));
    assert.ok(ui.includes("button('apply', 'Sync now', { primary: true })"));
    const auto = src('autoSync.js');
    assert.match(auto, /if \(!lib\?\.enabled\) return null;/);
    assert.ok(auto.includes('history: null'));
});

test('the review of more than 20 songs offers Cancel and Sync now and says what is removed; no new destructive action is added', () => {
    const ui = src('syncUi.js');
    const block = ui.slice(ui.indexOf('function showTreeReview'), ui.indexOf('function applyTree'));
    assert.ok(block.includes("button('close', 'Cancel')"));
    assert.ok(block.includes('treeReviewText'));
    assert.ok(!block.includes('danger: true'));
});
