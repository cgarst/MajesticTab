import test from 'node:test';
import assert from 'node:assert/strict';

import { createAutoSyncController } from '../src/autoSync.js';

const done = (over = {}) => ({ status: 'done', plan: { items: [] }, report: { entries: [] }, ...over });

function makeDeps(overrides = {}) {
    const calls = { sync: 0, remembered: [], pulled: [], states: [] };
    const store = { location: 'bucket/lib' };
    const deps = {
        isEnabled: () => true,
        getTarget: () => 's3',
        openStore: async () => ({ status: 'ready', store }),
        treeSync: async () => { calls.sync++; return done(); },
        onRememberLocation: (loc) => calls.remembered.push(loc),
        onPulledChanges: (res) => calls.pulled.push(res),
        onStateChange: (s) => calls.states.push({ ...s }),
        isOnline: () => true,
        isBusy: () => false,
        now: () => 100000,
        ...overrides,
    };
    return { deps, calls, store };
}

test('skips when auto-sync is disabled', async () => {
    const { deps, calls } = makeDeps({ isEnabled: () => false });
    const ctrl = createAutoSyncController(deps);
    const res = await ctrl.run();
    assert.equal(res.status, 'skipped');
    assert.equal(res.reason, 'disabled');
    assert.equal(calls.sync, 0);
});

test('pauses with needs-setup when no target is configured', async () => {
    const { deps } = makeDeps({ getTarget: () => null });
    const ctrl = createAutoSyncController(deps);
    const res = await ctrl.run();
    assert.equal(res.status, 'paused');
    assert.equal(res.reason, 'needs-setup');
    assert.equal(ctrl.getState().status, 'paused');
});

test('pauses with offline when navigator is offline', async () => {
    const { deps, calls } = makeDeps({ isOnline: () => false });
    const ctrl = createAutoSyncController(deps);
    const res = await ctrl.run();
    assert.equal(res.status, 'paused');
    assert.equal(res.reason, 'offline');
    assert.equal(calls.sync, 0);
});

test('pauses without prompting when backend needs auth or permission', async () => {
    const { deps, calls } = makeDeps({
        openStore: async () => ({ status: 'needs-auth' }),
    });
    const ctrl = createAutoSyncController(deps);
    const res = await ctrl.run();
    assert.equal(res.status, 'paused');
    assert.equal(res.reason, 'needs-auth');
    assert.equal(calls.sync, 0);
});

test('a sync that stopped at the gate pauses with needs-review and says how much would change', async () => {
    const { deps, calls } = makeDeps({ treeSync: async () => ({ status: 'paused', gate: { songs: 25 } }) });
    const ctrl = createAutoSyncController(deps);
    const res = await ctrl.run();
    assert.deepEqual([res.status, res.reason], ['paused', 'needs-review']);
    assert.deepEqual(calls.remembered, []);
});

test('a finished run remembers the location, hands its report on and announces what arrived here', async () => {
    const reports = [];
    const report = { entries: [{ path: 'a' }] };
    const { deps, calls } = makeDeps({
        treeSync: async () => done({ report, plan: { items: [{ action: 'download', direction: 'toDevice', ok: true }] } }),
        onReport: (r) => reports.push(r),
    });
    const ctrl = createAutoSyncController(deps);
    const res = await ctrl.run();
    assert.equal(res.status, 'ok');
    assert.deepEqual(calls.remembered, ['s3|bucket/lib']);
    assert.equal(calls.pulled.length, 1);
    assert.deepEqual(reports, [report]);
    assert.equal(ctrl.getState().status, 'idle');
});

test('a failed run says why; no library means nothing is synced', async () => {
    const bad = createAutoSyncController(makeDeps({ treeSync: async () => { throw new Error('No route'); } }).deps);
    assert.equal((await bad.run()).status, 'error');
    assert.equal(bad.getState().detail, 'No route');
    const none = createAutoSyncController(makeDeps({ treeSync: async () => null }).deps);
    assert.deepEqual(await none.run(), { status: 'skipped', reason: 'no-library' });
});

test('defers when busy and respects visibility cooldown', async () => {
    let clock = 100000;
    let busy = true;
    const { deps, calls } = makeDeps({
        isBusy: () => busy,
        now: () => clock,
        visibilityCooldownMs: 60000,
    });
    const ctrl = createAutoSyncController(deps);
    const deferred = await ctrl.run({ reason: 'auto' });
    assert.equal(deferred.status, 'deferred');
    assert.equal(calls.sync, 0);

    busy = false;
    const first = await ctrl.run({ reason: 'visibility' });
    assert.equal(first.status, 'ok');
    assert.equal(calls.sync, 1);

    clock += 10000;
    const cooled = await ctrl.run({ reason: 'visibility' });
    assert.equal(cooled.status, 'skipped');
    assert.equal(cooled.reason, 'cooldown');
    assert.equal(calls.sync, 1);
});

test('markDirty debounces multiple edits into one sync', async () => {
    let scheduledFn = null;
    let cleared = 0;
    let nextId = 1;
    const { deps, calls } = makeDeps({
        setTimeoutFn: (fn) => { scheduledFn = fn; return nextId++; },
        clearTimeoutFn: () => { cleared++; },
    });
    const ctrl = createAutoSyncController(deps);
    ctrl.markDirty();
    ctrl.markDirty();
    ctrl.markDirty();
    assert.equal(cleared, 2);
    assert.equal(calls.sync, 0);
    await scheduledFn();
    assert.equal(calls.sync, 1);
});

test('hold keeps every run out, forced ones included, then reschedules one sync', async () => {
    const { deps, calls } = makeDeps({ dirtyDebounceMs: 5 });
    const ctrl = createAutoSyncController(deps);
    let release;
    const gate = new Promise((r) => { release = r; });
    const held = ctrl.hold(() => gate);
    const a = await ctrl.run({ reason: 'periodic' });
    const b = await ctrl.run({ force: true, reason: 'online' });
    assert.equal(a.reason, 'held');
    assert.equal(b.reason, 'held');
    assert.equal(calls.sync, 0);
    release();
    await held;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.sync, 1);
});

test('hold waits for a sync already in flight and nested holds release together', async () => {
    const { deps, calls } = makeDeps();
    const ctrl = createAutoSyncController(deps);
    const syncing = ctrl.run({ reason: 'startup' });
    let sawRuns = -1;
    await ctrl.hold(async () => {
        await ctrl.hold(async () => {});
        sawRuns = calls.sync;
        assert.equal((await ctrl.run({})).reason, 'held');
    });
    await syncing;
    assert.equal(sawRuns, 1);
});

test('the folder library is compared against the location the opened store names', async () => {
    const seen = [];
    const store = { location: 'bucket/lib' };
    const { deps, calls } = makeDeps({
        getTarget: () => true,
        openStore: async () => ({ status: 'ready', store, location: 's3|bucket/lib' }),
        treeSync: async ({ location }) => { seen.push(location); return { status: 'done', plan: { items: [] }, report: { entries: [] } }; },
    });
    await createAutoSyncController(deps).run({ force: true });
    assert.deepEqual(seen, ['s3|bucket/lib']);
    assert.deepEqual(calls.remembered, ['s3|bucket/lib']);
});

test('"Sync now" runs with auto-sync off, and its report is a manual one', async () => {
    const reports = [];
    const { deps } = makeDeps({
        isEnabled: () => false,
        treeSync: async () => done({ report: { entries: [{ path: 'a' }] } }),
        onReport: (result, info) => reports.push(info),
    });
    const res = await createAutoSyncController(deps).run({ force: true, reason: 'manual' });
    assert.equal(res.status, 'ok');
    assert.deepEqual(reports, [{ manual: true }]);
});
