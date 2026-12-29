import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const installed = process.env.STCS_MULTIHOG_INSTALLED_ROOT;
const host = process.env.STCS_MULTIHOG_STOCK_ROOT;
const load = (root, file) => import(pathToFileURL(join(root, file)));

async function fixture(t, events, { peer, policy, onTelemetry } = {}) {
    const { setConfigFilePath } = await load(host, 'src/util.js');
    setConfigFilePath(join(host, 'default/config.yaml'));
    const { createProviderDispatcher } = await load(host, 'src/multihog/provider-dispatch.js');
    const { startSubscriptionResponsesListener } = await load(installed, 'subscription-host/index.mjs');
    const { SubscriptionTransport } = await load(installed, 'subscription-host/subscription-transport.mjs');
    const socket = createServer();
    await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = socket.address();
    await new Promise(resolve => socket.close(resolve));
    const key = 'TEST_local_adapter_key_with_more_than_32_bytes';
    const requests = [];
    const config = { port, key, user: 'TEST_dev', accountId: 'acct_1234567890abcdef1234567890abcdef',
        replayKey: 'TEST_distinct_replay_authentication_key_32_bytes' };
    const transport = new SubscriptionTransport(async (url, init) => {
        assert.equal(url, 'https://api.openai.com/v1/responses');
        assert.equal(init.headers.authorization, 'Bearer TEST_provider_only');
        assert.equal(new Headers(init.headers).has('x-stcs-transport'), false);
        requests.push(JSON.parse(init.body));
        if (typeof events === 'function') return events();
        return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
            { headers: { 'content-type': 'text/event-stream', 'x-ratelimit-remaining-requests': '9', 'x-ratelimit-reset-requests': '3s' } });
    }, { WebSocket: peer, policy });
    const listener = await startSubscriptionResponsesListener(config, {
        accounts: { models: async () => [{ id: 'TEST_model' }], accessToken: async () => 'TEST_provider_only' }, transport,
    }, { onTelemetry });
    t.after(() => listener.close());
    const endpoint = 'http://127.0.0.1:' + port + '/v1/responses';
    const dispatcher = createProviderDispatcher({
        logProviderTraffic: false,
        fetchImpl(url, init) {
            assert.equal(String(url), endpoint);
            return fetch(url, { ...init, redirect: 'error' });
        },
    });
    const run = (stream, tools = [], headers, persistedProfile, prompt = 'A synthetic request.') => dispatcher.dispatch({
        profile: persistedProfile ?? { provider: 'custom', config: { endpoint, apiFormat: 'responses',
            model: 'TEST_model', headers, max_tokens: 384, reasoning: { effort: 'medium' } } },
        secrets: { apiKey: key }, stream, tools,
        messages: [{ role: 'system', content: 'Answer briefly.' }, { role: 'user', content: prompt }],
    });
    return { run, requests, endpoint, key };
}

const completed = item => [
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_TEST', object: 'response', model: 'TEST_model',
        created_at: 1, status: 'completed', output: [item], usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } } },
];
const delta = { type: 'response.output_text.delta', item_id: 'msg_TEST', content_index: 0, output_index: 0, delta: 'Hello!' };
const finalStart = { type: 'response.output_item.added', output_index: 0, item: {
    type: 'message', id: delta.item_id, role: 'assistant', phase: 'final_answer', status: 'in_progress', content: [],
} };
const check = (name, fn) => test(name, { skip: !host || !installed, timeout: 20000 }, fn);

check('real MultiHog dispatch reads the assembled adapter once in both streaming and JSON mode', async t => {
    const { run, requests } = await fixture(t, [delta, ...completed({
        type: 'message', id: 'msg_TEST', status: 'completed', role: 'assistant',
        content: [{ type: 'output_text', text: 'Hello!' }],
    })]);
    for (const stream of [true, false]) {
        const result = await Array.fromAsync(run(stream));
        assert.equal(result.filter(e => e.type === 'delta').map(e => e.text).join(''), 'Hello!');
        assert.equal(result.filter(e => e.type === 'done').length, 1);
    }
    assert.equal(requests.length, 2);
    for (const request of requests) {
        assert.equal(request.stream, true);
        assert.equal(request.store, false);
        assert.equal(request.max_output_tokens, undefined);
        assert.match(JSON.stringify(request), /A synthetic request/);
        assert.doesNotMatch(JSON.stringify(request), /TEST_local|TEST_provider_only/);
    }
});

check('real host refuses an upstream disconnect before provider completion', async t => {
    const { run, requests } = await fixture(t, [delta]);
    const seen = [];
    await assert.rejects(async () => { for await (const event of run(true)) seen.push(event); });
    assert.equal(requests.length, 1);
    assert.ok(seen.every(e => e.type !== 'done'));
});

check('real host receives a single native tool request and the connector never executes it', async t => {
    const item = { type: 'function_call', id: 'fc_TEST', call_id: 'call_TEST', name: 'read_entry', arguments: '{}', status: 'completed' };
    const { run, requests } = await fixture(t, [
        { type: 'response.function_call_arguments.done', name: item.name, arguments: item.arguments, item_id: item.id, output_index: 0 },
        ...completed(item),
    ]);
    const tools = [{ type: 'function', function: { name: item.name, description: 'Read a fixture.',
        parameters: { type: 'object', properties: {}, additionalProperties: false } } }];
    const result = await Array.fromAsync(run(true, tools));
    const calls = result.filter(e => e.type === 'tool_call');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, item.name);
    assert.equal(requests.length, 1);
});

check('installed provider retains an actionable 429 without echoing account details', async t => {
    const { endpoint, key, requests } = await fixture(t, () => Response.json({
        error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'sensitive details' },
    }, { status: 429 }));
    const result = await fetch(endpoint, {
        method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({ model: 'TEST_model', input: [{ role: 'user', content: 'Fixture' }],
            reasoning: { effort: 'medium' }, store: false, stream: false }),
    });
    const body = await result.json();
    assert.equal(result.status, 429);
    assert.equal(body.error.code, 'subscription_sharing_usage_limit_exceeded');
    assert.doesNotMatch(JSON.stringify(body), /sensitive details/);
    assert.equal(requests.length, 1);
});

const messages = [delta, ...completed({ type: 'message', id: 'msg_TEST', status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text: 'Hello!' }] })];

function fakePeer(trace, behavior = 'success') {
    return class extends EventEmitter {
        constructor(url, options) {
            super();
            assert.equal(url, 'wss://api.openai.com/v1/responses');
            assert.equal(options.headers.Authorization, 'Bearer TEST_provider_only');
            trace.push('connect');
            queueMicrotask(() => this.emit(behavior === 'unavailable' ? 'error' : 'open'));
        }
        send(data, callback) {
            trace.push(JSON.parse(data));
            callback?.();
            queueMicrotask(() => {
                if (behavior === 'disconnect') return this.emit('close');
                for (const event of messages) this.emit('message', Buffer.from(JSON.stringify(event)), false);
            });
        }
        terminate() { this.emit('close'); }
    };
}

check('native default uses independent full WebSocket input even for identical text in two games', async t => {
    const trace = [];
    const { run, requests } = await fixture(t, messages, { peer: fakePeer(trace) });
    const result = await Promise.all([Array.fromAsync(run(true)), Array.fromAsync(run(false))]);
    for (const events of result) assert.equal(events.filter(e => e.type === 'done').length, 1);
    assert.equal(requests.length, 0);
    const frames = trace.filter(e => typeof e === 'object');
    assert.equal(frames.length, 2);
    for (const frame of frames) {
        assert.equal(frame.type, 'response.create');
        assert.equal(frame.previous_response_id, undefined);
        assert.equal(frame.store, false);
        assert.equal(frame.stream, undefined);
        assert.match(JSON.stringify(frame.input), /A synthetic request/);
    }
});

check('global policy and profile headers select all three modes without changing host code', async t => {
    const trace = [];
    const { run, requests } = await fixture(t, messages, { peer: fakePeer(trace), policy: 'http' });
    await Array.fromAsync(run(true));
    for (const policy of ['http', 'verified-only', 'prefer-websocket']) {
        await Array.fromAsync(run(false, [], { 'X-STCS-Transport': policy }));
    }
    await assert.rejects(Array.fromAsync(run(false, [], { 'X-STCS-Transport': 'typo' })));
    assert.equal(requests.length, 3);
    assert.equal(trace.filter(e => e === 'connect').length, 1);
    assert.ok(requests.every(r => r.previous_response_id === undefined));
});

check('only a pre-dispatch connection failure can fall back to one HTTP request', async t => {
    for (const behavior of ['unavailable', 'disconnect']) {
        const trace = [];
        const { run, requests } = await fixture(t, messages, { peer: fakePeer(trace, behavior) });
        if (behavior === 'unavailable') {
            await Array.fromAsync(run(true));
            assert.equal(requests.length, 1);
            assert.equal(trace.length, 1);
        } else {
            await assert.rejects(Array.fromAsync(run(true)));
            assert.equal(trace.length, 2);
            assert.equal(requests.length, 0);
        }
    }
});

check('the packaged WebSocket peer carries the native request and streamed result on loopback', async t => {
    const { WebSocket, WebSocketServer } = await load(installed, 'subscription-host/vendor/ws/wrapper.mjs');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    t.after(() => {
        for (const client of server.clients) client.terminate();
        server.close();
    });
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const target = 'ws://127.0.0.1:' + server.address().port;
    const heard = [];
    class LocalPeer extends WebSocket {
        constructor(url, options) {
            assert.equal(url, 'wss://api.openai.com/v1/responses');
            super(target, options);
        }
    }
    server.on('connection', (client, request) => client.on('message', bytes => {
        heard.push({ headers: request.headers, frame: JSON.parse(bytes.toString()) });
        for (const event of [delta, ...completed({
            type: 'message', id: 'msg_TEST', status: 'completed', role: 'assistant',
            content: [{ type: 'output_text', text: 'Hello!' }],
        })]) client.send(JSON.stringify(event));
    }));
    const { run, requests } = await fixture(t, [], { peer: LocalPeer });
    const actual = await Array.fromAsync(run(true, [], { 'X-STCS-Transport': 'prefer-websocket' }));
    assert.equal(requests.length, 0);
    assert.equal(heard.length, 1);
    assert.equal(heard[0].headers.authorization, 'Bearer TEST_provider_only');
    assert.equal(heard[0].headers['x-stcs-transport'], undefined);
    assert.equal(heard[0].frame.type, 'response.create');
    assert.equal(heard[0].frame.store, false);
    assert.equal(actual.filter(e => e.type === 'delta').map(e => e.text).join(''), 'Hello!');
    assert.equal(actual.filter(e => e.type === 'done').length, 1);
});

check('a saved custom profile retains its transport across a MultiHog repository reopen', async t => {
    const { mkdir, mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { randomUUID } = await import('node:crypto');
    const trace = [];
    const { run, requests, endpoint } = await fixture(t, messages, { peer: fakePeer(trace) });
    const { AppStateRepository } = await load(host, 'src/app-state/repository.js');
    const { LorebookRepository } = await load(host, 'src/lorebooks/repository.js');
    const { ChatStateRepository } = await load(host, 'src/chat-state/repository.js');
    const { MultihogRepository } = await load(host, 'src/multihog/repository.js');
    const root = await mkdtemp(join(tmpdir(), 'TEST__connector-profile-'));
    const directories = { root, chats: join(root, 'chats'), groupChats: join(root, 'group chats'),
        groups: join(root, 'groups'), worlds: join(root, 'worlds') };
    let app, lore, chats, repo;
    function open() {
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        repo = new MultihogRepository(root);
    }
    function close() {
        repo?.close(); repo = null;
        chats?.close(); chats = null;
        lore?.close(); lore = null;
        app?.close(); app = null;
    }
    try {
        for (const dir of Object.values(directories)) await mkdir(dir, { recursive: true });
        open();
        const saved = repo.saveGenerationProfile({ name: 'Fixture', provider: 'custom',
            config: { endpoint, model: 'TEST_model', apiFormat: 'responses', headers: { 'X-STCS-Transport': 'http' } },
            secretRefs: {}, expectedRevision: 0, mutationId: randomUUID() });
        repo.close();
        repo = new MultihogRepository(root);
        const profile = repo.listGenerationProfiles().find(row => row.id === saved.id);
        assert.deepEqual(profile.config.headers, { 'X-STCS-Transport': 'http' });
        await Array.fromAsync(run(false, [], undefined, profile));
        assert.equal(requests.length, 1);
        assert.equal(trace.length, 0);
        const { id, name, provider, config, secretRefs, revision } = profile;
        delete config.headers['X-STCS-Transport'];
        repo.saveGenerationProfile({ id, name, provider, config, secretRefs, expectedRevision: revision, mutationId: randomUUID() });
        const reset = repo.listGenerationProfiles().find(row => row.id === saved.id);
        await Array.fromAsync(run(false, [], undefined, reset));
        assert.equal(requests.length, 1);
        assert.equal(trace.filter(entry => entry === 'connect').length, 1);
    } finally {
        close();
        await rm(root, { recursive: true, force: true });
    }
});

check('documented search sources, page actions, text and image results survive the local bridge', async t => {
    const url = 'https://example.invalid/document';
    const action = { type: 'search', queries: ['fixture'], sources: [{ type: 'url', url }] };
    const results = [{ type: 'text_result', title: 'Fixture', url },
        { type: 'image_result', caption: null, image_url: url + '.png', source_website_url: url,
            thumbnail_url: null, image_width: 128, image_height: 128 }];
    const searches = [action, { type: 'open_page', url }, { type: 'find_in_page', url, pattern: 'test' }]
        .map((step, index) => ({ type: 'web_search_call', id: 'ws_' + index, status: 'completed', action: step,
            ...(index ? {} : { results }) }));
    const event = { type: 'response.completed', response: { id: 'resp_search', model: 'TEST_model',
        status: 'completed', output: [...searches, { type: 'message', id: 'msg_found', role: 'assistant',
            content: [{ type: 'output_text', text: 'Found it.' }] }] } };
    const { endpoint, key, requests } = await fixture(t, [{ ...delta, item_id: 'msg_found', output_index: 3, delta: 'Found it.' }, event]);
    const include = ['web_search_call.action.sources', 'web_search_call.results'];
    const ask = () => fetch(endpoint, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, 'X-STCS-Responses-Mode': 'advanced' },
        body: JSON.stringify({ model: 'TEST_model', stream: false, store: false, input: [{ role: 'user', content: 'Fixture' }],
            include, tools: [{ type: 'web_search' }] }) });
    const response = await ask();
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(requests[0].include, include);
    assert.deepEqual((await response.json()).output.slice(0, 3), searches);
    action.sources[0].url = 'file:///private';
    assert.equal((await ask()).status, 502);
});

check('connection and plan failures give useful, redacted instructions before any streaming text', async t => {
    for (const [expected, fault, hint] of [
        [401, () => Response.json({ error: { message: 'secret-fixture' } }, { status: 401 }), /sign in|reconnect/i],
        [429, () => Response.json({ error: { message: 'secret-fixture' } }, { status: 429 }), /wait|usage|limit/i],
        [504, () => { throw new DOMException('secret-fixture', 'TimeoutError'); }, /timed out|deadline/i],
        [502, () => { throw new TypeError('secret-fixture'); }, /connection|network/i],
    ]) {
        const { endpoint, key, requests } = await fixture(t, fault);
        const res = await fetch(endpoint, { method: 'POST', headers: { Authorization: 'Bearer ' + key,
            'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'TEST_model',
            input: [{ role: 'user', content: 'TEST private history' }], stream: true, store: false }) });
        const payload = await res.json();
        assert.equal(res.status, expected);
        assert.match(payload.error.message, hint);
        assert.doesNotMatch(JSON.stringify(payload), /TEST private history|secret-fixture|TEST_provider_only/);
        assert.equal(requests.length, 1);
    }
});

check('MultiHog sees a redacted provider failure after provisional text and never accepts the turn', async t => {
    const { run, requests } = await fixture(t, [finalStart, delta, { type: 'error', status: 429, error: {
        code: 'subscription_sharing_usage_limit_exceeded', message: 'secret-fixture', param: 'no private text' } }]);
    const received = [];
    await assert.rejects(async () => { for await (const event of run(true)) received.push(event); }, error => {
        assert.match(error.message, /usage|rate|limit/i);
        assert.doesNotMatch(error.message, /secret-fixture|no private text/);
        return true;
    });
    assert.equal(requests.length, 1);
    assert.equal(received.some(e => e.type === 'done'), false);
});

check('failed, cancelled, incomplete and refused terminal results are never accepted as replies', async t => {
    const badCompletion = { type: 'response.completed', response: {
        id: 'resp_error', status: 'completed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'secret-fixture' }, output: [] } };
    for (const [event, code] of [
        [{ type: 'response.cancelled' }, 'response_cancelled'],
        [{ type: 'response.incomplete' }, 'response_incomplete'],
        [{ type: 'response.completed', response: { id: 'resp_ref', status: 'completed', output: [{
            type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'secret-fixture' }] }] } }, 'response_refused'],
        [badCompletion, 'subscription_sharing_usage_limit_exceeded'],
    ]) {
        const { endpoint, key } = await fixture(t, [event]);
        const reply = await fetch(endpoint, { method: 'POST', headers: { Authorization: 'Bearer ' + key,
            'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'TEST_model',
            input: [{ role: 'user', content: 'Test' }], stream: false, store: false }) });
        const result = await reply.json();
        assert.equal(reply.ok, false);
        assert.equal(result.error.code, code);
        assert.equal(result.error.status, reply.status);
        assert.doesNotMatch(JSON.stringify(result), /secret-fixture/);
    }
});

check('reports actual transport and usage without sending request text to diagnostics', async t => {
    const seen = [];
    const { run } = await fixture(t, messages, { policy: 'http', onTelemetry: item => seen.push(item) });
    await Array.fromAsync(run(false));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].transport, 'http');
    assert.equal(seen[0].usage.total_tokens, 10);
    assert.equal(seen[0].limits.remainingRequests, 9);
    assert.doesNotMatch(JSON.stringify(seen), /TEST_provider_only|synthetic request|Hello!/);
});

check('two roles share a listener and model while retaining independent reasoning and inputs', async t => {
    const { generationProfileFor } = await load(host, 'src/multihog/generation-profile-selection.js');
    const { run, requests, endpoint } = await fixture(t, [delta, ...completed({
        type: 'message', id: 'msg_TEST', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'Hello!' }],
    })]);
    const profile = effort => ({ provider: 'custom', config: { endpoint, model: 'TEST_model', apiFormat: 'responses',
        headers: { 'X-STCS-Transport': 'http' }, reasoning: { effort } } });
    const snapshot = { profile: { ...profile('medium'), agentProfiles: { 'state-tracker': profile('high'), 'lorebook-agent': profile('low') } } };
    await Promise.all(['state-tracker', 'lorebook-agent'].map(async kind => {
        const result = await Array.fromAsync(run(false, [], undefined, generationProfileFor(snapshot, kind), kind));
        assert.equal(result.filter(e => e.type === 'done').length, 1);
    }));
    assert.equal(requests.length, 2);
    for (const [kind, effort] of [['state-tracker', 'high'], ['lorebook-agent', 'low']]) {
        const body = requests.find(r => JSON.stringify(r.input).includes(kind));
        assert.equal(body.reasoning.effort, effort);
        assert.equal(body.model, 'TEST_model');
        assert(!JSON.stringify(body.input).includes(kind === 'state-tracker' ? 'lorebook-agent' : 'state-tracker'));
    }
});

check('the host receives only the final answer across both native delivery modes', async t => {
    const makeMessage = (id, phase, text) => ({
        id, phase, type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [], logprobs: [] }],
    });
    const output = [
        makeMessage('msg_update', 'commentary', 'Interim update.'),
        makeMessage('msg_answer', 'final_answer', 'Final answer.'),
    ];
    const events = [
        { type: 'codex.response.metadata', headers: {} },
        ...output.flatMap((item, index) => [
            { type: 'response.output_item.added', output_index: index, item: { ...item, status: 'in_progress', content: [] } },
            { ...delta, item_id: item.id, output_index: index, delta: item.content[0].text },
            { type: 'response.output_text.done', item_id: item.id, output_index: index, content_index: 0, text: item.content[0].text },
            { type: 'response.output_item.done', output_index: index, item },
        ]),
        { type: 'responsesapi.websocket_timing' },
        { type: 'response.completed', response: { ...completed(output[1])[1].response, output } },
    ];
    const { run, requests } = await fixture(t, events);
    for (const stream of [true, false]) {
        const result = await Array.fromAsync(run(stream));
        assert.equal(result.filter(e => e.type === 'delta').map(e => e.text).join(''), 'Final answer.');
        assert.equal(result.filter(e => e.type === 'done').length, 1);
    }
    assert.equal(requests.length, 2);
});

check('a conflicting text completion cannot publish a successful host turn', async t => {
    const { run, requests } = await fixture(t, [
        delta,
        { type: 'response.output_text.done', item_id: delta.item_id, output_index: 0, content_index: 0, text: 'Conflicting content.' },
        ...completed({
            type: 'message', id: delta.item_id, status: 'completed', role: 'assistant',
            content: [{ type: 'output_text', text: delta.delta }],
        }),
    ]);
    const seen = [];
    await assert.rejects(async () => {
        for await (const event of run(true)) seen.push(event);
    }, error => {
        assert.doesNotMatch(error.message, /Conflicting content|Hello!|TEST_provider_only/);
        return true;
    });
    assert.ok(seen.every(event => event.type !== 'done' && event.type !== 'tool_call'));
    assert.equal(requests.length, 1);
});

check('diagnostics distinguish local checks, provider faults and mid-stream failures without echoing content', async t => {
    const reports = [];
    const { endpoint, key, requests } = await fixture(t, [
        finalStart, delta, { type: 'response.failed', response: { status: 'failed', error: {
            code: 'invalid_prompt', message: 'private-test-content', param: 'input.private-test-content',
        } } },
    ], { policy: 'http', onTelemetry: item => reports.push(item) });
    const request = { model: 'TEST_model', store: false, input: [{ role: 'user', content: 'private-test-content' }], stream: true };
    const post = (body, headers = {}) => fetch(endpoint, {
        method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...headers }, body,
    });
    for (const [stage, call] of [
        ['authentication', () => post('{}', { Authorization: 'Bearer invalid' })],
        ['request_headers', () => post('{}', { 'X-STCS-Transport': 'private-test-content' })],
        ['request_body', () => post('{')],
        ['request_validation', () => post('{}')],
        ['model_selection', () => post(JSON.stringify({ ...request, model: 'unavailable' }))],
    ]) {
        const response = await call();
        const { error } = await response.json();
        assert.equal(error.stage, stage);
        assert.equal(error.status, response.status);
        assert.ok(error.code);
        assert.doesNotMatch(JSON.stringify(error), /private-test-content|TEST_provider_only/);
    }
    assert.equal(requests.length, 0);
    const response = await post(JSON.stringify(request));
    assert.equal(response.headers.get('x-stcs-transport-used'), 'http');
    const stream = await response.text();
    assert.doesNotMatch(stream, /private-test-content|TEST_provider_only|response\.completed/);
    const line = stream.split('\n').find(part => part.includes('response.failed'));
    const { error } = JSON.parse(line.slice('data: '.length)).response;
    assert.equal(error.code, 'invalid_prompt');
    assert.ok(error.stage);
    assert.match(error.message, /invalid_prompt/);
    assert.equal(reports.at(-1).code, 'invalid_prompt');
    assert.doesNotMatch(JSON.stringify(reports), /private-test-content|TEST_provider_only/);
    assert.equal(requests.length, 1);
});

check('the transport header reflects the actual connection, including fallback before dispatch', async t => {
    for (const [behavior, transport] of [['success', 'websocket'], ['unavailable', 'http']]) {
        const trace = [];
        const { endpoint, key, requests } = await fixture(t, messages, { peer: fakePeer(trace, behavior) });
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'X-STCS-Transport': 'prefer-websocket' },
            body: JSON.stringify({ model: 'TEST_model', store: false, input: [{ role: 'user', content: 'Test' }], stream: false }),
        });
        assert.equal((await response.json()).status, 'completed');
        assert.equal(response.headers.get('x-stcs-transport-used'), transport);
        assert.equal(trace.filter(entry => typeof entry === 'object').length + requests.length, 1);
    }
});

check('a changed commentary phase cannot promote provisional text to a final answer', async t => {
    const { run, requests } = await fixture(t, [
        { type: 'response.output_item.added', output_index: 0, item: {
            type: 'message', id: 'msg_TEST', role: 'assistant', status: 'in_progress', phase: 'commentary', content: [],
        } },
        delta,
        ...completed({ type: 'message', id: 'msg_TEST', role: 'assistant', status: 'completed',
            phase: 'final_answer', content: [{ type: 'output_text', text: 'Hello!' }] }),
    ], { policy: 'http' });
    await assert.rejects(Array.fromAsync(run(false)), /phase/);
    assert.equal(requests.length, 1);
});

check('incomplete responses identify known reasons without quoting arbitrary provider details', async t => {
    for (const reason of ['max_output_tokens', 'content_filter', 'private-test-content']) {
        const { endpoint, key } = await fixture(t, [{ type: 'response.incomplete', response: {
            status: 'incomplete', incomplete_details: { reason },
        } }], { policy: 'http' });
        const response = await fetch(endpoint, {
            method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'TEST_model', store: false, input: [{ role: 'user', content: 'Test' }], stream: false }),
        });
        const { error } = await response.json();
        assert.equal(error.code, 'response_incomplete');
        assert.equal(error.cause, reason === 'private-test-content' ? 'incomplete' : reason);
        assert.doesNotMatch(JSON.stringify(error), /private-test-content/);
    }
});

check('late commentary is excluded from streamed and JSON answers, including plain deltas', async t => {
    const output = ['commentary', 'final_answer'].map((phase, index) => ({
        id: 'msg_late' + index, type: 'message', status: 'completed', role: 'assistant', phase,
        content: [{ type: 'output_text', text: index ? 'Final answer.' : 'Progress only.' }],
    }));
    for (const plain of [false, true]) {
        const { run } = await fixture(t, [
            ...output.flatMap((item, index) => [
                { type: 'response.output_text.delta', delta: item.content[0].text,
                    ...(!plain ? { item_id: item.id, output_index: index, content_index: 0 } : {}) },
                { type: 'response.output_item.done', output_index: index, item },
            ]),
            { type: 'response.completed', response: { id: 'resp_phase', status: 'completed', output } },
        ], { policy: 'http' });
        for (const stream of [true, false]) {
            const result = await Array.fromAsync(run(stream));
            assert.equal(result.filter(e => e.type === 'delta').map(e => e.text).join(''), 'Final answer.');
            assert.equal(result.filter(e => e.type === 'done').length, 1);
        }
    }
});

check('interleaved late commentary never duplicates already delivered final text', async t => {
    const final = { ...finalStart.item, status: 'completed', content: [{ type: 'output_text', text: 'AB' }] };
    const aside = { ...final, id: 'msg_progress', phase: 'commentary', content: [{ type: 'output_text', text: 'progress' }] };
    const { run } = await fixture(t, [
        finalStart, { ...delta, delta: 'A' },
        { ...delta, item_id: aside.id, output_index: 1, delta: 'progress' },
        { ...delta, delta: 'B' },
        { type: 'response.completed', response: { id: 'resp_mixed', status: 'completed', output: [final, aside] } },
    ], { policy: 'http' });
    for (const stream of [true, false]) {
        const result = await Array.fromAsync(run(stream));
        assert.equal(result.filter(e => e.type === 'delta').map(e => e.text).join(''), 'AB');
        assert.equal(result.filter(e => e.type === 'done').length, 1);
    }
});
