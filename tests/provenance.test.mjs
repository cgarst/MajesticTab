// Where a tab or an audio file came from (src/provenance.js, MusicPackSpec 6.5). Run: node tests/provenance.test.mjs
import assert from 'node:assert/strict';
import { cleanProvenance, makeProvenance, tabProvenance, audioProvenance, today } from '../src/provenance.js';

const now = new Date(2026, 11, 11);
assert.equal(today(now), '2026-12-11');

// clean: only the spec's fields, no address anywhere, nothing left is null
assert.deepEqual(cleanProvenance({ method: 'generated', tool: 'Demucs', extra: 1, date: '2026-12-11T10:00:00Z' }), { method: 'generated', tool: 'Demucs', date: '2026-12-11T10:00:00Z' });
assert.equal(cleanProvenance({ method: 'downloaded', service: 'https://example.com/a?token=x', note: 'see https://x.test' })?.service, undefined);
assert.deepEqual(cleanProvenance({ method: 'downloaded', service: 'https://example.com/a' }), { method: 'downloaded' });
assert.equal(cleanProvenance(null), null);
assert.equal(cleanProvenance([]), null);
assert.equal(cleanProvenance({ method: '', date: 'yesterday' }), null);
assert.equal(makeProvenance({}), null);
assert.deepEqual(makeProvenance({ method: 'supplied' }, now), { method: 'supplied', date: '2026-12-11' });

// a tab: downloaded when it knows its site, supplied when not, the caller's own first
assert.deepEqual(tabProvenance({ sourceWebsite: 'Classtab' }, now), { method: 'downloaded', service: 'Classtab', date: '2026-12-11' });
assert.deepEqual(tabProvenance({ sourceUrl: 'https://www.example.org/tab/1?key=secret' }, now), { method: 'downloaded', service: 'example.org', date: '2026-12-11' });
assert.deepEqual(tabProvenance({}, now), { method: 'supplied', date: '2026-12-11' });
assert.equal(tabProvenance({ provenance: { method: 'authored' }, sourceWebsite: 'X' }, now).method, 'authored');
assert.ok(!JSON.stringify(tabProvenance({ sourceUrl: 'https://example.org/tab?key=secret' }, now)).includes('secret'));

// audio: from a service when it knows the service
assert.deepEqual(audioProvenance({ sourceWebsite: 'My provider' }, now), { method: 'service', service: 'My provider', date: '2026-12-11' });
assert.equal(audioProvenance({}, now).method, 'supplied');

console.log('provenance: ok');
