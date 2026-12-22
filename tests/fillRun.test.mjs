// Run with: node --test tests/fillRun.test.mjs
// The automated lane of Bulk tab search: the run over the songs, and the per-song fetch.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.requestAnimationFrame ??= () => 0;
globalThis.MutationObserver ??= class { observe() {} disconnect() {} };
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
globalThis.window ??= { addEventListener: () => {}, removeEventListener: () => {}, location: { search: '', hash: '' } };
globalThis.location ??= globalThis.window.location;
globalThis.document ??= { readyState: 'loading', addEventListener: () => {}, removeEventListener: () => {}, getElementById: () => null, querySelector: () => null, createElement: () => ({}), body: { appendChild: () => {} }, documentElement: { addEventListener: () => {}, classList: { contains: () => false, add: () => {}, remove: () => {} } } };

const { createFillRun } = await import('../src/bulkFill/fillRun.js');
const { fetchTabForSong, fetchAudioForSong, confidentChoice, lengthChoice } = await import('../src/bulkFill/fetchForSong.js');
const { listMissingTabSongs, listMissingAudioSongs } = await import('../src/bulkFill/missingTabsTool.js');
const { linkedVideoId, watchAddress, copyLinkedVideoMap } = await import('../src/bulkFill/linkedVideo.js');

const song = (id, title, artist = 'Band') => ({ id, title, artist });
const file = (name) => ({ name });
const SRC = (id) => ({ id, name: id, urlTemplate: `https://${id}.test/api/v1/search?q=%s` });

test('each song is fetched and added, one at a time', async () => {
    const order = [];
    let busy = false;
    const run = createFillRun({
        songs: [song('a', 'One'), song('b', 'Two')],
        sources: [SRC('s1')],
        fetchOne: async (s) => { assert.equal(busy, false); busy = true; order.push(s.id); await 0; busy = false; return { kind: 'file', file: file(`${s.title}.gp5`) }; },
        attach: async () => true
    });
    await run.start();
    assert.deepEqual(order, ['a', 'b']);
    assert.deepEqual(run.counts(), { queued: 0, searching: 0, added: 2, pick: 0, missing: 0, failed: 0 });
});

test('a source with nothing hands the song to the next one; none left is missing', async () => {
    const asked = [];
    const run = createFillRun({
        songs: [song('a', 'One'), song('b', 'Two')],
        sources: [SRC('s1'), SRC('s2')],
        fetchOne: async (s, source) => { asked.push(`${s.id}:${source.id}`); return source.id === 's2' && s.id === 'a' ? { kind: 'file', file: file('x.gp5') } : { kind: 'missing' }; },
        attach: async () => true
    });
    await run.start();
    assert.deepEqual(asked, ['a:s1', 'a:s2', 'b:s1', 'b:s2']);
    assert.equal(run.items.get('a').state, 'added');
    assert.equal(run.items.get('b').state, 'missing');
});

test('several matches park the song and the run goes on', async () => {
    const choose = { options: [{ label: 'Two', detail: 'Other', value: '1' }], addressFor: (v) => `addr:${v}` };
    const run = createFillRun({
        songs: [song('a', 'One'), song('b', 'Two')],
        sources: [SRC('s1')],
        fetchOne: async (s, source, o) => (s.id === 'a' && !o.address ? { kind: 'choose', choose } : { kind: 'file', file: file('x.gp5') }),
        attach: async () => true
    });
    await run.start();
    assert.equal(run.items.get('a').state, 'pick');
    assert.equal(run.items.get('b').state, 'added');
    await run.resolvePick('a', '1');
    assert.equal(run.items.get('a').state, 'added');
});

test('an error that ends the run stops it; an ordinary error fails only that song', async () => {
    const fatal = createFillRun({
        songs: [song('a', 'One'), song('b', 'Two')],
        sources: [SRC('s1')],
        fetchOne: async () => { throw Object.assign(new Error('Lost contact with the service.'), { fatal: true }); },
        attach: async () => true
    });
    await fatal.start();
    assert.equal(fatal.run.error, 'Lost contact with the service.');
    assert.deepEqual(['a', 'b'].map((id) => fatal.items.get(id).state), ['queued', 'queued']);

    const ordinary = createFillRun({
        songs: [song('a', 'One'), song('b', 'Two')],
        sources: [SRC('s1')],
        fetchOne: async (s) => { if (s.id === 'a') throw new Error('The service answered 500.'); return { kind: 'file', file: file('x.gp5') }; },
        attach: async () => true
    });
    await ordinary.start();
    assert.equal(ordinary.items.get('a').state, 'failed');
    assert.equal(ordinary.items.get('a').message, 'The service answered 500.');
    assert.equal(ordinary.items.get('b').state, 'added');
});

test('stopping leaves the rest queued, and a new start continues with them', async () => {
    let run;
    run = createFillRun({
        songs: [song('a', 'One'), song('b', 'Two'), song('c', 'Three')],
        sources: [SRC('s1')],
        fetchOne: async (s) => { if (s.id === 'a') run.stop(); return { kind: 'file', file: file('x.gp5') }; },
        attach: async () => true
    });
    await run.start();
    assert.equal(run.run.stopped, true);
    assert.equal(run.items.get('b').state, 'queued');
    run.items.get('a').state = 'added';
    await run.start();
    assert.deepEqual(['b', 'c'].map((id) => run.items.get(id).state), ['added', 'added']);
});

test('a song an earlier run found nothing for is skipped until requeued', async () => {
    const asked = [];
    const run = createFillRun({
        songs: [song('a', 'One'), song('b', 'Two')],
        sources: [SRC('s1')],
        remembered: new Set(['a']),
        fetchOne: async (s) => { asked.push(s.id); return { kind: 'file', file: file('x.gp5') }; },
        attach: async () => true
    });
    await run.start();
    assert.deepEqual(asked, ['b']);
    run.requeue('a');
    await run.start();
    assert.deepEqual(asked, ['b', 'a']);
});

test('a file the library refuses fails the song instead of counting it added', async () => {
    const run = createFillRun({ songs: [song('a', 'One')], sources: [SRC('s1')], fetchOne: async () => ({ kind: 'file', file: file('x.gp5') }), attach: async () => false });
    await run.start();
    assert.equal(run.items.get('a').state, 'failed');
});

test('only the one option that is plainly the song is chosen without asking', () => {
    const options = [{ label: 'Pull Me Under', detail: 'Dream Theater', value: '1' }, { label: 'Pull Me Under (live)', detail: 'Dream Theater', value: '2' }];
    assert.equal(confidentChoice(options, song('a', 'Pull Me Under', 'Dream Theater'))?.value, '1');
    assert.equal(confidentChoice(options, song('a', 'Pull Me Under', 'Other Band')), null);
    assert.equal(confidentChoice([options[0], { ...options[0], value: '3' }], song('a', 'Pull Me Under', 'Dream Theater')), null);
});

test('of several matches with the same name, the one as long as the tab is chosen', async () => {
    const s = song('a', 'Porcelain Heart', 'Opeth');
    const options = [{ label: 'Porcelain Heart', detail: 'Opeth', value: 'full', seconds: 481 }, { label: 'Porcelain Heart', detail: 'Opeth', value: 'edit', seconds: 301 }];
    assert.equal(lengthChoice(options, s, [474])?.value, 'full');
    assert.equal(lengthChoice(options, s, [200]), null);
    assert.equal(lengthChoice(options, s, []), null);
    assert.equal(lengthChoice(options, s, [474, 300]), null);
    const twins = [{ ...options[0], value: 'a', views: 10 }, { ...options[0], value: 'b', seconds: 480, views: 900 }];
    assert.equal(lengthChoice(twins, s, [474])?.value, 'b');
    const asked = [];
    const ask = async (_, input) => { asked.push(input); return asked.length === 1 ? { choose: { options, addressFor: (v) => `https://s1.test/${v}` } } : { file: new File(['a'], 'a.m4a'), sourceUrl: input }; };
    assert.equal((await fetchAudioForSong(s, SRC('s1'), { ask, lengths: async () => [474] })).sourceUrl, 'https://s1.test/full');
});

test('fetchTabForSong: file, choice, missing and a failure that ends the run', async () => {
    const s = song('a', 'Pull Me Under', 'Dream Theater');
    const src = SRC('s1');
    const answer = (found) => fetchTabForSong(s, src, { ask: async () => found });
    assert.equal((await answer({ file: file('f.gp5'), sourceUrl: 'https://s1.test/api/v1/tabs/1' })).kind, 'file');
    assert.equal((await answer(null)).kind, 'missing');
    const lone = { choose: { options: [{ label: 'Pull Me Under', detail: 'Dream Theater', value: 'x' }], addressFor: () => 'https://s1.test/api/v1/tabs/x' } };
    const asked = [];
    const picked = await fetchTabForSong(s, src, { ask: async (_, input) => { asked.push(input); return asked.length === 1 ? lone : { file: file('p.gp5'), sourceUrl: input }; } });
    assert.deepEqual([picked.kind, picked.sourceUrl, asked], ['file', 'https://s1.test/api/v1/tabs/x', ['Dream Theater Pull Me Under', 'https://s1.test/api/v1/tabs/x']]);
    const unsure = { choose: { options: [{ label: 'Other', detail: 'Dream Theater', value: 'y' }], addressFor: () => 'x' } };
    assert.equal((await answer(unsure)).kind, 'choose');
    await assert.rejects(fetchTabForSong(s, src, { ask: async () => { throw Object.assign(new Error('login'), { fatal: true }); } }), { fatal: true });
});

test('the run shows as running, in one change, before it waits on anything', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    let changes = 0;
    const songs = Array.from({ length: 500 }, (_, i) => song(`s${i}`, `Song ${i}`));
    const run = createFillRun({
        songs, sources: [SRC('s1')],
        around: async (work) => { await gate; await work(); },
        fetchOne: async () => ({ kind: 'missing' }), attach: async () => true,
        onChange: () => { changes++; }
    });
    const done = run.start();
    assert.equal(run.run.running, true);
    assert.equal(changes, 1, 'one announcement for the whole list, not one per song');
    run.stop();
    assert.equal(run.run.stopping, true);
    release();
    await done;
    assert.equal(run.run.running, false);
    assert.equal(run.run.stopping, false);
});

test('a link the walkthrough is waiting for is taken, and nothing is claimed when it is not waiting', async () => {
    const { setGuideTarget, claimUrlForGuide, claimForGuide } = await import('../src/bulkFill/guideTarget.js');
    assert.equal(await claimUrlForGuide('https://svc.test/tab.gp5'), false);
    const got = [];
    setGuideTarget({ accept: async () => true, acceptUrl: async (a) => { got.push(a); } });
    assert.equal(await claimUrlForGuide('https://svc.test/tab.gp5'), true);
    assert.deepEqual(got, ['https://svc.test/tab.gp5']);
    assert.equal(await claimForGuide({ name: 'x.gp5' }), true);
    setGuideTarget(null);
    assert.equal(await claimUrlForGuide('https://svc.test/tab.gp5'), false);
});

test('a song joins the queue while a run goes, and `concurrency` many are asked for at once', async () => {
    let live = 0; let peak = 0;
    const gates = [];
    const run = createFillRun({
        songs: [song('a', 'One'), song('b', 'Two'), song('c', 'Three')],
        sources: [SRC('s1')],
        concurrency: 2,
        fetchOne: async (s) => { live++; peak = Math.max(peak, live); await new Promise((r) => gates.push(r)); live--; return { kind: 'file', file: file(`${s.title}.gp5`) }; },
        attach: async () => true
    });
    const done = run.start();
    await 0; await 0;
    assert.equal(live, 2);
    run.enqueue(song('d', 'Four'));
    assert.equal(run.items.get('d').state, 'queued');
    while (run.run.running) { gates.splice(0).forEach((r) => r()); await new Promise((r) => setTimeout(r, 0)); }
    await done;
    assert.equal(peak, 2);
    assert.equal(run.counts().added, 4);
});

test('enqueue with no run going runs just that song, with its own providers', async () => {
    const asked = [];
    const run = createFillRun({
        songs: [song('a', 'One'), song('b', 'Two')],
        sources: [SRC('s1')],
        fetchOne: async (s, source) => { asked.push(`${s.id}:${source.id}`); return { kind: 'file', file: file('x.gp5') }; },
        attach: async () => true
    });
    await run.enqueue(song('b', 'Two'), [SRC('s2')]);
    assert.deepEqual(asked, ['b:s2']);
    assert.equal(run.items.get('a').state, 'queued');
    assert.equal(run.items.get('b').state, 'added');
});

test('fetchAudioForSong: uses audio addressFor with first=true, sets audio MIME type, and handles choices and missing', async () => {
    const audioSource = { id: 'svc', name: 'Svc' };
    const asked = [];
    const rawFile = new File(['abc'], 'track.mp3', { type: 'application/octet-stream' });
    const res1 = await fetchAudioForSong(song('a', 'One'), audioSource, {
        ask: async (_, input, { audio }) => { asked.push([input, audio]); return { file: rawFile, sourceUrl: 'https://svc.test/api/v1/videos/1' }; }
    });
    assert.equal(res1.kind, 'file');
    assert.equal(res1.file.type, 'audio/mpeg');
    assert.deepEqual(asked, [['Band One', true]]);

    assert.deepEqual(await fetchAudioForSong(song('b', 'Two'), audioSource, { ask: async () => null }), { kind: 'missing' });

    const choose = { title: 'Svc', query: 'Band Two', options: [{ label: 'Two', detail: 'Band', value: '1' }], addressFor: (v) => `https://svc.test/api/v1/videos/${v}` };
    const res3 = await fetchAudioForSong(song('b', 'Two'), audioSource, {
        ask: async (_, input) => (input.endsWith('/1') ? { file: new File(['xyz'], 'two.m4a', { type: '' }), sourceUrl: input } : { choose })
    });
    assert.equal(res3.kind, 'file');
    assert.equal(res3.file.type, 'audio/mp4');
});

test('listMissingAudioSongs: only includes songs that have tabs and lack local audio', async () => {
    const songs = [
        { id: 'no-tab', title: 'No Tab', artist: 'Band', tabOptions: [] },
        { id: 'tab-no-audio', title: 'Needs Audio', artist: 'Band', tabOptions: [{ id: 't1' }] },
        { id: 'tab-yt-only', title: 'YouTube Only', artist: 'Band', tabOptions: [{ id: 't2' }] },
        { id: 'tab-has-file', title: 'Has File', artist: 'Band', tabOptions: [{ id: 't3' }] },
        { id: 'tab-has-stems', title: 'Has Stems', artist: 'Band', tabOptions: [{ id: 't4' }] },
        { id: 'tab-has-embedded-rec', title: 'Has Embedded Rec', artist: 'Band', tabOptions: [{ id: 't5' }] },
        { id: 'tab-has-embedded-score', title: 'Has Embedded Score', artist: 'Band', tabOptions: [{ id: 't6' }] },
        { id: 'tab-has-cached-embedded', title: 'Has Cached Embedded', artist: 'Band', tabOptions: [{ id: 't7' }] },
        { id: 'tab-cached-no-embedded', title: 'Cached No Embedded', artist: 'Band', tabOptions: [{ id: 't8' }] },
        { id: 'tab-no-artist', title: 'No Artist', artist: '', tabOptions: [{ id: 't9' }] }
    ];
    const records = {
        'tab-yt-only': { recordings: [{ sources: [{ type: 'youtube', id: 'abc' }] }] },
        'tab-has-file': { recordings: [{ sources: [{ type: 'file', path: 'a.mp3' }] }] },
        'tab-has-stems': { recordings: [{ stems: { vocals: 'v.mp3' } }] },
        'tab-has-embedded-rec': { recordings: [{ sources: [{ type: 'embedded' }] }] },
        'tab-has-embedded-score': { scores: [{ meta: { hasEmbeddedAudio: true } }] },
        'tab-has-cached-embedded': { scores: [{ format: 'gp', sha256: 'hash-with-audio' }] },
        'tab-cached-no-embedded': { scores: [{ format: 'gp', sha256: 'hash-without-audio' }] }
    };
    const lib = { getSong: (id) => records[id] || null };
    const checked = { 'hash-with-audio': 1, 'hash-without-audio': 0 };
    const missing = await listMissingAudioSongs({ songs, lib, checked });
    assert.deepEqual(missing.map((s) => s.id), ['tab-cached-no-embedded', 'tab-no-audio', 'tab-yt-only']);
});

test('listMissingTabSongs and listMissingAudioSongs filter custom music when includeCustom is false', async () => {
    const songs = [
        { id: 'reg-no-tab', title: 'Regular', artist: 'Band', tabOptions: [], isCustom: false },
        { id: 'cus-no-tab', title: 'Custom', artist: 'Custom Music', tabOptions: [], isCustom: true },
        { id: 'reg-tab', title: 'Regular Tab', artist: 'Band', tabOptions: [{ id: 't1' }], isCustom: false },
        { id: 'cus-tab', title: 'Custom Tab', artist: 'Custom Music', tabOptions: [{ id: 't2' }], isCustom: true }
    ];
    const lib = { getSong: () => null };
    assert.deepEqual((await listMissingTabSongs({ songs, includeCustom: false })).map((s) => s.id), ['reg-no-tab']);
    assert.deepEqual((await listMissingTabSongs({ songs, includeCustom: true })).map((s) => s.id), ['reg-no-tab', 'cus-no-tab']);
    assert.deepEqual((await listMissingAudioSongs({ songs, lib, checked: {}, includeCustom: false })).map((s) => s.id), ['reg-tab']);
    assert.deepEqual((await listMissingAudioSongs({ songs, lib, checked: {}, includeCustom: true })).map((s) => s.id), ['reg-tab', 'cus-tab']);
});

test('fetchAudioForSong asks for the song’s own video first, and searches when that fails', async () => {
    const source = { id: 's1' };
    const run = async (videoAnswer) => {
        const asked = [];
        const found = await fetchAudioForSong(song('a', 'One'), source, {
            videoId: 'dQw4w9WgXcQ',
            ask: async (_, input) => {
                asked.push(input);
                if (input.includes('dQw4w9WgXcQ')) return videoAnswer();
                return { file: new File(['x'], 'search.m4a') };
            }
        });
        return { asked: asked.length, name: found.file.name };
    };
    assert.deepEqual(await run(() => ({ file: new File(['x'], 'video.m4a') })), { asked: 1, name: 'video.m4a' });
    assert.deepEqual(await run(() => null), { asked: 2, name: 'search.m4a' });
    assert.deepEqual(await run(() => { throw new Error('Video unavailable'); }), { asked: 2, name: 'search.m4a' });
    await assert.rejects(run(() => { throw Object.assign(new Error('Token refused'), { fatal: true }); }), /Token refused/);
});

test('linkedVideoId: the chosen full band video, never a backing one', () => {
    const rec = (id, role, videoId) => ({ id, role, sources: [{ type: 'youtube', videoId }] });
    const recordings = [rec('b', 'backing', 'back'), rec('o1', 'original', 'first'), rec('o2', 'original', 'second')];
    assert.equal(linkedVideoId({ recordings }), 'first');
    assert.equal(linkedVideoId({ recordings, selected: { original: 'o2' } }), 'second');
    assert.equal(linkedVideoId({ recordings: [recordings[0]] }), null);
    assert.equal(linkedVideoId(null), null);
});

test('copyLinkedVideoMap: only audio from the song’s video takes its sync points', async () => {
    const view = {
        selected: { original: 'a-1' },
        recordings: [
            { id: 'yt-vid', sources: [{ type: 'youtube', videoId: 'vid123' }], syncs: [{ score: 'sha', anchorType: 'bar', data: { points: [1] } }, { score: 'old', stale: true, data: { points: [2] } }] },
            { id: 'a-1', sources: [{ type: 'file', path: 'a.m4a' }], syncs: [] }
        ]
    };
    const written = [];
    const lib = { getSong: () => view, writeMapping: async (path, req) => written.push(req) };
    await copyLinkedVideoMap(lib, 'song', 'https://svc.test/audio?q=Band%20One');
    assert.equal(written.length, 0);
    await copyLinkedVideoMap(lib, 'song', `https://svc.test/audio?q=${encodeURIComponent(watchAddress('vid123'))}`);
    assert.deepEqual(written, [{ scoreSha: 'sha', recordingId: 'a-1', anchorType: 'bar', points: [1] }]);
});

test('resolvePick queues downloads while earlier picks are still in flight', async () => {
    const choose = { options: [{ label: 'Opt', detail: 'Band', value: '1' }], addressFor: (v) => `addr:${v}` };
    const gates = new Map();
    const asked = [];
    const run = createFillRun({
        songs: [song('a', 'One'), song('b', 'Two')],
        sources: [SRC('s1')],
        fetchOne: async (s, source, o) => {
            if (!o.address) return { kind: 'choose', choose };
            asked.push(`${s.id}:${o.address}`);
            await new Promise((r) => gates.set(s.id, r));
            return { kind: 'file', file: file(`${s.id}.gp5`) };
        },
        attach: async () => true
    });
    await run.start();
    assert.deepEqual([run.items.get('a').state, run.items.get('b').state], ['pick', 'pick']);

    const done = run.resolvePick('a', '1');
    assert.equal(run.run.running, true);
    assert.equal(run.items.get('a').state, 'searching');

    await run.resolvePick('b', '1');
    assert.equal(run.items.get('b').state, 'queued');
    assert.deepEqual(asked, ['a:addr:1']);

    gates.get('a')();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(asked, ['a:addr:1', 'b:addr:1']);
    assert.equal(run.items.get('a').state, 'added');
    assert.equal(run.items.get('b').state, 'searching');

    gates.get('b')();
    await done;
    assert.equal(run.run.running, false);
    assert.equal(run.items.get('b').state, 'added');
});

test('queuePosition tracks queued songs while another song is downloading', async () => {
    const gates = new Map();
    const run = createFillRun({
        songs: [song('a', 'One'), song('b', 'Two'), song('c', 'Three')],
        sources: [SRC('s1')],
        fetchOne: async (s) => {
            await new Promise((r) => gates.set(s.id, r));
            return { kind: 'file', file: file(`${s.id}.gp5`) };
        },
        attach: async () => true
    });

    const done = run.enqueue(song('a', 'One'));
    assert.equal(run.items.get('a').state, 'searching');
    assert.equal(run.queuePosition('a'), -1);

    await run.enqueue(song('b', 'Two'));
    await run.enqueue(song('c', 'Three'));
    // Enqueueing a fresh object with the same id does not duplicate it in the queue
    await run.enqueue(song('b', 'Two'));

    assert.equal(run.items.get('b').state, 'queued');
    assert.equal(run.items.get('c').state, 'queued');
    assert.equal(run.queuePosition('b'), 1);
    assert.equal(run.queuePosition('c'), 2);

    gates.get('a')();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(run.items.get('b').state, 'searching');
    assert.equal(run.queuePosition('b'), -1);
    assert.equal(run.queuePosition('c'), 1);

    gates.get('b')();
    await new Promise((r) => setTimeout(r, 0));
    gates.get('c')();
    await done;
    assert.equal(run.run.running, false);
    assert.deepEqual(['a', 'b', 'c'].map((id) => run.items.get(id).state), ['added', 'added', 'added']);
});

test('fetchTabForSong and fetchAudioForSong use options.query when provided', async () => {
    const asked = [];
    const ask = async (_, input) => { asked.push(input); return null; };
    await fetchTabForSong(song('a', 'One (Live)', 'Band'), SRC('s1'), { query: 'Band One', ask });
    await fetchAudioForSong(song('a', 'One (Live)', 'Band'), SRC('aud'), { query: 'Band One', videoId: 'vid123', ask });
    assert.deepEqual(asked, ['Band One', 'Band One']);
});

test('a pick goes back to the provider that offered it, though the run does not ask that one by itself', async () => {
    const asked = [];
    const run = createFillRun({
        songs: [song('a', 'One')],
        sources: [SRC('s1')],
        known: [SRC('s1'), SRC('s2')],
        restored: { a: { state: 'pick', choose: { sourceId: 's2', options: [], addresses: { 1: 'https://s2.test/one' } } } },
        fetchOne: async (s, source, { address }) => { asked.push([source.id, address]); return { kind: 'file', file: file('x.mp3') }; },
        attach: async () => true
    });
    await run.resolvePick('a', '1');
    assert.deepEqual(asked, [['s2', 'https://s2.test/one']]);
});
