// tests/storage/fakeIndexedDb.mjs
// A minimal IndexedDB for node, enough for src/storage/indexedDbStore.js: open with an upgrade, object stores with a key
// path and non-unique indexes, get/put/delete/getAll (key or key range), index().getAll, readonly and readwrite
// transactions that run one at a time, roll back on abort, and finish by themselves once no request is pending (so a
// request made after an await on something that is not IndexedDB fails with TransactionInactiveError, as in a browser).
// Values are structured-cloned. Key order is by UTF-16 code unit, as in IndexedDB. Test hook: failNextRequest.
// Not a model of everything (no versions above the first upgrade path, no blocked events, no cursors).

const domError = (name, message = name) => Object.assign(new Error(message), { name });
const later = (fn) => setTimeout(fn, 0);

export class FakeKeyRange {
    constructor(lower, upper, lowerOpen, upperOpen) { Object.assign(this, { lower, upper, lowerOpen, upperOpen }); }
    static bound(lower, upper, lowerOpen = false, upperOpen = false) { return new FakeKeyRange(lower, upper, lowerOpen, upperOpen); }
    static lowerBound(lower, open = false) { return new FakeKeyRange(lower, undefined, open, false); }
    includes(key) {
        if (this.lower !== undefined && (key < this.lower || (this.lowerOpen && key === this.lower))) return false;
        if (this.upper !== undefined && (key > this.upper || (this.upperOpen && key === this.upper))) return false;
        return true;
    }
}
const matches = (range, key) => (range === undefined ? true : range instanceof FakeKeyRange ? range.includes(key) : key === range);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

class FakeRequest { constructor() { this.result = undefined; this.error = null; this.onsuccess = null; this.onerror = null; } }

class FakeStoreDef {
    constructor(name, keyPath) { this.name = name; this.keyPath = keyPath; this.rows = new Map(); this.indexes = new Map(); }
}

class FakeTransaction {
    constructor(db, names, mode, queue) {
        this.db = db; this.mode = mode; this.names = names; this.pending = 0; this.finished = false;
        this.oncomplete = null; this.onerror = null; this.onabort = null; this.error = null;
        this.snapshot = null; this.started = false; this.queue = queue;
    }
    objectStore(name) { return new FakeObjectStore(this, this.db.defs.get(name)); }
    abort() {
        if (this.finished) throw domError('InvalidStateError');
        this.finish(domError('AbortError', 'aborted'));
    }
    start() {
        this.started = true;
        if (this.mode === 'readwrite') this.snapshot = new Map([...this.db.defs].map(([n, d]) => [n, new Map(d.rows)]));
        later(() => this.maybeComplete());
    }
    maybeComplete() { if (!this.finished && this.pending === 0) this.finish(null); }
    finish(error) {
        this.finished = true;
        if (error) {
            if (this.snapshot) for (const [n, rows] of this.snapshot) this.db.defs.get(n).rows = rows;
            this.error = error;
            later(() => { this.onabort?.({ target: this }); this.queue.next(); });
        } else later(() => { this.oncomplete?.({ target: this }); this.queue.next(); });
    }
}

class FakeObjectStore {
    constructor(tx, def) { this.tx = tx; this.def = def; }
    createIndex(name, keyPath) { this.def.indexes.set(name, keyPath); return {}; }
    index(name) {
        if (!this.def.indexes.has(name)) throw domError('NotFoundError', `no index ${name}`);
        const keyPath = this.def.indexes.get(name);
        return { getAll: (key) => this.issue(() => [...this.def.rows.values()].filter((v) => matches(key, v[keyPath])).sort((a, b) => cmp(a[this.def.keyPath], b[this.def.keyPath])).map((v) => structuredClone(v))) };
    }
    get(key) { return this.issue(() => { const v = this.def.rows.get(key); return v === undefined ? undefined : structuredClone(v); }); }
    getAll(range) {
        return this.issue(() => [...this.def.rows.keys()].filter((k) => matches(range, k)).sort(cmp).map((k) => structuredClone(this.def.rows.get(k))));
    }
    put(value) { return this.issue(() => { this.def.rows.set(value[this.def.keyPath], structuredClone(value)); return value[this.def.keyPath]; }, true); }
    delete(key) { return this.issue(() => { this.def.rows.delete(key); }, true); }
    issue(op, write = false) {
        const tx = this.tx;
        if (tx.finished) throw domError('TransactionInactiveError');
        if (write && tx.mode !== 'readwrite') throw domError('ReadOnlyError');
        const req = new FakeRequest();
        tx.pending++;
        const exec = () => {
            if (tx.finished) return;
            if (!tx.started) { later(exec); return; }       // requests wait for their turn: transactions run one at a time
            const injected = tx.db.factory.failures.shift();
            try {
                if (injected) throw injected;
                req.result = op();
            } catch (err) {
                req.error = err; tx.pending--;
                req.onerror?.({ target: req });
                if (!tx.finished) tx.finish(err);
                return;
            }
            tx.pending--;
            req.onsuccess?.({ target: req });
            later(() => tx.maybeComplete());
        };
        later(exec);
        return req;
    }
}

class FakeDb {
    constructor(factory, name, version) { this.factory = factory; this.name = name; this.version = version; this.defs = new Map(); this.closed = false; this.onversionchange = null; }
    get objectStoreNames() { return { contains: (n) => this.defs.has(n) }; }
    createObjectStore(name, { keyPath }) { const d = new FakeStoreDef(name, keyPath); this.defs.set(name, d); return new FakeObjectStore({ finished: false, mode: 'readwrite', db: this, pending: 0 }, d); }
    transaction(names, mode = 'readonly') {
        const list = Array.isArray(names) ? names : [names];
        for (const n of list) if (!this.defs.has(n)) throw domError('NotFoundError', `no store ${n}`);
        const tx = new FakeTransaction(this, list, mode, this.factory.queue);
        this.factory.queue.add(tx);
        return tx;
    }
    close() { this.closed = true; }
}

class TxQueue {
    constructor() { this.waiting = []; this.running = null; }
    add(tx) { this.waiting.push(tx); if (!this.running) this.next(); }
    next() { this.running = this.waiting.shift() || null; if (this.running) this.running.start(); }
}

export function createFakeIndexedDb() {
    const databases = new Map();
    const factory = {
        failures: [], queue: new TxQueue(),
        /** Test hook: the next request made inside any transaction fails with `error` (the transaction aborts and rolls back). */
        failNextRequest(error = domError('QuotaExceededError', 'quota')) { factory.failures.push(error); },
        deleteDatabase(name) {
            const req = new FakeRequest();
            later(() => { databases.delete(name); req.result = undefined; req.onsuccess?.({ target: req }); });
            return req;
        },
        databases: () => Promise.resolve([...databases.keys()].map((name) => ({ name }))),
        open(name, version = 1) {
            const req = new FakeRequest();
            later(() => {
                let db = databases.get(name);
                const isNew = !db;
                if (isNew || db.version < version) {
                    const upgraded = isNew ? new FakeDb(factory, name, version) : db;
                    const tx = { finished: false, aborted: false, abort() { this.aborted = true; } };
                    req.result = upgraded;
                    req.transaction = tx;
                    req.onupgradeneeded?.({ target: { result: upgraded, transaction: tx } });
                    if (tx.aborted) {
                        req.error = domError('AbortError', 'upgrade aborted');
                        req.onerror?.({ target: req });
                        return;
                    }
                    upgraded.version = version;
                    databases.set(name, upgraded);
                    db = upgraded;
                }
                req.result = db;
                req.onsuccess?.({ target: req });
            });
            return req;
        },
    };
    return { indexedDB: factory, IDBKeyRange: FakeKeyRange };
}
