import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const installed = process.env.STCS_MULTIHOG_INSTALLED_ROOT;
const check = (name, fn) => test(name, { skip: !installed, timeout: 5000 }, fn);
const accountId = 'acct_1234567890abcdef1234567890abcdef';
const model = 'TEST_model';
const binding = { saveId: 'fixture-save', branchId: 'main' };
const request = { binding, input: [{ role: 'user', content: 'Fixture' }], reasoning: { effort: 'medium' } };

const reply = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'A' }] }];

async function fixture(t, options = {}) {
    const { openResponsesSession } = await import(pathToFileURL(join(installed, 'subscription-host/index.mjs')));
    const sent = [];
    let socket, tracked, released = 0;
    class Peer extends EventEmitter {
        constructor(url, settings) {
            super();
            assert.equal(url, 'wss://api.openai.com/v1/responses');
            assert.equal(settings.headers.Authorization, 'Bearer fixture');
            assert.equal(settings.followRedirects, false);
            assert.equal(settings.rejectUnauthorized, true);
            socket = this;
            queueMicrotask(() => this.emit('open'));
        }
        send(text, callback) { sent.push(JSON.parse(text)); callback?.(); }
        terminate() { this.emit('close'); }
    }
    const accounts = {
        track(id, controller) {
            assert.equal(id, accountId);
            tracked = controller;
            return () => { released++; };
        },
        models: async () => [{ id: model, supported_reasoning_efforts: ['medium'] }],
        accessToken: async () => 'fixture',
    };
    const session = await openResponsesSession({ accountId, model, accounts, binding, WebSocket: Peer, ...options });
    t.after(() => session.close());
    const emit = event => socket.emit('message', Buffer.from(JSON.stringify(event)), false);
    const finish = (stream_id, id, output = reply) => emit({ type: 'response.completed', stream_id,
        response: { id, status: 'completed', model, output } });
    return { session, sent, finish, emit, socket, tracked, released: () => released };
}

check('socket open is idle and only explicit warmup establishes a connection-local parent', async t => {
    const { session, sent, finish } = await fixture(t);
    assert.equal(sent.length, 0);
    const result = session.warmup({ ...request, stream_id: 'main' });
    assert.equal(sent[0].generate, false);
    assert.equal(sent[0].store, false);
    assert.equal(sent[0].stream, undefined);
    assert.equal(sent[0].type, 'response.create');
    finish('main', 'resp_one', []);
    assert.equal((await result).id, 'resp_one');
    const other = await fixture(t);
    await assert.rejects(other.session.create({ ...request, previous_response_id: 'resp_one' }), { code: 'previous_response_not_found' });
    assert.equal(other.sent.length, 0);
    const next = session.create({ ...request, previous_response_id: 'resp_one', stream_id: 'main' });
    assert.equal(sent[1].previous_response_id, 'resp_one');
    finish('main', 'resp_two');
    await next;
    await assert.rejects(session.create({ ...request, previous_response_id: 'resp_one' }));
    await assert.rejects(session.create({ ...request, stream_id: 'bad name' }));
    await assert.rejects(session.create({ ...request, model: 'different' }));
    await assert.rejects(session.create({ ...request, store: true }));
    await assert.rejects(session.create({ ...request, reasoning: { effort: 'high' } }));
    assert.equal(sent.length, 2);
});

check('session sideband events without lane identifiers are accepted before lane routing', async t => {
    const { session, finish, emit } = await fixture(t);
    const pending = session.create({ ...request, stream_id: 'main' });
    emit({ type: 'codex.response.metadata', headers: { marker: 'TEST metadata' } });
    emit({ type: 'responsesapi.websocket_timing', timing: { marker: 'TEST timing' } });
    emit({ type: 'codex.rate_limits', rate_limits: { marker: 'TEST limits' } });
    finish('main', 'resp_sideband');
    assert.equal((await pending).id, 'resp_sideband');
});

check('interleaved forks route provisional events and a failed fork leaves the source available', async t => {
    const { session, sent, finish, emit } = await fixture(t);
    const parent = session.create(request);
    finish(undefined, 'resp_parent');
    await parent;
    const events = [];
    const left = session.create({ ...request, previous_response_id: 'resp_parent', stream_id: 'left' }, e => events.push(e.delta));
    const right = session.create({ ...request, previous_response_id: 'resp_parent', stream_id: 'right' });
    await assert.rejects(session.create({ ...request, stream_id: 'left' }), { code: 'stream_busy' });
    emit({ type: 'response.output_text.delta', stream_id: 'left', delta: 'A' });
    emit({ type: 'error', stream_id: 'right', status: 400, error: { code: 'previous_response_not_found', message: 'private detail' } });
    await assert.rejects(right, error => error.code === 'previous_response_not_found' && !error.message.includes('private'));
    finish('left', 'resp_left');
    assert.equal((await left).id, 'resp_left');
    assert.deepEqual(events, ['A']);
    const again = session.create({ ...request, previous_response_id: 'resp_parent' });
    finish(undefined, 'resp_next');
    await again;
    assert.equal(sent.length, 4);
});

check('truncation, sign-out and deadline settle every outstanding response exactly once', async t => {
    for (const mode of ['sign-out', 'close', 'timeout', 'mismatch']) {
        const { session, socket, sent, tracked, released, emit } = await fixture(t, { timeoutMs: 50 });
        const pending = session.create(request);
        if (mode === 'sign-out') tracked.abort();
        if (mode === 'close') socket.emit('close');
        if (mode === 'mismatch') emit({ type: 'response.completed', stream_id: 'unknown', response: { id: 'resp_wrong' } });
        await assert.rejects(pending, error => error.remoteOutcome === 'unknown');
        await assert.rejects(session.create(request));
        assert.equal(sent.length, 1);
        session.close();
        assert.equal(released(), 1);
    }
});

check('a missing peer, missing model or sign-in failure makes no generation and exposes no token', async t => {
    await assert.rejects(fixture(t, { WebSocket: null }), { code: 'websocket_unavailable' });
    await assert.rejects(fixture(t, { model: 'not_listed' }));
    await assert.rejects(fixture(t, { accounts: { track: () => () => {}, models: async () => [{ id: model }],
        accessToken: async () => { throw Error('private token'); } } }), error => !String(error).includes('private token'));
});

check('verified sessions bind save and branch, never forward local identity and respect transport policy', async t => {
    await assert.rejects(fixture(t, { binding: undefined }), { code: 'invalid_binding' });
    await assert.rejects(fixture(t, { policy: 'http' }), { code: 'websocket_disabled' });
    const identity = { ...binding };
    const { session, sent, finish } = await fixture(t, { policy: 'verified-only', binding: identity });
    const first = session.create(request);
    finish(undefined, 'resp_a');
    await first;
    identity.saveId = 'other-save';
    for (const different of [undefined, identity, { ...binding, branchId: 'fork' }]) {
        await assert.rejects(session.create({ ...request, binding: different, previous_response_id: 'resp_a' }),
            { code: 'invalid_binding' });
    }
    assert.equal(sent.length, 1);
    const next = session.create({ ...request, previous_response_id: 'resp_a' });
    finish(undefined, 'resp_b');
    assert.equal((await next).id, 'resp_b');
    assert.equal(sent.length, 2);
    assert.equal(sent[1].previous_response_id, 'resp_a');
    assert.ok(sent.every(frame => !('binding' in frame) && !JSON.stringify(frame).includes(binding.saveId)));
});

check('verified socket sends tool output only for its own completed call', async t => {
    const { session, sent, finish } = await fixture(t, { policy: 'verified-only' });
    const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }];
    const initial = session.create({ ...request, tools });
    finish(undefined, 'resp_a', [{ type: 'function_call', id: 'fc_a', name: 'lookup', call_id: 'call_a', arguments: '{}' }]);
    await initial;
    const result = call_id => ({ binding, previous_response_id: 'resp_a', tools,
        input: [{ type: 'function_call_output', call_id, output: 'test' }] });
    await assert.rejects(session.create(result('wrong_call')));
    const follow = session.create(result('call_a'));
    if (sent.length === 2) finish(undefined, 'resp_b');
    await follow;
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].input, [{ type: 'function_call_output', call_id: 'call_a', output: 'test' }]);
});

check('one real socket continues an acknowledged response without disclosing save IDs or replaying the prefix', async t => {
    const load = path => import(pathToFileURL(join(installed, 'subscription-host', path)));
    const { WebSocket, WebSocketServer } = await load('vendor/ws/wrapper.mjs');
    const { openResponsesSession } = await load('index.mjs');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    t.after(() => {
        for (const client of server.clients) client.terminate();
        server.close();
    });
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    class LocalPeer extends WebSocket {
        constructor(url, options) {
            assert.equal(url, 'wss://api.openai.com/v1/responses');
            super('ws://127.0.0.1:' + server.address().port, options);
        }
    }
    const frames = [];
    let connections = 0;
    server.on('connection', client => {
        connections++;
        client.on('message', data => {
            const frame = JSON.parse(data.toString());
            frames.push(frame);
            client.send(JSON.stringify({ type: 'response.completed', stream_id: frame.stream_id,
                response: { id: 'resp_' + frames.length, status: 'completed', model, output: reply } }));
        });
    });
    const accounts = { track: () => () => {}, models: async () => [{ id: model }], accessToken: async () => 'fixture' };
    const session = await openResponsesSession({ accounts, model, accountId, binding, policy: 'verified-only',
        WebSocket: LocalPeer });
    try {
        const parent = await session.create({ ...request, stream_id: 'main' });
        await session.create({ binding, stream_id: 'main', previous_response_id: parent.id,
            input: [{ role: 'user', content: 'Next turn' }] });
        assert.equal(connections, 1);
        assert.equal(frames.length, 2);
        assert.equal(frames[1].previous_response_id, 'resp_1');
        assert.match(JSON.stringify(frames[1].input), /Next turn/);
        assert.doesNotMatch(JSON.stringify(frames[1]), /fixture-save|Fixture|branchId/);
    } finally {
        session.close();
    }
});

check('trusted continuation rejects duplicate function outputs before sending them', async t => {
    const { session, sent, finish } = await fixture(t);
    const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }];
    const initial = session.create({ ...request, tools });
    finish(undefined, 'resp_a', [{ type: 'function_call', id: 'fc_a', name: 'lookup', call_id: 'call_a', arguments: '{}' }]);
    await initial;
    const result = { type: 'function_call_output', call_id: 'call_a', output: 'ok' };
    const duplicate = session.create({ binding, previous_response_id: 'resp_a', tools, input: [result, result] });
    if (sent.length > 1) finish(undefined, 'resp_duplicate');
    await assert.rejects(duplicate);
    assert.equal(sent.length, 1);
});

check('unoffered, invalid and empty results never become socket predecessors', async t => {
    const tool = { type: 'function_call', id: 'fc_a', name: 'lookup', call_id: 'call_a', arguments: '{}' };
    for (const [output, field] of [
        [[tool], 'response.output.tool_call'],
        [[{ ...tool, arguments: 'invalid' }], 'response.output.function_call.arguments'],
        [[], 'response.output'],
        [[{ ...reply[0], status: 'incomplete' }], 'response.output.status'],
    ]) {
        const { session, sent, finish } = await fixture(t);
        const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }];
        const initial = session.create({ ...request, ...(output[0] === tool ? {} : { tools }) });
        finish(undefined, 'resp_a', output);
        await assert.rejects(initial, error => error.code === 'responses_protocol_error'
            && error.stage === 'response_output' && error.field === field
            && error.remoteOutcome === 'unknown' && error.message.includes(field));
        await assert.rejects(session.create({ binding, previous_response_id: 'resp_a', tools,
            input: [{ type: 'function_call_output', call_id: 'call_a', output: 'ok' }] }));
        assert.equal(sent.length, 1);
    }
});

check('custom calls with opaque item IDs work in full history and on the same connection', async t => {
    const tools = [{ type: 'custom', name: 'markup', format: { type: 'text' } }];
    const call = { type: 'custom_tool_call', id: 'ctc_42', call_id: 'call_markup', name: 'markup', input: 'A' };
    const result = { type: 'custom_tool_call_output', call_id: call.call_id, output: 'B' };
    const { session, sent, finish } = await fixture(t);
    const initial = session.create({ ...request, tools });
    finish(undefined, 'resp_a', [call]);
    const completed = await initial;
    completed.output[0].name = 'mutated';
    const follow = session.create({ binding, tools, previous_response_id: 'resp_a', input: [result] });
    if (sent.length === 2) finish(undefined, 'resp_b');
    await follow;
    assert.deepEqual(sent[1].input, [result]);
    const replay = session.create({ binding, tools, input: [...request.input, call, result] });
    if (sent.length === 3) finish(undefined, 'resp_c');
    await replay;
    assert.deepEqual(sent[2].input.slice(-2), [call, result]);
});

check('a trusted socket reports terminal faults without echoing provider text or making a retry', async t => {
    const { session, sent, emit } = await fixture(t);
    for (const [event, expected, description] of [
        [{ type: 'response.incomplete' }, 'response_incomplete', /incomplete/i],
        [{ type: 'response.cancelled' }, 'response_cancelled', /cancelled/i],
        [{ type: 'response.completed', response: { id: 'resp_err', status: 'completed', output: reply,
            error: { code: 'invalid_api_key', message: 'private_fixture' } } }, 'invalid_api_key', /reconnect/i],
        [{ type: 'response.completed', response: { id: 'resp_ref', status: 'completed', output: [
            { ...reply[0], content: [{ type: 'refusal', refusal: 'private_fixture' }] }] } }, 'response_refused', /declined/i],
    ]) {
        const pending = session.create(request);
        emit(event);
        await assert.rejects(pending, error => error.code === expected && description.test(error.message)
            && error.remoteOutcome === 'unsuccessful' && !String(error).includes('private_fixture'));
    }
    assert.equal(sent.length, 4);
});
check('classified output errors remain precise only for their affected turn', async t => {
    const { session, sent, emit } = await fixture(t);
    const affected = session.create({ ...request, stream_id: 'affected' });
    const sibling = session.create({ ...request, stream_id: 'sibling' });
    emit({ type: 'response.completed', stream_id: 'affected', response: {
        id: 'resp_classified', status: 'completed', model,
        output: [{ type: 'mcp_approval_request', id: 'mcp_sensitive', status: 'completed', server_label: 'TEST private server' }],
    } });
    await assert.rejects(affected, error => {
        assert.equal(error.code, 'unsupported_response_capability');
        assert.equal(error.stage, 'response_output');
        assert.equal(error.field, 'response.output.mcp_approval_request');
        assert.equal(error.remoteOutcome, 'unknown');
        assert.match(error.message, /response\.output\.mcp_approval_request/);
        assert.doesNotMatch(error.message, /TEST private server|mcp_sensitive/);
        return true;
    });
    await assert.rejects(sibling, error => {
        assert.equal(error.code, 'invalid_stream');
        assert.equal(error.remoteOutcome, 'unknown');
        assert.doesNotMatch(error.message, /TEST private server|mcp_sensitive/);
        return true;
    });
    assert.equal(sent.length, 2);
});

check('callback errors remain generic and never expose callback fields', async t => {
    const { session, sent, emit } = await fixture(t);
    const pending = session.create({ ...request, stream_id: 'callback' }, () => {
        throw Object.assign(new Error('TEST private callback detail'), { code: 'unsupported_response_capability', field: 'response.private' });
    });
    emit({ type: 'response.output_text.delta', stream_id: 'callback', delta: 'TEST callback payload' });
    await assert.rejects(pending, error => {
        assert.equal(error.code, 'invalid_stream');
        assert.equal(error.remoteOutcome, 'unknown');
        assert.doesNotMatch(error.message, /TEST private callback detail|unsupported_response_capability|response\.private|TEST callback payload/);
        return true;
    });
    assert.equal(sent.length, 1);
});

check('async callback rejection fails its active turn without exposing callback details', async t => {
    const { session, sent, emit } = await fixture(t);
    const pending = session.create({ ...request, stream_id: 'async_callback' }, () =>
        Promise.reject(Object.assign(new Error('TEST private async callback'), { code: 'unsupported_response_capability' })));
    emit({ type: 'response.output_text.delta', stream_id: 'async_callback', delta: 'TEST callback payload' });
    await assert.rejects(pending, error => {
        assert.equal(error.code, 'invalid_stream');
        assert.equal(error.remoteOutcome, 'unknown');
        assert.doesNotMatch(error.message, /TEST private async callback|unsupported_response_capability|TEST callback payload/);
        return true;
    });
    assert.equal(sent.length, 1);
});
