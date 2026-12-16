import test from 'node:test';
import assert from 'node:assert/strict';
import { newestAudioPick, isAudioApi } from '../src/webSearch.js';

const tabs = { id: 'tabs', isSeed: true, forAudio: false, audioDefaultAt: 9 };
const web = { id: 'web', isSeed: true, forAudio: true, audioDefaultAt: 1 };
const server = { id: 'srv', isApi: true, forAudio: false, urlTemplate: 'http://host.test/api/v1/search?q=%s', audioDefaultAt: 5 };

test('the audio pick can be a server, and never a provider without audio', () => {
    assert.ok(isAudioApi(server));
    assert.equal(newestAudioPick([tabs, web, server]).id, 'srv');
    assert.equal(newestAudioPick([tabs, web]).id, 'web');
});
