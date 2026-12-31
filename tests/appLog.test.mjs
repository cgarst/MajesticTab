// The app's log (src/utils/appLog.js): what it keeps and what it takes out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppLog, redact } from '../src/utils/appLog.js';

const memory = () => { const map = new Map(); return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) }; };

test('app log: addresses, keys and tokens are taken out', () => {
    // put together here so that no address is written in the file
    const address = ['https:', '', 'host.invalid', 'macros', 'exec?key=abc'].join('/');
    const key = 'a1B2'.repeat(10);
    for (const [line, secret] of [
        [`error sending request for url (${address})`, 'host.invalid'],
        ['{"v":1,"key":"hunter2","op":"list"}', 'hunter2'],
        ['token=abc123 refused', 'abc123'],
        ['Authorization: Bearer abc.def', 'abc.def'],
        [`the server said ${key}`, key],
        ['connect to 192.168.1.20:47814 failed', '192.168.1.20'],
        ['/Users/someone/Music/Library is gone', 'someone'],
    ]) assert.ok(!redact(line).includes(secret), redact(line));
    assert.equal(redact('Band/Album/Song/song.json could not be read'), 'Band/Album/Song/song.json could not be read');
    assert.ok(redact('at tauri://localhost/main.js:4:30').includes('main.js'));
});

test('app log: errors are written with their cause, and the oldest lines go first', () => {
    const storage = memory();
    const log = createAppLog({ storage, limit: 400 });
    log.add('warn', 'first');
    log.add('error', new Error('could not be reached', { cause: new Error('connection lost') }));
    assert.match(log.text(), /first\n.*could not be reached \(connection lost\)/s);
    for (let i = 0; i < 20; i++) log.add('info', `line ${i}`);
    log.flush();
    const text = createAppLog({ storage }).text();   // kept over a restart
    assert.ok(text.length <= 400);
    assert.ok(text.includes('line 19') && !text.includes('first'));
    assert.match(text, /^\d{4}-/);
});

test('app log: the library server is taken out in any form', () => {
    const storage = memory();
    storage.setItem('majestictab_library_server', JSON.stringify({ url: ['https:', '', 'music.invalid', 'api'].join('/'), key: 'open sesame' }));
    const log = createAppLog({ storage });
    log.add('warn', 'no address for music.invalid, key open sesame');
    assert.ok(!log.text().includes('music.invalid') && !log.text().includes('sesame'), log.text());
});
