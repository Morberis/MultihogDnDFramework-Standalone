import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import https from 'node:https';

const root = process.env.STCS_MULTIHOG_INSTALLED_ROOT;
const load = file => import(pathToFileURL(join(root, 'subscription-host', file)));
const item = { id: 'msg_TEST', type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'ready', annotations: [] }] };
const frames = [
    { type: 'response.output_text.delta', item_id: 'msg_TEST', content_index: 0, output_index: 0, delta: 'ready' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_TEST', object: 'response', model: 'TEST_model',
        created_at: 1, status: 'completed', output: [item], usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } } },
];

// Real listener and transport. Only the clock and the remote network peer are replaced.
for (const transport of ['websocket', 'http', 'pre-send fallback']) {
    for (const outcome of ['complete', 'expire', 'cancel']) {
        test('one Codex deadline: ' + transport + ' ' + outcome, { skip: !root, timeout: 6000 }, async t => {
            const { startSubscriptionResponsesListener } = await load('index.mjs');
            const { SubscriptionTransport } = await load('subscription-transport.mjs');
            const socket = createServer();
            await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
            const { port } = socket.address();
            await new Promise(resolve => socket.close(resolve));
            const key = 'TEST_local_adapter_key_with_more_than_32_bytes';
            const config = { port, key, user: 'test', accountId: 'acct_1234567890abcdef1234567890abcdef',
                replayKey: 'TEST_distinct_replay_authentication_key_32_bytes' };
            const clock = t.mock.timers;
            clock.enable({ apis: ['setTimeout'] });
            const dispatched = Promise.withResolvers(), closed = Promise.withResolvers();
            let sends = 0, complete, deadline;
            const seconds = outcome === 'cancel' ? 421 : 540;
            t.mock.method(AbortSignal, 'timeout', ms => {
                const timer = new AbortController();
                if (ms === seconds * 1000) deadline = timer.signal;
                setTimeout(() => timer.abort(new DOMException('timeout', 'TimeoutError')), ms);
                return timer.signal;
            });
            class Peer extends EventEmitter {
                constructor() {
                    super();
                    queueMicrotask(() => {
                        if (transport === 'pre-send fallback') {
                            clock.tick(10000);
                            this.emit('error', new Error('offline handshake failure'));
                        } else this.emit('open');
                    });
                }
                send() {
                    sends++;
                    complete = () => frames.forEach(f => this.emit('message', Buffer.from(JSON.stringify(f)), false));
                    dispatched.resolve();
                }
                terminate() { if (transport === 'websocket') closed.resolve(); }
            }
            const mock = t.mock.method(https, 'request', (url, options, callback) => {
                assert.equal(url, 'https://api.openai.com/v1/responses');
                assert.equal(new Headers(options.headers).has('x-stcs-timeout-seconds'), false);
                const req = new EventEmitter();
                req.end = () => {
                    sends++;
                    complete = () => callback(Object.assign(Readable.from(frames.map(f =>
                        Buffer.from('data: ' + JSON.stringify(f) + '\n\n'))), {
                        statusCode: 200, headers: { 'content-type': 'text/event-stream' },
                    }));
                    options.signal.addEventListener('abort', () => {
                        req.emit('error', options.signal.reason);
                        closed.resolve();
                    }, { once: true });
                    dispatched.resolve();
                };
                return req;
            });
            syncBuiltinESMExports();
            t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
            const listener = await startSubscriptionResponsesListener(config, {
                accounts: { models: async () => [{ id: 'TEST_model' }], accessToken: async () => 'TEST_only' },
                transport: new SubscriptionTransport(undefined, { WebSocket: Peer }),
            });
            t.after(() => listener.close());
            const cancel = new AbortController();
            const pending = fetch('http://127.0.0.1:' + port + '/v1/responses', {
                method: 'POST', signal: cancel.signal, headers: { authorization: 'Bearer ' + key,
                    'content-type': 'application/json', 'x-stcs-timeout-seconds': String(seconds),
                    'x-stcs-transport': transport === 'http' ? 'http' : 'prefer-websocket' },
                body: JSON.stringify({ model: 'TEST_model', input: [{ role: 'user', content: 'hello' }], stream: false, store: false }),
            }).then(async res => ({ status: res.status, body: await res.text() }), e => ({ cancelled: e.name === 'AbortError' }));
            await dispatched.promise;
            clock.tick(180000 - (transport === 'pre-send fallback' ? 10000 : 0));
            clock.tick(120000);
            clock.tick(seconds * 1000 - 300001);
            assert.equal(deadline.aborted, false);
            if (outcome === 'complete') complete();
            if (outcome === 'expire') clock.tick(1);
            if (outcome === 'cancel') cancel.abort();
            const result = await pending;
            if (outcome === 'complete') {
                assert.equal(result.status, 200, result.body);
                assert.match(result.body, /ready/);
            } else {
                await closed.promise;
                if (outcome === 'expire') assert.equal(result.status, 504);
                else assert.ok(result.cancelled);
            }
            assert.equal(sends, 1);
        });
    }
}
