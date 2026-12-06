import test from 'node:test';
import assert from 'node:assert/strict';

import { syncView } from '../src/librarySyncStatus.js';

test('at rest and just done: no word on the button, Sync now in the panel', () => {
    const rest = syncView({ status: 'idle' }, { syncedText: 'Synced 3 min ago' });
    assert.deepEqual([rest.mode, rest.word, rest.title, rest.action, rest.act], ['rest', '', 'Synced 3 min ago', 'Sync now', 'now']);
    assert.equal(syncView({ status: 'idle' }, { justDone: true }).icon, 'bi-check-lg');
    assert.equal(syncView({ status: 'idle' }).title, 'Not synced yet');
});

test('syncing shows the count and offers no second start', () => {
    const v = syncView({ status: 'syncing', progress: { current: 12, total: 40 } });
    assert.deepEqual([v.mode, v.word, v.title, v.act], ['syncing', '12 of 40', 'Syncing 12 of 40', null]);
});

test('what needs the person has a word on the button', () => {
    const word = (reason) => syncView({ status: 'paused', reason }).word;
    assert.deepEqual(['needs-auth', 'needs-permission', 'needs-review', 'needs-upgrade', 'needs-s3'].map(word), ['Sign in', 'Allow', 'Review', 'Upgrade', 'Fix']);
    assert.equal(syncView({ status: 'paused', reason: 'store-too-new' }).action, null);
    const failed = syncView({ status: 'error', detail: 'No route' });
    assert.deepEqual([failed.word, failed.detail, failed.act], ['Retry', 'No route', 'now']);
});

test('offline is quiet: a crossed cloud, and nothing to press while there is no network', () => {
    const v = syncView({ status: 'idle' }, { online: false });
    assert.deepEqual([v.mode, v.icon, v.word, v.act], ['offline', 'bi-cloud-slash', '', null]);
});
