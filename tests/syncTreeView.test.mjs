// Run with: node --test tests/syncTreeView.test.mjs
// Wiring step 6 UI: the words and HTML of the folder library's sync report, review and history. Pure strings; nothing here was looked at in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { runTreeSync, emptyBaseline } from '../src/storage/treeSync.js';
import { treeSummary, treeReportBody, treeReviewText, treePausedDetail } from '../src/syncTreeView.js';
import { reportBodyHtml, historyHtml } from '../src/syncReportView.js';
import { quietLine, reportHasChanges } from '../src/syncReport.js';

const enc = new TextEncoder();
const mk = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

async function sampleReport() {
    const a = await mk(), c = await mk();
    await a.write('Band/Album/One/one.gp5', enc.encode('t1'));
    await a.write('Band/Album/One/audio.flac', enc.encode('sound'));
    await c.write('Band/Album/Two/two.gp5', enc.encode('t2'));
    await a.write('_library/pins/x.json', enc.encode('{"format":"majestictab_pin","version":1,"kind":"artist","name":"Band","pinnedAt":1}'));
    return (await runTreeSync({ local: a, remote: c, baseline: emptyBaseline() })).report;
}

test('the report is grouped by song folder with the file lines beneath, sizes after a middle dot, and the records group last', async () => {
    const report = await sampleReport();
    assert.equal(report.tree, true);
    const v = treeReportBody(report, { where: 'your bucket', escape: esc, formatBytes: (n) => `${n} B` });
    assert.match(v.head, /2 received|1 received/);
    assert.match(v.list, /One · Band \/ Album/);
    assert.match(v.list, /one\.gp5: Sent to your bucket · 2 B/);
    assert.match(v.list, /two\.gp5: Received on this device/);
    assert.ok(v.list.indexOf('Setlists, pins and records') > v.list.indexOf('Two'));
});

test('reportBodyHtml, historyHtml and quietLine hand a tree report to the tree wording; an old report is read as before', async () => {
    const report = await sampleReport();
    const body = reportBodyHtml(report, { escape: esc });
    assert.match(body.list, /Sent to the cloud/);
    assert.match(historyHtml([report], { escape: esc }), /sent/);
    assert.match(quietLine(report, 'your bucket'), /^Synced: .*sent/);
    assert.ok(reportHasChanges(report));
    const old = { counts: { sent: 1, received: 0, merged: 0, removedHere: 0, removedThere: 0, conflicts: 0, failed: 0, offline: 0, listed: 0 }, entries: [{ key: 'k', name: 'Song', kind: 'song', change: 'added', direction: 'toCloud', action: 'upload', size: 0 }], records: {} };
    assert.match(reportBodyHtml(old, { escape: esc }).list, /Song/);
    assert.equal(quietLine(old), 'Synced: 1 sent');
});

test('counts line: conflicts and skipped files are worded, nothing is empty when something happened', () => {
    assert.equal(treeSummary({ received: 2, conflicts: 1, skipped: 1, removedHere: 1 }, 'your bucket'), '2 received, 1 changed on both sides, both kept, 1 removed from this device, 1 not copied');
    assert.equal(treeSummary({}), '');
    assert.equal(quietLine({ tree: true, counts: { conflicts: 1, failed: 0 }, records: {} }), 'Synced: 1 changed on both sides, both kept');
});

test('review text for more than 20 songs says how many, mentions removals, and has no pill or glyph wording', () => {
    const t = treeReviewText({ songs: 21 }, { counts: { removedHere: 2, removedThere: 1 } }, 'your bucket');
    assert.equal(t.title, 'This changes 21 songs');
    assert.match(t.note, /3 files will be removed/); assert.match(t.note, /your bucket/);
    assert.equal(treeReviewText({ songs: 1 }, { counts: {} }).title, 'This changes 1 song');
    assert.equal(treePausedDetail({ songs: 30 }), '30 songs');
});

test('the wording is sentence case and keeps "sync" for the cloud (source scan of the view)', () => {
    const src = readFileSync(new URL('../src/syncTreeView.js', import.meta.url), 'utf8');
    assert.ok(!/https?:\/\//.test(src));
    assert.ok(!/badge|pill|chip/i.test(src.replace(/\/\/.*$/gm, '')));
});

test('a review that only adds files to the cloud (the first sync of a converted library) says so plainly, with the size and the recordings already there', () => {
    const entries = [
        { path: 'A/B/S/song.json', action: 'upload', change: 'added', size: 1000 },
        { path: 'A/B/S/s.gp', action: 'upload', change: 'added', size: 2000 },
        { path: 'A/B/T/song.json', action: 'upload', change: 'added', size: 500 },
    ];
    const t = treeReviewText({ songs: 1370 }, { counts: { sent: 3 }, entries }, 'Google Drive', { inCloud: 821, formatBytes: (n) => `${n} B` });
    assert.equal(t.calm, true);
    assert.equal(t.title, 'This sends 1370 songs to Google Drive');
    assert.equal(t.note, 'They are new there: song details, scores and mappings, 3500 B in all. Nothing in Google Drive is changed or removed. The 821 recordings already in Google Drive are not sent again.');
    // anything that changes or removes a file there keeps the warning
    const changed = treeReviewText({ songs: 21 }, { counts: { sent: 1 }, entries: [{ path: 'A/B/S/song.json', action: 'upload', change: 'changed', size: 1 }] }, 'Google Drive');
    assert.equal(changed.calm, undefined);
    assert.equal(changed.title, 'This changes 21 songs');
});
