// storage/knownFiles.js
// The sizes and versions a server library's file list gave, so reading a file need not ask the server about it first.
// A list, a question about one file and every change made through the store keep them up to date; a change made elsewhere
// is seen at the next list, as it is in the library itself. `stat` still asks the server, as writes depend on it.

/** Adds `under(prefix)` (the known files there, null before the whole library has been listed), `known(path)`, `absent(path)`, `forget(path)` and `seed(listing)` to `store`. */
export function withKnownFiles(store) {
    const files = new Map();   // path -> { size, version }, or null for one that is there with a version not known
    let listed = false;        // the whole library has been listed, so a path not held is not there
    const note = (e) => files.set(e.path, { size: e.size, version: e.version });
    const { list, stat, write, delete: remove, move, copy } = store;

    Object.assign(store, {
        known: (path) => files.get(path) || null,
        absent: (path) => listed && !files.has(path),
        under: (prefix) => (listed ? [...files].filter(([path, e]) => e && path.startsWith(prefix)).map(([path, e]) => ({ path, ...e })) : null),
        forget: (path) => { files.set(path, null); },
        seed(listing) {
            if (listed) return;   // what the server has said since is newer
            for (const e of listing) if (!files.has(e.path)) note(e);
            listed = true;
        },
        async list(prefix = '') {
            const out = await list.call(this, prefix);
            for (const path of [...files.keys()]) if (path.startsWith(prefix)) files.delete(path);
            out.forEach(note);
            if (!prefix) listed = true;
            return out;
        },
        async stat(path) {
            const entry = await stat.call(this, path);
            if (entry) note({ ...entry, path }); else files.delete(path);
            return entry;
        },
    });
    // forgotten before and after: a failed change may still have happened
    const changing = (run, paths) => async function (...args) {
        const touched = paths(args);
        touched.forEach(store.forget);
        try { return await run.apply(this, args); } finally { touched.forEach(store.forget); }
    };
    store.write = changing(write, ([path]) => [path]);
    store.delete = changing(remove, ([path]) => [path]);
    store.move = changing(move, ([from, to]) => [from, to]);
    store.copy = changing(copy, ([, to]) => [to]);
    return store;
}
