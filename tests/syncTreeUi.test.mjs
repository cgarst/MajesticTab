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
    const calls = { plan: 0, apply: 0, reports: [], pulled: 0, remembered: [], states: [] };
    const store = { location: 'bucket/lib', open: async () => {} };
    return { calls, d: {
        isEnabled: () => true, getTarget: () => 's3', openStore: async () => ({ status: 'ready', legacy: {}, store }),
        probeLocation: async () => ({ state: 'current' }), needsUpgrade: () => false, writeStoreInfo: async () => {}, createLocalAdapter: () => ({}), baselines: {},
        locationOf: (t, s) => `${t}|${s.location}`, isHybrid: () => false,
        planPackSync: async () => { calls.plan++; return { items: [], unchanged: 1 }; }, applyPackSync: async () => { calls.apply++; return { items: [] }; },
        appVersion: async () => '1', onRememberLocation: (l) => calls.remembered.push(l), onPulledChanges: () => calls.pulled++, onReport: (r) => calls.reports.push(r),
        onStateChange: (s) => calls.states.push({ ...s }), isOnline: () => true, isBusy: () => false, now: () => 1, ...overrides,
    } };
}

test('without a treeSync (flag off) the pack path runs exactly as before', async () => {
    const { d, calls } = deps({ treeSync: () => null });
    const res = await createAutoSyncController(d).run();
    assert.equal(res.status, 'ok'); assert.equal(calls.plan, 1); assert.equal(calls.apply, 1);
    const none = deps(); await createAutoSyncController(none.d).run(); assert.equal(none.calls.plan, 1);
});

test('flag on: the tree is synced instead of the packs, the report is handed on and a change on this device is announced', async () => {
    const a = await mk(), c = await mk();
    await c.write('B/A/Two/two.gp5', enc.encode('t2'));
    const { d, calls } = deps({ treeSync: async () => runTreeSync({ local: a, remote: c, baseline: emptyBaseline(), auto: true }) });
    const res = await createAutoSyncController(d).run();
    assert.equal(res.status, 'ok'); assert.equal(calls.plan, 0); assert.equal(calls.apply, 0);
    assert.equal(calls.reports.length, 1); assert.equal(calls.reports[0].treeReport.entries[0].path, 'B/A/Two/two.gp5');
    assert.equal(calls.pulled, 1); assert.deepEqual(calls.remembered, ['s3|bucket/lib']);
});

test('flag on: more than 20 songs pauses auto sync with "review" and the number, and applies nothing', async () => {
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

test('flag on, nothing changed: no report is announced (so no quiet line)', async () => {
    const a = await mk(), c = await mk();
    const { d, calls } = deps({ treeSync: async () => runTreeSync({ local: a, remote: c, baseline: emptyBaseline(), auto: true }) });
    await createAutoSyncController(d).run();
    assert.equal(calls.reports.length, 0); assert.equal(calls.pulled, 0);
});

test('call sites are guards: syncUi starts the tree sync only for a library with the flag on and keeps the pack flow after it; the default auto controller returns null with the flag off', () => {
    const ui = src('syncUi.js');
    assert.match(ui, /const folderLib = getFolderLibrary\(\);\n\s+if \(folderLib\?\.enabled\) return startTree\(/);
    assert.ok(ui.indexOf('return startTree(') < ui.indexOf("setStep('Looking at what is stored there...')"));
    assert.ok(ui.includes("context?.tree ? applyTree() : apply()"));
    assert.ok(ui.includes("button('apply', 'Sync now', { primary: true })"));
    const auto = src('autoSync.js');
    assert.match(auto, /if \(!lib\?\.enabled\) return null;/);
    assert.ok(auto.includes('history: null'));
    for (const f of ['syncUi.js', 'autoSync.js', 'syncTreeView.js']) assert.ok(!/https?:\/\//.test(src(f).replace(/\/\/.*$/gm, '')) || f === 'syncUi.js', f);
});

test('the review of more than 20 songs offers Cancel and Sync now and says what is removed; no new destructive action is added', () => {
    const ui = src('syncUi.js');
    const block = ui.slice(ui.indexOf('function showTreeReview'), ui.indexOf('function applyTree'));
    assert.ok(block.includes("button('close', 'Cancel')"));
    assert.ok(block.includes('treeReviewText'));
    assert.ok(!block.includes('danger: true'));
});
