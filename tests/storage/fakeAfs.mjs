// tests/storage/fakeAfs.mjs
// An in-memory stand-in for tauri-plugin-android-fs's JS API (the calls src/storage/safFolderStore.js makes), with the provider behaviour that
// matters read from the plugin's source: creating a file whose name exists numbers the new one ("name (1).ext"), renaming onto an existing name
// is the provider's choice (`renamePolicy`: 'refuse' like the local provider, 'number' like a cloud one), writing to an existing file's URI truncates,
// lastModified is milliseconds, a read stream has no seek, and every call on a revoked tree fails with a permission error.
const err = (m) => new Error(m);

export function makeFakeAfs({ renamePolicy = 'refuse', chunk = 512 * 1024 } = {}) {
    let nextId = 1;
    let clock = 1_700_000_000_000;
    const nodes = new Map();
    const calls = [];
    const state = { revoked: false, renamePolicy, calls };
    const make = (name, dir, parent) => {
        const n = { id: String(nextId++), name, dir, parent, children: dir ? new Map() : null, bytes: new Uint8Array(0), mtime: (clock += 1000) };
        nodes.set(n.id, n);
        return n;
    };
    const root = make('Library', true, null);
    const uriOf = (n) => ({ uri: `content://fake/tree/root/document/${n.id}`, documentTopTreeUri: 'content://fake/tree/root' });
    const get = (u) => {
        if (state.revoked) throw err('Permission Denial: no longer has permission to access the folder (SecurityException)');
        const n = nodes.get(String(u.uri).split('/').pop());
        if (!n) throw err(`File not found: ${u.uri}`);
        return n;
    };
    const touch = (n) => { n.mtime = (clock += 1000); if (n.parent) n.parent.mtime = clock; };
    const numbered = (dir, name) => {
        if (!dir.children.has(name)) return name;
        const dot = name.lastIndexOf('.');
        const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
        for (let i = 1; ; i++) if (!dir.children.has(`${stem} (${i})${ext}`)) return `${stem} (${i})${ext}`;
    };
    const meta = (n) => (n.dir ? { type: 'Dir', name: n.name, lastModified: new Date(n.mtime) } : { type: 'File', name: n.name, lastModified: new Date(n.mtime), byteLength: n.bytes.length, mimeType: 'application/octet-stream' });
    const rm = (n) => { n.parent.children.delete(n.name); nodes.delete(n.id); touch(n.parent); };
    const afs = {
        calls,
        async readDir(u) {
            calls.push('readDir');
            const d = get(u);
            if (!d.dir) throw err('not a directory');
            return [...d.children.values()].map((c) => ({ ...meta(c), uri: uriOf(c) }));
        },
        async getMetadata(u) { calls.push('getMetadata'); return meta(get(u)); },
        async readFile(u) { calls.push('readFile'); const n = get(u); return n.bytes.slice().buffer; },
        async openReadFileStream(u) {
            calls.push('openReadFileStream');
            const n = get(u);
            const data = n.bytes.slice();
            let at = 0;
            return new ReadableStream({ pull(c) { if (at >= data.length) { c.close(); return; } c.enqueue(data.slice(at, at + chunk)); at += chunk; } });
        },
        async writeFile(u, data, { create = true } = {}) {
            calls.push('writeFile');
            const n = get(u);
            n.bytes = new Uint8Array(data); touch(n);   // "wt": truncates, so a smaller write leaves no tail
        },
        async openWriteFileStream(u) {
            calls.push('openWriteFileStream');
            const n = get(u);
            const parts = [];
            return new WritableStream({ write(c) { parts.push(c.slice()); }, close() { n.bytes = new Uint8Array(Buffer.concat(parts)); touch(n); } });
        },
        async createNewFile(base, rel, mime) {
            calls.push('createNewFile');
            let d = get(base);
            const segs = rel.split('/');
            const name = segs.pop();
            for (const s of segs) d = d.children.get(s) || (() => { const x = make(s, true, d); d.children.set(s, x); return x; })();
            const real = numbered(d, name);
            const n = make(real, false, d);
            d.children.set(real, n); touch(d);
            return uriOf(n);
        },
        async createDir(base, rel) {
            calls.push('createDir');
            let d = get(base);
            for (const s of rel.split('/')) d = d.children.get(s) || (() => { const x = make(s, true, d); d.children.set(s, x); touch(d); return x; })();
            return uriOf(d);
        },
        async removeFile(u) { calls.push('removeFile'); const n = get(u); if (n.dir) throw err('is a directory'); rm(n); },
        async removeEmptyDir(u) { calls.push('removeEmptyDir'); const n = get(u); if (!n.dir) throw err('not a directory'); if (n.children.size) throw err('directory is not empty'); rm(n); },
        async renameFile(u, name) {
            calls.push('renameFile');
            const n = get(u);
            let to = name;
            if (n.parent.children.has(name)) {
                if (state.renamePolicy === 'refuse') throw err('Already exists');
                to = numbered(n.parent, name);
            }
            n.parent.children.delete(n.name); n.name = to; n.parent.children.set(to, n); touch(n);
            return uriOf(n);
        },
        async copyFile(src, dest, { create = true } = {}) {
            calls.push('copyFile');
            const s = get(src), d = get(dest);
            d.bytes = s.bytes.slice(); touch(d);
        },
    };
    // test hooks: what a sync tool does behind the app's back
    const hooks = {
        state,
        root: uriOf(root),
        externalWrite(path, bytes) {
            const segs = path.split('/');
            const name = segs.pop();
            let d = root;
            for (const s of segs) d = d.children.get(s) || (() => { const x = make(s, true, d); d.children.set(s, x); return x; })();
            const n = d.children.get(name) || (() => { const x = make(name, false, d); d.children.set(name, x); return x; })();
            n.bytes = new Uint8Array(bytes); touch(n);
        },
        externalRemove(path) {
            let n = root;
            for (const s of path.split('/')) n = n.children.get(s);
            rm(n);
        },
        names(dir = '') {
            let n = root;
            for (const s of dir ? dir.split('/') : []) n = n.children.get(s);
            return [...n.children.keys()].sort();
        },
        /** The whole tree as JSON ({name, dir, mtime, hex, children}), what build/tauri/library-read's --tree reads: the same folder seen by the Rust side. */
        dump() {
            const walk = (n) => (n.dir
                ? { name: n.name, dir: true, mtime: n.mtime, children: [...n.children.values()].map(walk) }
                : { name: n.name, dir: false, mtime: n.mtime, hex: Buffer.from(n.bytes).toString('hex') });
            return walk(root);
        },
        bytesOf(path) { let n = root; for (const s of path.split('/')) n = n.children.get(s); return n.bytes; },
    };
    return { afs, ...hooks };
}
