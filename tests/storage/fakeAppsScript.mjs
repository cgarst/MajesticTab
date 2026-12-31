// Runs the cloud library server (build/cloud-library/apps-script/Code.gs) in node against a pretend Google Drive.
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../../build/cloud-library/apps-script/Code.gs', import.meta.url), 'utf8');
const FOLDER = 'application/vnd.google-apps.folder';
export const KEY = 'k'.repeat(64);
export const URL_ = 'fake:exec';

export function createFakeServer({ limits = {}, readOnly = 'off' } = {}) {
    const files = new Map();      // id -> { id, name, parents, mimeType, bytes, createdTime, modifiedTime, trashed }
    const changes = [];
    const sessions = new Map();
    let clock = 0, ids = 0, asked = 0;   // requests made to Drive for bytes or a folder's contents
    const now = () => new Date(Date.UTC(2026, 0, 1) + ++clock * 1000).toISOString();
    const meta = (f) => ({
        id: f.id, name: f.name, parents: f.parents, mimeType: f.mimeType, createdTime: f.createdTime, modifiedTime: f.modifiedTime, trashed: f.trashed,
        ...(f.mimeType === FOLDER ? {} : { size: String(f.bytes.length), md5Checksum: createHash('md5').update(f.bytes).digest('hex'), sha256Checksum: createHash('sha256').update(f.bytes).digest('hex') }),
    });
    const changed = (f) => changes.push(f.id);
    const make = ({ name, parents, mimeType = 'application/octet-stream' }, bytes = Buffer.alloc(0)) => {
        const id = `id${String(++ids).padStart(31, '0')}`;
        const f = { id, name, parents: parents || ['root'], mimeType, bytes: Buffer.from(bytes), createdTime: now(), modifiedTime: now(), trashed: false };
        files.set(id, f);
        changed(f);
        return f;
    };
    const live = () => [...files.values()].filter((f) => !f.trashed);
    const query = (q) => {
        const parents = [...q.matchAll(/'([^']+)' in parents/g)].map((m) => m[1]);
        const name = /name = '([^']*)'/.exec(q)?.[1];
        const part = /name contains '([^']*)'/.exec(q)?.[1];
        const before = /createdTime < '([^']*)'/.exec(q)?.[1];
        return live().filter((f) => parents.some((p) => f.parents.includes(p)) && (name === undefined || f.name === name)
            && (part === undefined || f.name.includes(part)) && (before === undefined || f.createdTime < before)).map(meta);
    };

    const blob = (bytes, type = '', name = '') => ({
        bytes: Buffer.from(bytes), name, type,
        getBytes() { return this.bytes; }, getDataAsString() { return this.bytes.toString('utf8'); },
        setName(n) { this.name = n; return this; }, setContentType() { return this; },
    });
    const reply = (code, body = Buffer.alloc(0), headers = {}) => ({
        getResponseCode: () => code, getContent: () => Buffer.from(body), getContentText: () => Buffer.from(body).toString('utf8'), getAllHeaders: () => headers,
    });

    function http(url, options = {}) {
        asked++;
        if (url.length > 2000 && !url.startsWith('session:')) throw new Error('Limit Exceeded: URLFetch URL Length.');
        if (url.startsWith('session:')) {
            const s = sessions.get(url);
            const bytes = Buffer.from(options.payload);
            const at = options.headers?.['Content-Range'] ? Number(/bytes (\d+)-/.exec(options.headers['Content-Range'])[1]) : 0;
            bytes.copy(s.bytes, at);
            s.received = Math.max(s.received, at + bytes.length);
            if (s.received < s.bytes.length) return reply(308);
            const f = make(s.meta, s.bytes);
            return reply(200, JSON.stringify(meta(f)));
        }
        const u = new URL(url);
        if (u.pathname === '/upload/drive/v3/files') {
            const session = `session:${randomUUID()}`;
            sessions.set(session, { meta: JSON.parse(options.payload), bytes: Buffer.alloc(Number(options.headers['X-Upload-Content-Length'])), received: 0 });
            return reply(200, '', { Location: session });
        }
        if (u.searchParams.has('q')) return reply(200, JSON.stringify({ files: query(u.searchParams.get('q')) }));
        const f = files.get(u.pathname.split('/').pop());
        if (!f) return reply(404);
        const range = /bytes=(\d+)-(\d+)/.exec(options.headers?.Range || '');
        return reply(range ? 206 : 200, range ? f.bytes.subarray(Number(range[1]), Number(range[2]) + 1) : f.bytes);
    }

    const props = new Map([['key', KEY]]);
    const cache = new Map();
    const library = make({ name: 'MajesticTab Library', mimeType: FOLDER });
    const context = {
        console,
        PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v), deleteProperty: (k) => props.delete(k) }) },
        CacheService: { getScriptCache: () => ({ get: (k) => cache.get(k) ?? null, put: (k, v) => cache.set(k, v), remove: (k) => cache.delete(k) }) },
        LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
        ScriptApp: { getOAuthToken: () => 'token' },
        ContentService: { MimeType: {}, createTextOutput: (s) => ({ s, setMimeType() { return this; } }) },
        Utilities: {
            Charset: {}, DigestAlgorithm: {},
            newBlob: (data, type, name) => blob(data, type, name), gzip: (b) => blob(gzipSync(b.bytes)), ungzip: (b) => blob(gunzipSync(b.bytes)),
            base64Encode: (b) => Buffer.from(b).toString('base64'), base64Decode: (s) => Buffer.from(s, 'base64'),
            computeDigest: (_, text) => createHash('sha256').update(text).digest(), getUuid: randomUUID, sleep() {},
        },
        UrlFetchApp: { fetch: http, fetchAll: (requests) => requests.map((r) => http(r.url, r)), getRequest() {} },
        DriveApp: {
            createFolder: (name) => { const f = make({ name, mimeType: FOLDER }); return { getId: () => f.id }; },
            getFolderById: (id) => ({ createFile: (b) => { const f = make({ name: b.name, parents: [id] }, b.bytes); return { getId: () => f.id }; }, getName: () => files.get(id).name }),
            getFileById: (id) => ({ getBlob: () => blob(files.get(id).bytes) }),
        },
        Drive: {
            Files: {
                list: ({ q, pageSize }) => ({ files: query(q).slice(0, pageSize) }),
                create: (resource, data) => meta(make(resource, data?.bytes)),
                update: (resource, id, data, options = {}) => {
                    const f = files.get(id);
                    if (resource.name !== undefined) f.name = resource.name;
                    if (resource.trashed !== undefined) f.trashed = resource.trashed;
                    if (options.removeParents) f.parents = f.parents.filter((p) => p !== options.removeParents);
                    if (options.addParents) f.parents = [...f.parents, options.addParents];
                    if (data) f.bytes = Buffer.from(data.bytes);
                    f.modifiedTime = now();
                    changed(f);
                    return meta(f);
                },
                copy: (resource, id) => meta(make({ ...resource, mimeType: files.get(id).mimeType }, files.get(id).bytes)),
            },
            Changes: {
                getStartPageToken: () => ({ startPageToken: String(changes.length) }),
                list: (token) => ({ changes: changes.slice(Number(token)).map((id) => ({ fileId: id, file: meta(files.get(id)) })), newStartPageToken: String(changes.length) }),
            },
        },
    };
    vm.createContext(context);
    const source = SOURCE.replace("const LIBRARY_FOLDER_ID = ''", `const LIBRARY_FOLDER_ID = '${library.id}'`)
        .replace("const READ_ONLY = 'off'", `const READ_ONLY = '${readOnly}'`);
    vm.runInContext(`${source}\nObject.assign(LIMITS, ${JSON.stringify(limits)});`, context);

    const post = (body) => JSON.parse(context.doPost({ postData: { contents: typeof body === 'string' ? body : JSON.stringify(body) } }).s);
    /** The client's fetch: the server's address, or an upload session's. */
    async function fetch(url, { method, headers, body } = {}) {
        if (url === URL_) {
            const text = context.doPost({ postData: { contents: body } }).s;
            return { status: 200, text: async () => text };
        }
        const bytes = typeof Blob !== 'undefined' && body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : body;
        const out = http(url, { method, headers, payload: bytes });
        return { status: out.getResponseCode(), text: async () => out.getContentText() };
    }
    return { fetch, post, files, library, make, FOLDER, live, get queries() { return asked; } };
}
