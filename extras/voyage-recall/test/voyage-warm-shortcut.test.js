import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
const load = createRequire(import.meta.url);

async function fixture() {
    const result = await build({ entryPoints: [join(import.meta.dirname, '../voyage-connector/shortcut.jsx')],
        bundle: true, write: false, platform: 'browser', format: 'cjs', jsx: 'automatic', packages: 'external',
        external: ['/scripts/chat-state-client.js', '/script.js', '/scripts/events.js'], define: {
            MANAGE_PATH: JSON.stringify('/api/plugins/voyage-recall/manage'), CONNECTOR_NAME: '"Voyage"' } });
    const requests = [], listeners = new Map();
    const identity = { state: 'loaded', chatId: '62b21db9-6955-4677-8bef-c3ccf0623dc7', revision: 3, name: 'PRIVATE', loadToken: 'not-an-input' };
    const types = Object.fromEntries(['CHAT_CHANGED', 'CHAT_LOADED', 'MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'GENERATION_ENDED'].map(k => [k, k]));
    const source = {
        on(type, fn) { assert.ok(type);assert.ok(!listeners.has(type));listeners.set(type, fn); },
        removeListener(type, fn) { assert.equal(listeners.get(type), fn);listeners.delete(type); },
    };
    const apis = { '/scripts/events.js': { eventSource: source, event_types: types }, '/scripts/chat-state-client.js': { getChatIdentity: () => ({ ...identity }) },
        '/script.js': { getRequestHeaders: () => ({ 'X-CSRF-Token': 'native' }) } };
    const mod = { exports: {} };
    const fetch = async (url, init) => { requests.push({ url, init });return { ok: true, status: 202 }; };
    const events = { addEventListener: (event, handler) => listeners.set(event, handler),
        removeEventListener: (event, handler) => { if (listeners.get(event) === handler)listeners.delete(event); } };
    new Function('require', 'module', 'exports', 'document', 'fetch', 'window', result.outputFiles[0].text)(name => apis[name] || load(name), mod, mod.exports, { getElementById: () => null }, fetch, events);
    return { requests, listeners, identity, ...mod.exports };
}
test('a loaded save wakes the plugin on enable, reopen and completed turns with its ID only', async () => {
    const { init, dispose, identity, listeners, requests } = await fixture();
    init();await flush();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/plugins/voyage-recall/v1/warm');
    assert.deepEqual(JSON.parse(requests[0].init.body), { chatId: identity.chatId });
    assert.equal(requests[0].init.headers['X-CSRF-Token'], 'native');
    assert.equal(requests[0].init.credentials, 'same-origin');
    identity.state = 'loading';listeners.get('CHAT_CHANGED')();await flush();
    assert.equal(requests.length, 1);
    identity.state = 'loaded';identity.chatId = '04b1e565-5a0e-4a2d-96c9-f91a53d32bbc';listeners.get('CHAT_LOADED')();await flush();
    identity.revision++;listeners.get('MESSAGE_RECEIVED')();listeners.get('GENERATION_ENDED')();await flush();
    assert.equal(requests.length, 3);
    assert.deepEqual(JSON.parse(requests.at(-1).init.body), { chatId: identity.chatId });
    init();await flush();
    dispose();
    assert.equal(listeners.size, 0);
});
test('disable before the queued notification prevents an unwanted request', async () => {
    const { init, dispose, requests } = await fixture();
    init(); dispose(); await flush();
    assert.equal(requests.length, 0);
});

test('enabling Voyage from the settings tab rechecks only the active save and ignores unrelated changes', async () => {
    const { init, dispose, requests, listeners, identity } = await fixture();
    init();await flush();
    const signal = listeners.get('storage');
    assert.equal(typeof signal, 'function');
    signal({ key: 'another-extension', newValue: '1' });
    signal({ key: 'voyage-recall:settings-saved', newValue: null });
    await flush();
    assert.equal(requests.length, 1);
    signal({ key: 'voyage-recall:settings-saved', newValue: '1' });
    await flush();
    assert.equal(requests.length, 2);
    assert.deepEqual(JSON.parse(requests[1].init.body), { chatId: identity.chatId });
    dispose();
    assert.equal(listeners.has('storage'), false);
});
