// SKETCH, not product code: how a Drive adapter would turn a changes.list batch (flat, ids and parent ids) into store paths.
// Verified only against hand-made batches below; the real changes.list response shape is from memory of the public docs.
import test from 'node:test';
import assert from 'node:assert/strict';

// cache: id -> { name, parent } for folders. Returns the path of `id` under the store root, or null when the chain leaves it.
function pathOf(id, cache, rootId) {
    const parts = [];
    for (let cur = id, hops = 0; hops < 64; hops++) {
        if (cur === rootId) return parts.reverse().join('/');
        const node = cache.get(cur);
        if (!node) return null; // unknown ancestor: caller must fetch it (files.get) or fall back to a full listing
        parts.push(node.name);
        cur = node.parent;
    }
    return null;
}

// change shape (from the docs): { fileId, removed, file: { id, name, mimeType, parents:[id], trashed, version } }
function applyBatch(changes, cache, rootId) {
    const out = [];
    for (const c of changes) {
        const f = c.file;
        if (c.removed || f?.trashed) { out.push({ id: c.fileId, kind: 'removed' }); continue; }
        if (f.mimeType === 'application/vnd.google-apps.folder') { cache.set(f.id, { name: f.name, parent: f.parents?.[0] }); continue; }
        const dir = pathOf(f.parents?.[0], cache, rootId);
        out.push(dir === null ? { id: f.id, kind: 'unresolved' } : { id: f.id, kind: 'changed', path: dir ? `${dir}/${f.name}` : f.name, version: String(f.version) });
    }
    return out;
}

const FOLDER = 'application/vnd.google-apps.folder';

test('files resolve to paths through the folder cache, folders in the same batch included', () => {
    const cache = new Map([['packs', { name: 'packs', parent: 'ROOT' }]]);
    const r = applyBatch([
        { fileId: 'p1', file: { id: 'p1', name: 'abc', mimeType: FOLDER, parents: ['packs'] } },
        { fileId: 'f1', file: { id: 'f1', name: 'score.gp', mimeType: 'x', parents: ['p1'], version: 7 } },
        { fileId: 'f2', file: { id: 'f2', name: 'library.json', mimeType: 'x', parents: ['ROOT'], version: 2 } },
    ], cache, 'ROOT');
    assert.deepEqual(r.map((x) => x.path), ['packs/abc/score.gp', 'library.json']);
});

test('an unknown ancestor is reported, not guessed', () => {
    const r = applyBatch([{ fileId: 'f', file: { id: 'f', name: 'a', mimeType: 'x', parents: ['mystery'], version: 1 } }], new Map(), 'ROOT');
    assert.deepEqual(r, [{ id: 'f', kind: 'unresolved' }]);
});

test('removals carry only an id: the adapter needs an id->path map for files too', () => {
    const r = applyBatch([{ fileId: 'gone', removed: true }, { fileId: 't', file: { id: 't', trashed: true } }], new Map(), 'ROOT');
    assert.deepEqual(r.map((x) => x.kind), ['removed', 'removed']);
    assert.equal(r[0].path, undefined);
});

test('a parent cycle ends in null instead of looping', () => {
    const cache = new Map([['a', { name: 'a', parent: 'b' }], ['b', { name: 'b', parent: 'a' }]]);
    assert.equal(pathOf('a', cache, 'ROOT'), null);
});
