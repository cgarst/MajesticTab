// Gives the app's server store (src/storage/httpLibraryStore.js) a real library-server client to talk to: the crate's command
// line tool stands in for the app's commands, and an HTTP server in this process puts each request to the test's `fetch`
// (the pretend server's, or a wrapper that counts or fails). So Node tests run the protocol client the app ships.
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHttpLibraryStore } from '../../src/storage/httpLibraryStore.js';
import { URL_ } from './fakeAppsScript.mjs';

const CRATE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../build/tauri/src-tauri/library-server');
const CLI = path.join(CRATE, 'target/debug', process.platform === 'win32' ? 'library-server-cli.exe' : 'library-server-cli');

try {
    execFileSync('cargo', ['build', '--manifest-path', path.join(CRATE, 'Cargo.toml'), '--target-dir', path.join(CRATE, 'target'), '--bin', 'library-server-cli'], { stdio: 'inherit' });
} catch (err) {
    if (err.code !== 'ENOENT' || !fs.existsSync(CLI)) throw err;
    console.warn('cargo not found: using the library-server-cli already built, which may be out of date');
}

// Every fetch gets addresses of its own: /<n>/exec is the server, /<n>/up/<address> an upload session's address
const fetches = [];
const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const [, n, kind, ...rest] = request.url.split('/');
    try {
        // as Apps Script does, the reply to a POST is fetched from somewhere else
        if (kind === 'reply') {
            const body = fetches[n].replies.get(rest[0]);
            fetches[n].replies.delete(rest[0]);
            return response.end(body);
        }
        const body = Buffer.concat(chunks);
        if (kind === 'up') {
            const out = await fetches[n].fetch(decodeURIComponent(rest[0]), { method: request.method, headers: request.headers, body: new Uint8Array(body) });
            response.statusCode = out.status;
            return response.end(await out.text());
        }
        const out = await fetches[n].fetch(URL_, { method: request.method, headers: request.headers, body: body.toString('utf8') });
        const id = String(fetches[n].next++);
        fetches[n].replies.set(id, addressed(await out.text(), `${base}/${n}/up/`));
        response.writeHead(302, { Location: `/${n}/reply/${id}` });
        response.end();
    } catch {
        request.socket.destroy();   // a request that failed: the reply is lost
    }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
server.unref();
const base = `http://127.0.0.1:${server.address().port}`;

// the pretend Drive's upload addresses are not real ones: each becomes one of this server's
function addressed(text, up) {
    let reply;
    try { reply = JSON.parse(text); } catch { return text; }
    if (!reply.upload?.url) return text;
    reply.upload.url = up + encodeURIComponent(reply.upload.url);
    return JSON.stringify(reply);
}

const env = { ...process.env, MT_SECOND_MS: '1', NO_PROXY: '127.0.0.1' };
const cli = spawn(CLI, [], { env, stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map();
let ids = 0;
// the tool keeps this process alive only while something is asked of it
function hold() {
    const way = waiting.size ? 'ref' : 'unref';
    for (const one of [cli, cli.stdin, cli.stdout]) one[way]?.();
}
hold();
createInterface({ input: cli.stdout }).on('line', (line) => {
    const said = JSON.parse(line);
    if (said.warn !== undefined) return console.warn(said.warn);
    const one = waiting.get(said.id);
    if (!one) return;
    if (said.got !== undefined) return one.onBytes?.onmessage?.(said.got);
    waiting.delete(said.id);
    hold();
    if (said.err) one.reject(said.err);
    else one.resolve(said.data !== undefined ? new Uint8Array(Buffer.from(said.data, 'base64')).buffer : said.ok);
});

function invoke(cmd, args = {}, options) {
    const id = ++ids;
    let body;
    if (cmd === 'library_server_write') {
        body = Buffer.from(args).toString('base64');
        args = JSON.parse(decodeURIComponent(options.headers['mt-write']));
    }
    const { onBytes, ...rest } = args;
    return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject, onBytes });
        hold();
        cli.stdin.write(`${JSON.stringify({ id, cmd, args: rest, body })}\n`);
    });
}

const tauri = { core: { invoke, Channel: class {} } };

/** The app's store on the pretend server, its requests going through `fetch`. */
export function createServerStore({ key, fetch, page }) {
    const n = fetches.push({ fetch, replies: new Map(), next: 0 }) - 1;
    return createHttpLibraryStore({ url: `${base}/${n}/exec`, key, tauri, page });
}
