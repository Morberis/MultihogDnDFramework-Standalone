import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = process.env.STCS_MULTIHOG_INSTALLED_ROOT;
const installed = (label, check) => test(label, { skip: !root }, async () => {
    const { SubscriptionTransport } = await import(pathToFileURL(resolve(root, 'subscription-host/subscription-transport.mjs')));
    await check(SubscriptionTransport);
});

installed('installed catalog retains only public model capabilities in provider order', async Transport => {
    const visible = { visibility: 'list', display_name: 'Model One', slug: 'model-1',
        supported_reasoning_levels: [{ effort: 'low', description: 'private' }, { effort: 'max' }],
        default_reasoning_level: 'low', input_modalities: ['text', 'image'], context_window: 123456, private: 'omit' };
    const transport = new Transport(async (url, init) => {
        assert.equal(url, 'https://api.openai.com/v1/models');
        assert.equal(init.redirect, 'error');
        assert.equal(init.headers.authorization, 'Bearer fixture');
        return Response.json({ models: [{ ...visible, visibility: 'hidden' }, visible,
            { visibility: 'list', display_name: 'Model Two', slug: 'model-2' }] });
    });
    assert.deepEqual(await transport.models('fixture'), [
        { id: 'model-1', name: 'Model One', object: 'model', owned_by: 'openai',
            supported_reasoning_efforts: ['low', 'max'], default_reasoning_effort: 'low',
            input_modalities: ['text', 'image'], context_window: 123456 },
        { id: 'model-2', name: 'Model Two', object: 'model', owned_by: 'openai' },
    ]);
    await assert.rejects(new Transport(async () => Response.json({ models: [visible, visible] })).models('fixture'));
});

installed('subscription transport preserves structured errors without reflecting prompts or account data', async Transport => {
    let calls = 0;
    const transport = new Transport(async (url, init) => {
        calls++;
        assert.equal(url, 'https://api.openai.com/v1/responses');
        assert.equal(init.redirect, 'error');
        return Response.json({ error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'fixture-private' } }, { status: 429 });
    });
    await assert.rejects(transport.generate('fixture', { store: false, stream: true, input: [] }, new AbortController().signal), error => {
        assert.equal(error.code, 'subscription_sharing_usage_limit_exceeded');
        assert.equal(error.status, 429);
        assert.doesNotMatch(JSON.stringify(error) + error.message, /fixture-private/);
        return true;
    });
    assert.equal(calls, 1);
});

installed('a timeout, corrupt error body or HTTP redirect cannot become success', async Transport => {
    for (const status of [302, 401, 403, 503]) {
        const transport = new Transport(async () => new Response('private text', { status }));
        await assert.rejects(transport.models('fixture'), error => {
            assert.ok(error.status >= 400);
            assert.doesNotMatch(error.message, /private text/);
            return true;
        });
    }
    const signal = AbortSignal.abort();
    await assert.rejects(new Transport(async () => Response.json({ models: [] })).models('fixture', signal));
});

installed('socket admission, sign-out and uncertain send failures never trigger a second request', async Transport => {
    const { EventEmitter } = await import('node:events');
    for (const outcome of [401, 429, 'cancel', 'throw', 'callback']) {
        let sends = 0;
        let http = 0;
        const controller = new AbortController();
        class Peer extends EventEmitter {
            constructor() {
                super();
                queueMicrotask(() => {
                    if (typeof outcome === 'number') {
                        this.emit('unexpected-response', {}, { statusCode: outcome, destroy() {} });
                    } else if (outcome === 'cancel') controller.abort();
                    else this.emit('open');
                });
            }
            send(frame, callback) {
                sends++;
                if (outcome === 'throw') throw Error('private data');
                callback(Error('private data'));
            }
            terminate() { this.emit('close'); }
        }
        const transport = new Transport(async () => { http++; }, { WebSocket: Peer });
        await assert.rejects(async () => {
            const response = await transport.generate('fixture', { store: false, stream: true, input: [] }, controller.signal);
            await response.text();
        }, error => {
            assert.equal(error.status, typeof outcome === 'number' ? outcome : outcome === 'cancel' ? 499 : 502);
            assert.doesNotMatch(error.message, /private data/);
            return true;
        });
        assert.equal(http, 0);
        assert.equal(sends, ['throw', 'callback'].includes(outcome) ? 1 : 0);
    }
});
installed('transport forwards documented sideband events without HTTP fallback', async Transport => {
    const { EventEmitter } = await import('node:events');
    let httpCalls = 0;
    let selectedTransport;
    const terminal = { id: 'resp_sideband', status: 'completed', output: [
        { id: 'msg_sideband', type: 'message', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: 'TEST sideband reply', annotations: [] }] },
    ] };
    const events = [
        { type: 'codex.response.metadata', headers: { marker: 'TEST metadata' } },
        { type: 'responsesapi.websocket_timing', timing: { marker: 'TEST timing' } },
        { type: 'codex.rate_limits', rate_limits: { marker: 'TEST rates' } },
        { type: 'response.completed', response: terminal },
    ];
    class Peer extends EventEmitter {
        constructor() { super(); queueMicrotask(() => this.emit('open')); }
        send() { for (const event of events) this.emit('message', Buffer.from(JSON.stringify(event)), false); }
        terminate() { this.emit('close'); }
    }
    const transport = new Transport(async () => { httpCalls++; throw new Error('unexpected HTTP fallback'); }, { WebSocket: Peer });
    const response = await transport.generate('fixture', { store: false, stream: true, input: [] }, new AbortController().signal,
        { policy: 'prefer-websocket', onTransport: value => { selectedTransport = value; } });
    const wire = await response.text();
    assert.equal(selectedTransport, 'websocket');
    assert.equal(httpCalls, 0);
    for (const event of events) assert.ok(wire.includes(event.type));
});

installed('WebSocket failures identify the frame or transport stage without echoing payloads or replaying', async Transport => {
    const { EventEmitter } = await import('node:events');
    for (const [field, frame, binary = false] of [
        ['transport.websocket.frame', 'TEST_private', true],
        ['transport.websocket.json', 'TEST_private'],
        ['response.event.type', '{"bad":"TEST_private"}'],
        ['response.event.stream_id', '{"stream_id":"TEST_private","type":"response.created"}'],
        ['transport.websocket.close', null],
    ]) {
        let sends = 0;
        let fallbacks = 0;
        class Peer extends EventEmitter {
            constructor() { super(); queueMicrotask(() => this.emit('open')); }
            send() {
                sends++;
                if (frame === null) this.emit('close');
                else this.emit('message', Buffer.from(frame), binary);
            }
            terminate() {}
        }
        const transport = new Transport(async () => { fallbacks++; }, { WebSocket: Peer });
        const response = await transport.generate('fixture', { store: false, stream: true, input: [] },
            new AbortController().signal, { policy: 'prefer-websocket' });
        await assert.rejects(response.text(), error => {
            assert.equal(error.code, 'outcome_unknown');
            assert.equal(error.field, field);
            assert.equal(error.stage, 'provider_transport');
            assert.doesNotMatch(error.message, /TEST_private/);
            return true;
        });
        assert.equal(sends, 1);
        assert.equal(fallbacks, 0);
    }
});
