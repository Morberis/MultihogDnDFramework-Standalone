import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCustomSubscriptionHost } from '../integration/subscription-host/host.mjs';
import { safeProviderError, buildLocalResponsesProviderRequest } from '../integration/subscription-host/responses-protocol.mjs';

const accountId = 'acct_1234567890abcdef1234567890abcdef';
const localKey = 'TEST_local_adapter_key_with_more_than_32_bytes';
const replayKey = 'TEST_distinct_replay_authentication_key_32_bytes';
const testLimits = Object.freeze({
    requestBytes: 1024 * 1024,
    responseBytes: 1024 * 1024,
    frameBytes: 64 * 1024,
    textBytes: 64 * 1024,
    jsonBytes: 128 * 1024,
    deadlineMilliseconds: 5000,
    perAccountConcurrency: 2,
    processConcurrency: 4,
});

async function reserveLoopbackPort() {
    const server = createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    return port;
}

function terminalResponse(output, model = 'TEST_model') {
    return {
        id: 'resp_TEST',
        object: 'response',
        created_at: 1,
        model,
        status: 'completed',
        output,
        usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    };
}

function sseResponse(events, contentType = 'text/event-stream') {
    const encoded = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
    return new Response(encoded, { headers: { 'content-type': contentType } });
}

function announceAnswer(id, output_index = 0) {
    return { type: 'response.output_item.added', output_index, item: {
        id, role: 'assistant', type: 'message', phase: 'final_answer', status: 'in_progress', content: [],
    } };
}

function completedSseResponse(response, { sparseTerminal = false, deltaOverride } = {}) {
    const events = [];
    for (const [outputIndex, item] of response.output.entries()) {
        if (item.type === 'message') {
            if (deltaOverride !== undefined) events.push(announceAnswer(item.id, outputIndex));
            for (const [contentIndex, part] of item.content.entries()) {
                if (part.type === 'output_text') {
                    events.push({
                        type: 'response.output_text.delta',
                        item_id: item.id,
                        output_index: outputIndex,
                        content_index: contentIndex,
                        delta: typeof deltaOverride === 'string' ? deltaOverride : part.text,
                    });
                }
            }
        } else if (item.type === 'function_call') {
            events.push({
                type: 'response.function_call_arguments.delta',
                item_id: item.id,
                output_index: outputIndex,
                delta: item.arguments,
            });
            events.push({
                type: 'response.function_call_arguments.done',
                item_id: item.id,
                output_index: outputIndex,
                name: item.name,
                arguments: item.arguments,
            });
        }
        events.push({ type: 'response.output_item.done', output_index: outputIndex, item });
    }
    const terminal = sparseTerminal ? { ...response, output: [] } : response;
    events.push({ type: 'response.completed', response: terminal });
    return sseResponse(events);
}

function readLocalContinuityEnvelope(item) {
    const content = item.encrypted_content;
    const encoded = content.slice('stcs-mh1.'.length).split('.').at(0);
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
}

function parseLocalEventStream(text) {
    return text.split(/\n\n/).filter(Boolean).map(frame => {
        const data = frame.split(/\r?\n/).find(line => line.startsWith('data:'));
        if (!data) return null;
        const payload = data.slice(5).trimStart();
        if (payload === '[DONE]') return { type: '[DONE]' };
        try { return JSON.parse(payload); } catch { return null; }
    }).filter(Boolean);
}
function postChunked(port, body) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        const request = httpRequest({
            host: '127.0.0.1',
            port,
            path: '/v1/responses',
            method: 'POST',
            headers: {
                authorization: `Bearer ${localKey}`,
                'content-type': 'application/json',
                'transfer-encoding': 'chunked',
            },
        }, response => {
            response.on('data', chunk => chunks.push(chunk));
            response.once('end', () => resolve({
                status: response.statusCode,
                body: Buffer.concat(chunks).toString('utf8'),
            }));
        });
        request.once('error', reject);
        request.write(body.slice(0, 600_000));
        request.write(body.slice(600_000, 1_200_000));
        request.end(body.slice(1_200_000));
    });
}

async function* syntheticParser(body, { signal } = {}) {
    signal?.throwIfAborted();
    const text = await new Response(body).text();
    for (const frame of text.split(/\n\n/)) {
        const line = frame.split(/\r?\n/).find(value => value.startsWith('data:'));
        if (line) yield line.slice(5).trimStart();
    }
}

async function makeHost(t, { port, sendResponse, configOverrides = {}, parseSseImpl = syntheticParser, safeErrorImpl = error => ({ status: error?.status }) }) {
    const settings = {
        port,
        user: 'TEST_dev',
        accountId,
        key: localKey,
        replayKey,
        ...configOverrides,
    };
    const forwardedRequests = [];
    const openedContexts = [];
    const context = {
        accounts: {
            async models(id) {
                assert.equal(id, accountId);
                return [{ id: 'TEST_model', name: 'TEST Model', supported_reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'unknown'], default_reasoning_effort: 'medium', input_modalities: ['text', 'image', 'file', 'audio'], context_window: 128000 }];
            },
            async accessToken(id) {
                assert.equal(id, accountId);
                return 'TEST_provider_token';
            },
            track() { return () => {}; },
            async close() {},
        },
        store: { async close() {} },
    };
    const host = createCustomSubscriptionHost({
        getHostArgs: () => ({ listen: true, disableCsrf: false }),
        getDataRoot: () => 'C:/TEST/data',
        realpath: async value => `${value}/canonical`,
        platform: 'win32',
        installRoutes() {},
        requireCondition(condition, code, status) {
            if (!condition) throw Object.assign(new Error(code), { code, status });
        },
        storeIdentity: (root, user) => `${root}|${user}`,
        async openUserContext(storeKey, user) {
            openedContexts.push({ storeKey, user });
            return context;
        },
        localResponsesBridge: {
            getConfiguration: () => settings,
            limits: testLimits,
            parseSse: parseSseImpl,
            safeError: safeErrorImpl,
            async generate({ token, body, signal }) {
                assert.equal(token, 'TEST_provider_token');
                forwardedRequests.push(body);
                signal.throwIfAborted();
                return await sendResponse(body);
            },
        },
    });
    await host.init({});
    t.after(() => host.exit());
    return {
        baseUrl: `http://127.0.0.1:${port}`,
        forwardedRequests,
        openedContexts,
    };
}

function headers(key = localKey) {
    return {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
    };
}

function requestBody({ stream = true } = {}) {
    return {
        model: 'TEST_model',
        input: [
            { role: 'user', content: [{ type: 'input_text', text: 'TEST question' }] },
        ],
        instructions: 'TEST ordered instructions',
        reasoning: { effort: 'medium' },
        tools: [{ type: 'function', name: 'read_entry', description: 'TEST read', parameters: { type: 'object' } }],
        tool_choice: 'auto',
        text: { format: { type: 'json_schema', name: 'TEST_reply', strict: true, schema: { type: 'object' } } },
        store: false,
        stream,
        max_output_tokens: 2000,
        temperature: 0.3,
        top_p: 0.8,
    };
}

test('loopback Responses bridge forwards explicit native model and effort, then exposes a completed tool response', async t => {
    const port = await reserveLoopbackPort();
    const { baseUrl, forwardedRequests, openedContexts } = await makeHost(t, {
        port,
        sendResponse: async body => completedSseResponse(terminalResponse([
            { id: 'fc_generated', call_id: 'call_generated', type: 'function_call', namespace: 'multihog', name: 'read_entry', arguments: '{"id":"TEST_OTHER"}', status: 'completed' },
        ], body.model)),
    });

    const response = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(requestBody()),
    });

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const frames = parseLocalEventStream(await response.text());
    assert.deepEqual(frames.map(event => event.type), ['response.completed', '[DONE]']);
    const completed = frames.find(event => event.type === 'response.completed').response;
    assert.equal(completed.status, 'completed');
    assert.deepEqual(forwardedRequests[0].reasoning, { effort: 'medium' });
    assert.equal(forwardedRequests[0].stream, true);
    assert.equal(forwardedRequests[0].store, false);
    assert.equal(forwardedRequests[0].model, 'TEST_model');
    assert.equal(forwardedRequests[0].max_output_tokens, undefined);
    assert.equal(forwardedRequests[0].temperature, undefined);
    assert.equal(forwardedRequests[0].top_p, undefined);
    assert.deepEqual(forwardedRequests[0].include, ['reasoning.encrypted_content']);
    assert.equal(completed.output[0].type, 'reasoning');
    assert.match(completed.output[0].encrypted_content, /^stcs-mh1\./);
    assert.deepEqual(completed.output[1], {
        id: 'fc_generated',
        call_id: 'call_generated',
        type: 'function_call',
        name: 'read_entry',
        arguments: '{"id":"TEST_OTHER"}',
        status: 'completed',
    });
    assert.deepEqual(forwardedRequests[0].tools, [{
        type: 'namespace',
        name: 'multihog',
        description: 'Tools provided by this MultiHog task.',
        tools: [{ type: 'function', name: 'read_entry', description: 'TEST read', parameters: { type: 'object' }, strict: false }],
    }]);
    assert.deepEqual(openedContexts, [{ storeKey: 'C:/TEST/data/canonical|TEST_dev', user: 'TEST_dev' }]);
});

test('nonstream callers receive one completed Responses JSON object', async t => {
    const port = await reserveLoopbackPort();
    const responseObject = terminalResponse([
        { id: 'msg_TEST', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'TEST final answer', annotations: [] }] },
    ]);
    const { baseUrl } = await makeHost(t, {
        port,
        sendResponse: async () => completedSseResponse(responseObject),
    });

    const request = requestBody({ stream: false });
    delete request.tools;
    delete request.tool_choice;
    const response = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(request),
    });

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/json/);
    const result = await response.json();
    assert.equal(result.status, 'completed');
    assert.equal(result.output[0].content[0].text, 'TEST final answer');
    assert.equal(result.usage.total_tokens, 10);
});

test('completed sparse text terminals require ordered indexed readback; they never recover native calls', async t => {
    const port = await reserveLoopbackPort();
    const responseObject = terminalResponse([
        { id: 'msg_sparse', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'TEST sparse text', annotations: [] }] },
    ]);
    const { baseUrl } = await makeHost(t, {
        port,
        sendResponse: async () => completedSseResponse(responseObject, { sparseTerminal: true }),
    });
    const recovered = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(requestBody()),
    });
    assert.equal(recovered.status, 200);
    const recoveredEvents = parseLocalEventStream(await recovered.text());
    assert.deepEqual(recoveredEvents.map(event => event.type), ['response.output_text.delta', 'response.completed', '[DONE]']);
    const recoveredResponse = recoveredEvents.find(event => event.type === 'response.completed').response;
    assert.equal(recoveredResponse.output.some(item => item.type === 'message' && item.content[0].text === 'TEST sparse text'), true);

    const contradictoryPort = await reserveLoopbackPort();
    const contradictory = await makeHost(t, {
        port: contradictoryPort,
        sendResponse: async () => completedSseResponse(responseObject, {
            sparseTerminal: true,
            deltaOverride: 'TEST contradictory text',
        }),
    });
    const mismatch = await fetch(`${contradictory.baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(requestBody()),
    });
    assert.equal(mismatch.status, 200);
    const mismatchEvents = parseLocalEventStream(await mismatch.text());
    assert.equal(mismatchEvents.some(event => event.type === 'response.failed'), true);
    assert.equal(mismatchEvents.some(event => event.type === 'response.completed'), false);

    const callPort = await reserveLoopbackPort();
    const callResponse = terminalResponse([
        { id: 'fc_sparse', call_id: 'call_sparse', type: 'function_call', namespace: 'multihog', name: 'read_entry', arguments: '{"id":"TEST_ENTRY"}', status: 'completed' },
    ]);
    const sparseCall = await makeHost(t, {
        port: callPort,
        sendResponse: async () => completedSseResponse(callResponse, { sparseTerminal: true }),
    });
    const rejectedCall = await fetch(`${sparseCall.baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(requestBody()),
    });
    assert.equal(rejectedCall.status, 502);

    const terminalOnlyPort = await reserveLoopbackPort();
    const terminalOnly = await makeHost(t, {
        port: terminalOnlyPort,
        sendResponse: async () => sseResponse([{ type: 'response.completed', response: responseObject }]),
    });
    const unsubstantiatedTerminal = await fetch(`${terminalOnly.baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(requestBody()),
    });
    assert.equal(unsubstantiatedTerminal.status, 502);
});

test('a streamed native function cannot disappear into a text-action fallback', async t => {
    const port = await reserveLoopbackPort();
    const response = terminalResponse([
        { id: 'msg_action', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Action: read_entry ({"id":"TEST_ENTRY"})', annotations: [] }] },
    ]);
    let providerCalls = 0;
    const { baseUrl } = await makeHost(t, {
        port,
        async sendResponse(body) {
            providerCalls++;
            return sseResponse([
                {
                    type: 'response.output_item.added', output_index: 0,
                    item: { id: 'fc_hidden', call_id: 'call_hidden', type: 'function_call', namespace: 'multihog', name: 'read_entry', arguments: '', status: 'in_progress' },
                },
                announceAnswer('msg_action'),
                {
                    type: 'response.output_text.delta', item_id: 'msg_action', output_index: 0,
                    content_index: 0, delta: 'Action: read_entry ({"id":"TEST_ENTRY"})',
                },
                { type: 'response.output_item.done', output_index: 0, item: response.output[0] },
                { type: 'response.completed', response },
            ]);
        },
    });
    const result = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(requestBody()),
    });
    assert.equal(result.status, 200);
    assert.equal(providerCalls, 1);
    const events = parseLocalEventStream(await result.text());
    assert.equal(events.some(event => event.type === 'response.output_text.delta'), true);
    assert.equal(events.some(event => event.type === 'response.failed'), true);
    assert.equal(events.some(event => event.type === 'response.completed'), false);
});

test('response.metadata is ignored while unknown and post-terminal events remain invalid', {
    skip: !(process.env.STCS_MULTIHOG_STOCK_ROOT
        && (process.env.STCS_MULTIHOG_VENDOR_ROOT || process.env.ST_TEST_SUBSCRIPTION_ADAPTER_ROOT)),
}, async t => {
    const stockRoot = process.env.STCS_MULTIHOG_STOCK_ROOT;
    const vendorRoot = process.env.STCS_MULTIHOG_VENDOR_ROOT || process.env.ST_TEST_SUBSCRIPTION_ADAPTER_ROOT;
    const { parseSse } = await import(pathToFileURL(join(vendorRoot, 'src', 'stream.mjs')).href);
    const { decodeResponsesJsonPayload, responsesDecodedToChatCompletionJson } =
        await import(pathToFileURL(join(stockRoot, 'src', 'openai-responses-adapter.js')).href);
    const finalText = 'TEST response metadata stays out of content';
    const itemId = 'msg_metadata';
    const responseId = 'resp_metadata';

    function providerEvents(metadataType = 'response.metadata', metadataAfterTerminal = false) {
        const message = {
            id: itemId,
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: finalText, annotations: [] }],
        };
        const response = { ...terminalResponse([message]), id: responseId };
        const events = [
            { type: 'response.created', response: { id: responseId, status: 'in_progress' } },
            { type: 'response.in_progress', response: { id: responseId, status: 'in_progress' } },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: { id: itemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
            },
            {
                type: 'response.content_part.added',
                item_id: itemId,
                output_index: 0,
                content_index: 0,
                part: { type: 'output_text', text: '' },
            },
            { type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: 'TEST response ' },
            { type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: 'metadata ' },
            { type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: 'stays out of ' },
            { type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: 'content' },
            { type: metadataType, metadata: { marker: 'TEST metadata is not response content' } },
            { type: 'response.output_text.done', item_id: itemId, output_index: 0, content_index: 0, text: finalText },
            {
                type: 'response.content_part.done',
                item_id: itemId,
                output_index: 0,
                content_index: 0,
                part: { type: 'output_text', text: finalText },
            },
            { type: 'response.output_item.done', output_index: 0, item: message },
            { type: 'response.completed', response },
        ];
        if (metadataAfterTerminal) {
            events.push({ type: 'response.metadata', metadata: { marker: 'TEST post-terminal metadata' } });
        }
        return events;
    }

    function providerSse(events) {
        const response = new Response(Buffer.from(
            events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
            'utf8',
        ));
        assert.equal(response.headers.get('content-type'), null);
        return response;
    }

    async function sendFixture(events) {
        const port = await reserveLoopbackPort();
        await makeHost(t, {
            port,
            parseSseImpl: parseSse,
            sendResponse: async () => providerSse(events),
        });
        const request = requestBody({ stream: false });
        delete request.tools;
        delete request.tool_choice;
        const result = await fetch('http://127.0.0.1:' + port + '/v1/responses', {
            method: 'POST', headers: headers(), body: JSON.stringify(request),
        });
        return result;
    }

    const validResult = await sendFixture(providerEvents());
    assert.equal(validResult.status, 200);
    const returned = await validResult.json();
    assert.equal(returned.output.length, 1);
    assert.equal(returned.output[0].type, 'message');
    assert.equal(returned.output[0].content[0].text, finalText);

    const decoded = decodeResponsesJsonPayload(returned, { provider: 'custom', model: 'TEST_model' });
    const completion = responsesDecodedToChatCompletionJson(decoded, { model: 'TEST_model' });
    assert.equal(completion.choices[0].message.content, finalText);
    assert.equal(decoded.toolCalls.length, 0);
    assert.equal(completion.choices[0].message.tool_calls, undefined);

    const unknownResult = await sendFixture(providerEvents('response.metadata.updated'));
    assert.equal(unknownResult.status, 502);
    assert.equal((await unknownResult.text()).includes(finalText), false);

    const lateResult = await sendFixture(providerEvents('response.metadata', true));
    assert.equal(lateResult.status, 502);
    assert.equal((await lateResult.text()).includes(finalText), false);
});
test('production safeError still returns bounded 400 and 413 responses before account access', {
    skip: !(process.env.STCS_MULTIHOG_VENDOR_ROOT || process.env.ST_TEST_SUBSCRIPTION_ADAPTER_ROOT),
}, async t => {
    const vendorRoot = process.env.STCS_MULTIHOG_VENDOR_ROOT || process.env.ST_TEST_SUBSCRIPTION_ADAPTER_ROOT;
    const { safeError } = await import(pathToFileURL(join(vendorRoot, 'src', 'errors.mjs')).href);
    const port = await reserveLoopbackPort();
    let providerCalls = 0;
    const { baseUrl, openedContexts } = await makeHost(t, {
        port,
        safeErrorImpl: safeError,
        sendResponse: async () => { providerCalls++; return completedSseResponse(terminalResponse([{ id: 'msg', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'TEST' }] }])); },
    });

    const invalid = requestBody();
    invalid.previous_response_id = 'resp_TEST';
    const rejected = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(invalid),
    });
    assert.equal(rejected.status, 400);

    const oversizedBody = JSON.stringify({ ...requestBody(), padding: 'x'.repeat(testLimits.requestBytes) });
    const declaredTooLarge = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: oversizedBody,
    });
    assert.equal(declaredTooLarge.status, 413);

    const chunkedTooLarge = await postChunked(port, oversizedBody);
    assert.equal(chunkedTooLarge.status, 413);
    assert.equal(openedContexts.length, 0);
    assert.equal(providerCalls, 0);
});

test('signed reasoning continuity follows stock decoding and formatting, including the text-action fallback', {
    skip: !process.env.STCS_MULTIHOG_STOCK_ROOT,
}, async t => {
    const stockRoot = process.env.STCS_MULTIHOG_STOCK_ROOT;
    const stockAdapter = await import(pathToFileURL(join(stockRoot, 'src', 'openai-responses-adapter.js')).href);
    const { createResponsesStreamDecoder, formatResponsesInput } = stockAdapter;
    const port = await reserveLoopbackPort();
    let accessCount = 0;
    const requestBodies = [];
    const context = {
        accounts: {
            async models() { return [{ id: 'TEST_model' }]; },
            async accessToken() { accessCount++; return `TEST_provider_token_${accessCount}`; },
            track() { return () => {}; },
            async close() {},
        },
        store: { async close() {} },
    };
    const host = createCustomSubscriptionHost({
        getHostArgs: () => ({ listen: true, disableCsrf: false }),
        getDataRoot: () => 'C:/TEST/data',
        realpath: async value => `${value}/canonical`,
        platform: 'win32',
        installRoutes() {},
        requireCondition(condition, code, status) {
            if (!condition) throw Object.assign(new Error(code), { code, status });
        },
        storeIdentity: (root, user) => `${root}|${user}`,
        async openUserContext() { return context; },
        localResponsesBridge: {
            getConfiguration: () => ({ port, user: 'TEST_dev', accountId, key: localKey, replayKey }),
            limits: testLimits,
            parseSse: syntheticParser,
            safeError: error => ({ status: error?.status }),
            async generate({ token, body }) {
                requestBodies.push({ token, body });
                if (requestBodies.length === 1) {
                    return completedSseResponse(terminalResponse([
                        ...(body.include?.includes('reasoning.encrypted_content') ? [
                            { id: 'rs_native1', type: 'reasoning', status: 'completed', encrypted_content: 'TEST_native_reasoning_ciphertext_1' },
                        ] : []),
                        { id: 'msg_round1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'TEST native round text' }] },
                        { id: 'fc_round1', call_id: 'call_round1', type: 'function_call', namespace: 'multihog', name: 'read_entry', arguments: '{"id":"TEST_ENTRY"}', status: 'completed' },
                    ], body.model));
                }
                if (requestBodies.length === 2) {
                    return completedSseResponse(terminalResponse([
                        ...(body.include?.includes('reasoning.encrypted_content') ? [{
                            id: 'rs_native2', type: 'reasoning', status: 'completed',
                            encrypted_content: 'TEST_native_reasoning_ciphertext_2',
                            summary: [{ type: 'summary_text', text: 'TEST plaintext reasoning must not enter marker' }],
                        }] : []),
                        { id: 'msg_action', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Action: read_entry ({"id":"TEST_FALLBACK"})' }] },
                    ], body.model));
                }
                return completedSseResponse(terminalResponse([
                    { id: 'msg_final', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'TEST final' }] },
                ], body.model));
            },
        },
    });
    await host.init({});
    t.after(() => host.exit());

    const firstRequest = requestBody();
    const largePrefix = `TEST_LARGE_PREFIX_${'x'.repeat(20 * 1024)}`;
    firstRequest.input[0].content[0].text = largePrefix;
    const firstResponse = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(firstRequest),
    });
    assert.equal(firstResponse.status, 200);
    const firstEvents = parseLocalEventStream(await firstResponse.text());
    const firstResult = firstEvents.find(event => event.type === 'response.completed').response;
    const replayTag = firstResult.output[0];
    assert.equal(replayTag.type, 'reasoning');
    assert.match(replayTag.encrypted_content, /^stcs-mh1\./);
    const envelope = readLocalContinuityEnvelope(replayTag);
    assert.equal(envelope.prefix, undefined);
    assert.equal(envelope.calls, undefined);
    assert.equal(envelope.assistantText, undefined);
    assert.deepEqual(envelope.reasoningItems, [
        { type: 'reasoning', id: 'rs_native1', status: 'completed', summary: [], encrypted_content: 'TEST_native_reasoning_ciphertext_1' },
    ]);
    const encodedMarker = JSON.stringify(envelope);
    assert.equal(encodedMarker.includes(largePrefix), false);
    assert.equal(encodedMarker.includes('TEST native round text'), false);
    assert.equal(encodedMarker.includes('TEST_ENTRY'), false);
    assert.equal(encodedMarker.includes('TEST_provider_token_1'), false);
    assert.ok(Buffer.byteLength(replayTag.encrypted_content) < 2048);

    function decodeStockResponse(response) {
        const decoder = createResponsesStreamDecoder({ provider: 'custom', model: 'TEST_model' });
        const events = decoder.push('response.completed', { type: 'response.completed', response });
        decoder.finish();
        return {
            text: events.filter(event => event.type === 'delta').map(event => event.text).join(''),
            calls: events.filter(event => event.type === 'tool_call'),
            continuity: events.find(event => event.type === 'done')?.providerContinuity,
        };
    }

    const firstDecoded = decodeStockResponse(firstResult);
    assert.equal(firstDecoded.text, 'TEST native round text');
    assert.equal(firstDecoded.calls.length, 1);
    const messages = [
        { role: 'system', content: 'TEST ordered instructions' },
        { role: 'user', content: [{ type: 'input_text', text: largePrefix }] },
        {
            role: 'assistant',
            content: firstDecoded.text,
            providerContinuity: firstDecoded.continuity,
            tool_calls: firstDecoded.calls.map(call => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: call.arguments },
            })),
        },
        { role: 'tool', tool_call_id: 'call_round1', content: 'TEST row' },
    ];
    const formatted = formatResponsesInput(messages, { provider: 'custom', model: 'TEST_model' });
    assert.equal(formatted.instructions, 'TEST ordered instructions');
    assert.equal(formatted.input[1].type, 'reasoning');
    assert.equal(formatted.input[1].encrypted_content, replayTag.encrypted_content);
    const secondRequest = requestBody();
    secondRequest.input = formatted.input;
    secondRequest.instructions = formatted.instructions;
    const secondResponse = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(secondRequest),
    });
    assert.equal(secondResponse.status, 200, await secondResponse.clone().text());
    const secondEvents = parseLocalEventStream(await secondResponse.text());
    const secondResult = secondEvents.find(event => event.type === 'response.completed').response;
    assert.equal(secondResult.status, 'completed');
    const secondTag = secondResult.output[0];
    const secondEnvelope = readLocalContinuityEnvelope(secondTag);
    assert.equal(JSON.stringify(secondEnvelope).includes('TEST plaintext reasoning must not enter marker'), false);
    assert.deepEqual(secondEnvelope.reasoningItems[0].summary, []);

    const secondDecoded = decodeStockResponse(secondResult);
    assert.equal(secondDecoded.text, 'Action: read_entry ({"id":"TEST_FALLBACK"})');
    assert.equal(secondDecoded.calls.length, 0);
    assert.ok(secondDecoded.continuity);
    const fallbackCall = {
        id: 'call-1-0',
        type: 'function',
        function: { name: 'read_entry', arguments: '{"id":"TEST_FALLBACK"}' },
    };
    messages.push({
        role: 'assistant', content: secondDecoded.text, providerContinuity: secondDecoded.continuity,
        tool_calls: [fallbackCall],
    });
    messages.push({ role: 'tool', tool_call_id: 'call-1-0', content: 'TEST fallback row' });
    const formattedThird = formatResponsesInput(messages, { provider: 'custom', model: 'TEST_model' });
    const thirdRequest = requestBody();
    thirdRequest.input = formattedThird.input;
    thirdRequest.instructions = formattedThird.instructions;
    const changedFallbackArguments = structuredClone(thirdRequest);
    changedFallbackArguments.input.find(item => item.type === 'function_call' && item.call_id === 'call-1-0').arguments = '{"id":"TEST_CHANGED_ACTION"}';
    const badFallbackArguments = await fetch('http://127.0.0.1:' + port + '/v1/responses', {
        method: 'POST', headers: headers(), body: JSON.stringify(changedFallbackArguments),
    });
    assert.equal(badFallbackArguments.status, 400);
    assert.equal(requestBodies.length, 2);
    const changedFallbackName = structuredClone(thirdRequest);
    changedFallbackName.tools.push({ type: 'function', name: 'commit', parameters: { type: 'object' } });
    changedFallbackName.input.find(item => item.type === 'function_call' && item.call_id === 'call-1-0').name = 'commit';
    const badFallbackName = await fetch('http://127.0.0.1:' + port + '/v1/responses', {
        method: 'POST', headers: headers(), body: JSON.stringify(changedFallbackName),
    });
    assert.equal(badFallbackName.status, 400);
    assert.equal(requestBodies.length, 2);

    const thirdResponse = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(thirdRequest),
    });
    assert.equal(thirdResponse.status, 200, await thirdResponse.clone().text());
    const thirdEvents = parseLocalEventStream(await thirdResponse.text());
    assert.equal(thirdEvents.some(event => event.type === 'response.completed'), true);
    assert.equal(requestBodies.length, 3);
    assert.equal(accessCount, 3);
    assert.equal(requestBodies[0].token, 'TEST_provider_token_1');
    assert.equal(requestBodies[1].token, 'TEST_provider_token_2');
    assert.equal(requestBodies[2].token, 'TEST_provider_token_3');
    assert.deepEqual(requestBodies.map(({ body }) => body.include), [
        ['reasoning.encrypted_content'],
        ['reasoning.encrypted_content'],
        ['reasoning.encrypted_content'],
    ]);
    assert.deepEqual(requestBodies[2].body.input.filter(item => item.type === 'reasoning'), [
        { id: 'rs_native1', type: 'reasoning', status: 'completed', summary: [], encrypted_content: 'TEST_native_reasoning_ciphertext_1' },
        { id: 'rs_native2', type: 'reasoning', status: 'completed', summary: [], encrypted_content: 'TEST_native_reasoning_ciphertext_2' },
    ]);
    assert.deepEqual(requestBodies[2].body.input.slice(0, 3), [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: largePrefix }] },
        { id: 'rs_native1', type: 'reasoning', status: 'completed', summary: [], encrypted_content: 'TEST_native_reasoning_ciphertext_1' },
        { type: 'message', role: 'assistant', content: 'TEST native round text' },
    ]);
    assert.equal(JSON.stringify(requestBodies[2].body).includes('stcs-mh1.'), false);

    const tamperedRequest = structuredClone(thirdRequest);
    tamperedRequest.input.find(item => item.type === 'function_call').arguments = '{"id":"TEST_TAMPERED"}';
    const countBefore = requestBodies.length;
    const tampered = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(tamperedRequest),
    });
    assert.equal(tampered.status, 400);
    assert.equal(requestBodies.length, countBefore);
    assert.equal(accessCount, 3);
});

test('bad local credentials, unsupported Responses state, and incomplete upstream streams fail closed', async t => {
    const port = await reserveLoopbackPort();
    let sendCount = 0;
    const { baseUrl } = await makeHost(t, {
        port,
        sendResponse: async () => {
            sendCount++;
            return sseResponse([
                announceAnswer('msg_partial'),
                { type: 'response.output_text.delta', item_id: 'msg_partial', output_index: 0, content_index: 0,
                    delta: 'TEST uncommitted partial text' },
            ]);
        },
    });

    const unauthorized = await fetch(`${baseUrl}/v1/models`, { headers: headers('TEST_wrong_key') });
    assert.equal(unauthorized.status, 401);

    const unsupported = requestBody();
    unsupported.previous_response_id = 'resp_previous';
    const rejected = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(unsupported),
    });
    assert.equal(rejected.status, 400);
    assert.equal(sendCount, 0);

    const incomplete = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(requestBody()),
    });
    assert.equal(incomplete.status, 200);
    assert.equal(sendCount, 1);
    const incompleteEvents = parseLocalEventStream(await incomplete.text());
    assert.equal(incompleteEvents.some(event => event.type === 'response.output_text.delta' && event.delta === 'TEST uncommitted partial text'), true);
    assert.equal(incompleteEvents.some(event => event.type === 'response.failed'), true);
    assert.equal(incompleteEvents.some(event => event.type === 'response.completed'), false);
});

test('unconfigured local bridge leaves the existing subscription host available', async t => {
    const router = { get() {}, post() {} };
    let routeHostReady = false;
    const host = createCustomSubscriptionHost({
        getHostArgs: () => ({ listen: true, disableCsrf: false }),
        getDataRoot: () => 'C:/TEST/data',
        realpath: async value => `${value}/canonical`,
        platform: 'win32',
        installRoutes() { routeHostReady = true; },
        requireCondition(condition, code, status) {
            if (!condition) throw Object.assign(new Error(code), { code, status });
        },
        storeIdentity: (root, user) => `${root}|${user}`,
        async openUserContext() { return { accounts: { async close() {} }, store: { async close() {} } }; },
        localResponsesBridge: { getConfiguration: () => null },
    });
    await host.init(router);
    t.after(() => host.exit());
    assert.equal(routeHostReady, true);
});

test('safe provider error mapping preserves documented status and bounded fields without provider messages', () => {
    const limited = safeProviderError({ error: {
        code: 'subscription_sharing_usage_limit_exceeded',
        param: 'tools[0].type',
        message: 'TEST_SECRET upstream body text',
    } });
    assert.equal(limited.status, 429);
    assert.equal(limited.code, 'subscription_sharing_usage_limit_exceeded');
    assert.equal(limited.param, 'tools[0].type');
    assert.equal(limited.message.includes('TEST_SECRET'), false);

    const sensitive = safeProviderError({ error: { code: 'private_fixture', param: 'input.private_fixture' } }, 401);
    assert.doesNotMatch(JSON.stringify(sensitive), /private_fixture/);
    assert.match(sensitive.message, /reconnect/i);

    const directAdmission = safeProviderError({ detail: 'TEST_SECRET admission detail' }, 403);
    assert.equal(directAdmission.status, 403);
    assert.equal(directAdmission.code, undefined);
    assert.equal(directAdmission.message.includes('TEST_SECRET'), false);

    const unsafeParam = safeProviderError({ error: {
        code: 'subscription_sharing_unsupported_capability',
        param: 'TEST_SECRET parameter',
        message: 'TEST_SECRET upstream body text',
    } });
    assert.equal(unsafeParam.status, 400);
    assert.equal(unsafeParam.param, undefined);
    assert.equal(unsafeParam.message.includes('TEST_SECRET'), false);

    const mismatched = safeProviderError({ error: {
        code: 'subscription_sharing_usage_limit_exceeded',
        message: 'TEST_SECRET upstream body text',
    } }, 403);
    assert.equal(mismatched.status, 403);
    assert.equal(mismatched.code, 'subscription_sharing_usage_limit_exceeded');
    assert.equal(mismatched.message.includes('TEST_SECRET'), false);
});
test('provider HTTP errors return safe subscription status, code, and parameter', async t => {
    const port = await reserveLoopbackPort();
    const { baseUrl } = await makeHost(t, {
        port,
        sendResponse: async () => new Response(JSON.stringify({ error: {
            code: 'subscription_sharing_usage_limit_exceeded',
            param: 'tools[0].type',
            message: 'TEST_SECRET provider message',
        } }), { status: 429, headers: { 'content-type': 'application/json' } }),
    });
    const response = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(requestBody()),
    });
    const result = await response.json();
    assert.equal(response.status, 429);
    assert.equal(result.error.code, 'subscription_sharing_usage_limit_exceeded');
    assert.equal(result.error.param, 'tools[0].type');
    assert.equal(result.error.message.includes('TEST_SECRET'), false);
});
test('compatibility responses disclose unsupported native controls while strict mode rejects them before account access', async t => {
    const compatiblePort = await reserveLoopbackPort();
    const compatible = await makeHost(t, {
        port: compatiblePort,
        sendResponse: async () => completedSseResponse(terminalResponse([
            { id: 'msg_COMPAT', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'TEST compatible', annotations: [] }] },
        ])),
    });
    const compatibleResponse = await fetch(`${compatible.baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(requestBody()),
    });
    assert.equal(compatibleResponse.status, 200);
    assert.equal(compatibleResponse.headers.get('x-stcs-unsupported-fields'), 'max_output_tokens,temperature,top_p');

    const strictPort = await reserveLoopbackPort();
    let providerCalls = 0;
    const strict = await makeHost(t, {
        port: strictPort,
        async sendResponse() { providerCalls++; return completedSseResponse(terminalResponse([])); },
    });
    const strictResponse = await fetch(`${strict.baseUrl}/v1/responses`, {
        method: 'POST', headers: { ...headers(), 'x-stcs-responses-mode': 'strict' },
        body: JSON.stringify(requestBody()),
    });
    const error = await strictResponse.json();
    assert.equal(strictResponse.status, 400);
    assert.equal(error.error.code, 'unsupported_parameter');
    assert.equal(error.error.param, 'max_output_tokens');
    assert.equal(strict.openedContexts.length, 0);
    assert.equal(providerCalls, 0);
});
test('model discovery preserves only valid account model metadata supported by this route', async t => {
    const port = await reserveLoopbackPort();
    const { baseUrl } = await makeHost(t, {
        port,
        sendResponse: async () => completedSseResponse(terminalResponse([
            { id: 'msg_MODELS', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'TEST', annotations: [] }] },
        ])),
    });
    const response = await fetch(`${baseUrl}/v1/models`, { headers: headers() });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(result.data[0], {
        id: 'TEST_model', object: 'model', created: 0, owned_by: 'openai', name: 'TEST Model',
        supported_reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        default_reasoning_effort: 'medium', input_modalities: ['text', 'image', 'file'], context_window: 128000,
    });
});
test('advanced authenticated requests preserve validated direct input, tool, cache and reasoning controls', async t => {
    const port = await reserveLoopbackPort();
    const { baseUrl, forwardedRequests } = await makeHost(t, {
        port,
        sendResponse: async () => completedSseResponse(terminalResponse([
            { id: 'msg_ADVANCED', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'TEST advanced', annotations: [] }] },
        ])),
    });
    const request = requestBody();
    delete request.max_output_tokens;
    delete request.temperature;
    delete request.top_p;
    request.reasoning = { summary: 'detailed' };
    request.parallel_tool_calls = false;
    request.prompt_cache_key = 'TEST_cache_key';
    request.include = ['web_search_call.results'];
    request.tools = [
        { type: 'web_search', search_context_size: 'low' },
        { type: 'namespace', name: 'catalog', description: 'TEST catalog tools', tools: [
            { type: 'function', name: 'lookup', parameters: { type: 'object' } },
            { type: 'custom', name: 'format', format: { type: 'text' } },
        ] },
    ];
    request.input = [
        { role: 'user', content: [
            { type: 'input_text', text: 'TEST inspect these' },
            { type: 'input_image', image_url: 'https://example.invalid/TEST-image.png', detail: 'low' },
            { type: 'input_file', file_url: 'https://example.invalid/TEST-document.pdf' },
        ] },
        { type: 'additional_tools', role: 'developer', tools: [
            { type: 'function', name: 'next_lookup', parameters: { type: 'object' }, strict: false },
        ] },
    ];
    const response = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST', headers: { ...headers(), 'x-stcs-responses-mode': 'advanced' },
        body: JSON.stringify(request),
    });
    assert.equal(response.status, 200, await response.text());
    const providerRequest = forwardedRequests[0];
    assert.deepEqual(providerRequest.reasoning, { summary: 'detailed' });
    assert.equal(providerRequest.stream, true);
    assert.equal(providerRequest.store, false);
    assert.equal(providerRequest.prompt_cache_key, 'TEST_cache_key');
    assert.equal(providerRequest.parallel_tool_calls, false);
    assert.deepEqual(providerRequest.include, ['web_search_call.results']);
    assert.deepEqual(providerRequest.tools, [
        { type: 'web_search', search_context_size: 'low' },
        { type: 'namespace', name: 'catalog', description: 'TEST catalog tools', tools: [
            { type: 'function', name: 'lookup', parameters: { type: 'object' }, strict: false },
            { type: 'custom', name: 'format', format: { type: 'text' } },
        ] },
    ]);
    assert.deepEqual(providerRequest.input[0].content, request.input[0].content);
    assert.deepEqual(providerRequest.input[1], request.input[1]);

    const noReplay = buildLocalResponsesProviderRequest({
        model: 'TEST_model',
        input: [{ role: 'user', content: 'TEST no tool continuity' }],
        reasoning: { summary: 'concise' }, store: false, stream: true,
    }, {}, testLimits, 'advanced');
    assert.deepEqual(noReplay.providerRequest.reasoning, { summary: 'concise' });
});

test('documented rate-limit sideband is ignored before response event routing', async t => {
    const port = await reserveLoopbackPort();
    const responseObject = terminalResponse([
        { id: 'msg_sideband', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'TEST sideband-safe reply', annotations: [] }] },
    ]);
    const { baseUrl } = await makeHost(t, {
        port,
        sendResponse: async () => sseResponse([
            { type: 'codex.response.metadata', headers: { marker: 'TEST metadata only' } },
            { type: 'responsesapi.websocket_timing', timing: { marker: 'TEST timing only' } },
            { type: 'codex.rate_limits', rate_limits: { marker: 'TEST metadata only' } },
            ...[
                { type: 'response.output_text.delta', item_id: 'msg_sideband', output_index: 0, content_index: 0, delta: 'TEST sideband-safe reply' },
                { type: 'response.output_item.done', output_index: 0, item: responseObject.output[0] },
                { type: 'response.completed', response: responseObject },
            ],
        ]),
    });
    const response = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(requestBody({ stream: false })),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).output.find(item => item.type === 'message').content[0].text, 'TEST sideband-safe reply');

    const latePort = await reserveLoopbackPort();
    const late = await makeHost(t, {
        port: latePort,
        sendResponse: async () => sseResponse([
            { type: 'response.output_text.delta', item_id: 'msg_sideband', output_index: 0, content_index: 0, delta: 'TEST sideband-safe reply' },
            { type: 'response.output_item.done', output_index: 0, item: responseObject.output[0] },
            { type: 'response.completed', response: responseObject },
            { type: 'codex.rate_limits', rate_limits: { marker: 'TEST too late' } },
        ]),
    });
    const lateResponse = await fetch(`${late.baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(requestBody({ stream: false })),
    });
    assert.equal(lateResponse.status, 502);
});

test('announced function and custom tool calls retain type and authorization through completion', async t => {
    async function sendToolFixture(tool, events, { advanced = false } = {}) {
        const port = await reserveLoopbackPort();
        const responseObject = terminalResponse([tool]);
        const { baseUrl } = await makeHost(t, {
            port,
            sendResponse: async () => sseResponse([
                { type: 'response.output_item.added', output_index: 0, item: { ...tool, status: 'in_progress', ...(tool.type === 'function_call' ? { arguments: '' } : { input: '' }) } },
                ...events,
                { type: 'response.output_item.done', output_index: 0, item: tool },
                { type: 'response.completed', response: responseObject },
            ]),
        });
        const body = requestBody({ stream: false });
        if (advanced) {
            body.tools = [{ type: 'custom', name: 'markup', format: { type: 'text' } }];
            delete body.max_output_tokens;
            delete body.temperature;
            delete body.top_p;
        }
        const response = await fetch(`${baseUrl}/v1/responses`, {
            method: 'POST',
            headers: { ...headers(), ...(advanced ? { 'x-stcs-responses-mode': 'advanced' } : {}) },
            body: JSON.stringify(body),
        });
        return { response, responseObject };
    }

    const functionCall = {
        id: 'fc_announced', call_id: 'call_announced', type: 'function_call', namespace: 'multihog',
        name: 'read_entry', arguments: '{"id":"TEST_ENTRY"}', status: 'completed',
    };
    const functionResult = await sendToolFixture(functionCall, [
        { type: 'response.function_call_arguments.delta', item_id: functionCall.id, delta: functionCall.arguments },
        { type: 'response.function_call_arguments.done', item_id: functionCall.id, arguments: functionCall.arguments },
    ]);
    assert.equal(functionResult.response.status, 200);
    assert.equal((await functionResult.response.json()).output.some(item => item.type === 'function_call'), true);

    const customCall = {
        id: 'ctc_announced', call_id: 'call_custom_announced', type: 'custom_tool_call', namespace: 'multihog',
        name: 'markup', input: 'TEST custom input', status: 'completed',
    };
    const customResult = await sendToolFixture(customCall, [
        { type: 'response.custom_tool_call_input.delta', item_id: customCall.id, delta: customCall.input },
        { type: 'response.custom_tool_call_input.done', item_id: customCall.id, input: customCall.input },
    ], { advanced: true });
    assert.equal(customResult.response.status, 200);
    assert.equal((await customResult.response.json()).output.some(item => item.type === 'custom_tool_call'), true);

    const unauthorized = { ...functionCall, id: 'fc_unoffered', call_id: 'call_unoffered', name: 'unoffered_tool' };
    const rejected = await sendToolFixture(unauthorized, []);
    assert.equal(rejected.response.status, 502);
    assert.doesNotMatch(await rejected.response.text(), /TEST_ENTRY|unoffered_tool/);
});

test('message phase is preserved and commentary text is withheld from streamed deltas', async t => {
    const port = await reserveLoopbackPort();
    const commentary = {
        id: 'msg_commentary', type: 'message', role: 'assistant', status: 'completed', phase: 'commentary',
        content: [{ type: 'output_text', text: 'TEST private commentary', annotations: [], logprobs: [] }],
    };
    const finalAnswer = {
        id: 'msg_final', type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer',
        content: [{ type: 'output_text', text: 'TEST final answer', annotations: [], logprobs: [] }],
    };
    const responseObject = terminalResponse([commentary, finalAnswer]);
    const { baseUrl } = await makeHost(t, {
        port,
        sendResponse: async () => sseResponse([
            { type: 'response.output_item.added', output_index: 0, item: { ...commentary, content: [], status: 'in_progress' } },
            { type: 'response.output_text.delta', item_id: commentary.id, output_index: 0, content_index: 0, delta: 'TEST private commentary' },
            { type: 'response.output_item.done', output_index: 0, item: commentary },
            { type: 'response.output_item.added', output_index: 1, item: { ...finalAnswer, content: [], status: 'in_progress' } },
            { type: 'response.output_text.delta', item_id: finalAnswer.id, output_index: 1, content_index: 0, delta: 'TEST final answer' },
            { type: 'response.output_item.done', output_index: 1, item: finalAnswer },
            { type: 'response.completed', response: responseObject },
        ]),
    });
    const advancedBody = requestBody();
    delete advancedBody.max_output_tokens;
    delete advancedBody.temperature;
    delete advancedBody.top_p;
    const response = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST', headers: { ...headers(), 'x-stcs-responses-mode': 'advanced' }, body: JSON.stringify(advancedBody),
    });
    assert.equal(response.status, 200, response.status === 200 ? undefined : await response.text());
    const events = parseLocalEventStream(await response.text());
    assert.deepEqual(events.filter(event => event.type === 'response.output_text.delta').map(event => event.delta), ['TEST final answer']);
    const messages = events.find(event => event.type === 'response.completed').response.output.filter(item => item.type === 'message');
    assert.deepEqual(messages.map(message => message.phase), ['commentary', 'final_answer']);
    assert.deepEqual(messages.map(message => message.content[0].text), ['TEST private commentary', 'TEST final answer']);
    const compatResponse = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(requestBody()),
    });
    assert.equal(compatResponse.status, 200);
    const compatEvents = parseLocalEventStream(await compatResponse.text());
    assert.deepEqual(compatEvents.filter(event => event.type === 'response.output_text.delta').map(event => event.delta), ['TEST final answer']);
    const compatMessages = compatEvents.find(event => event.type === 'response.completed').response.output.filter(item => item.type === 'message');
    assert.deepEqual(compatMessages.map(message => message.phase), ['final_answer']);
    assert.deepEqual(compatMessages.map(message => message.content[0].text), ['TEST final answer']);
});

test('output_text.done and content_part.done must agree with the completed message', async t => {
    async function sendDoneFixture({ wrongText = false, wrongPart = false } = {}) {
        const port = await reserveLoopbackPort();
        const item = {
            id: 'msg_done_check', type: 'message', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: 'TEST accepted terminal', annotations: [] }],
        };
        const responseObject = terminalResponse([item]);
        const { baseUrl } = await makeHost(t, {
            port,
            sendResponse: async () => sseResponse([
                { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
                { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'TEST accepted terminal' },
                { type: 'response.output_text.done', item_id: item.id, output_index: 0, content_index: 0,
                    text: wrongText ? 'TEST contradictory terminal text' : 'TEST accepted terminal' },
                { type: 'response.content_part.done', item_id: item.id, output_index: 0, content_index: 0,
                    part: { type: 'output_text', text: wrongPart ? 'TEST contradictory part text' : 'TEST accepted terminal', annotations: [] } },
                { type: 'response.output_item.done', output_index: 0, item },
                { type: 'response.completed', response: responseObject },
            ]),
        });
        return fetch(`${baseUrl}/v1/responses`, {
            method: 'POST', headers: headers(), body: JSON.stringify(requestBody({ stream: false })),
        });
    }
    const valid = await sendDoneFixture();
    assert.equal(valid.status, 200);
    for (const contradiction of [{ wrongText: true }, { wrongPart: true }]) {
        const invalid = await sendDoneFixture(contradiction);
        assert.equal(invalid.status, 502);
        const failure = await invalid.json();
        assert.equal(failure.error.code, 'responses_protocol_error');
        assert.equal(failure.error.stage, 'response_terminal');
        assert.match(failure.error.message, /response\.(?:output_text\.done\.text|content_part\.done\.part)/);
        assert.doesNotMatch(JSON.stringify(failure), /TEST accepted terminal|contradictory part text|contradictory terminal text/);
    }
});

test('citation variants and passive context metadata coexist with usable text', async t => {
    const port = await reserveLoopbackPort();
    const annotations = [
        { type: 'url_citation', url: 'https://example.test/source', title: 'TEST Web', start_index: 0, end_index: 4 },
        { type: 'file_citation', file_id: 'file_TEST', filename: 'TEST-source.txt', index: 0 },
        { type: 'file_path', file_id: 'file_TEST', index: 1 },
        { type: 'container_file_citation', container_id: 'cntr_TEST', file_id: 'file_TEST', filename: 'TEST-output.txt', start_index: 1, end_index: 4 },
    ];
    const item = { id: 'msg_citations', type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'TEST cited', annotations, logprobs: [] }] };
    const responseObject = terminalResponse([
        { type: 'current_time_reminder', id: 'time_TEST', status: 'completed', value: 'TEST passive' },
        { type: 'reasoning_deadline', id: 'deadline_TEST', status: 'completed', deadline: 1 },
        { type: 'configuration_update', id: 'config_TEST', status: 'completed', configuration: { marker: 'TEST passive' } },
        item,
    ]);
    const { baseUrl } = await makeHost(t, {
        port,
        sendResponse: async () => sseResponse([
            { type: 'response.output_text.delta', item_id: item.id, output_index: 3, content_index: 0, delta: 'TEST cited' },
            { type: 'response.output_text.done', item_id: item.id, output_index: 3, content_index: 0, text: 'TEST cited' },
            { type: 'response.output_item.done', output_index: 3, item },
            { type: 'response.completed', response: responseObject },
        ]),
    });
    const request = requestBody({ stream: false });
    delete request.tools;
    delete request.tool_choice;
    const response = await fetch(`${baseUrl}/v1/responses`, { method: 'POST', headers: headers(), body: JSON.stringify(request) });
    assert.equal(response.status, 200);
    const output = (await response.json()).output;
    assert.equal(output.length, 1);
    assert.equal(output[0].content[0].text, 'TEST cited');
    assert.deepEqual(output[0].content[0].annotations, annotations);
    assert.deepEqual(output[0].content[0].logprobs, []);
});

test('unrequested MCP approval actions fail with a bounded capability diagnostic', async t => {
    const port = await reserveLoopbackPort();
    const responseObject = terminalResponse([
        { type: 'mcp_approval_request', id: 'mcp_TEST', status: 'completed', server_label: 'TEST private label' },
        { id: 'msg_mcp', type: 'message', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: 'TEST safe answer', annotations: [] }] },
    ]);
    const { baseUrl } = await makeHost(t, {
        port,
        sendResponse: async () => completedSseResponse(responseObject),
    });
    const request = requestBody({ stream: false });
    delete request.tools;
    delete request.tool_choice;
    const response = await fetch(`${baseUrl}/v1/responses`, { method: 'POST', headers: headers(), body: JSON.stringify(request) });
    assert.equal(response.status, 502);
    const failure = await response.json();
    assert.equal(failure.error.code, 'unsupported_response_capability');
    assert.equal(failure.error.stage, 'response_output');
    assert.match(failure.error.message, /response\.output\.mcp_approval_request/);
    assert.doesNotMatch(JSON.stringify(failure), /TEST private label|TEST safe answer/);
});

test('an unclassified fragment is never released when the stream breaks', async t => {
    const port = await reserveLoopbackPort();
    const { baseUrl } = await makeHost(t, {
        port,
        sendResponse: async () => sseResponse([
            { type: 'response.output_text.delta', delta: 'TEST uncommitted partial text' },
        ]),
    });
    const result = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(), body: JSON.stringify(requestBody()),
    });
    assert.equal(result.status, 502);
    const body = await result.json();
    assert.equal(body.error.code, 'missing_terminal');
    assert.doesNotMatch(JSON.stringify(body), /TEST uncommitted partial text/);
});

test('authenticated generation timeout is configurable, bounded, and never forwarded in model input', async t => {
    const port = await reserveLoopbackPort();
    const { baseUrl, forwardedRequests } = await makeHost(t, {
        port, sendResponse: async body => completedSseResponse(terminalResponse([
            { id: 'msg_a', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] },
        ], body.model)),
    });
    for (const value of ['540', '421', '0', '1.5', '1801', '540, 1', 'invalid']) {
        const res = await fetch(baseUrl + '/v1/responses', {
            method: 'POST', headers: { ...headers(), 'X-STCS-Timeout-Seconds': value },
            body: JSON.stringify(requestBody()),
        });
        await res.text();
        const valid = ['540', '421'].includes(value);
        assert.equal(res.status, valid ? 200 : 400);
        if (valid) assert.equal(res.headers.get('x-stcs-timeout-seconds'), value);
    }
    assert.equal(forwardedRequests.length, 2);
    assert.ok(forwardedRequests.every(body => !JSON.stringify(body).includes('timeout')));
});
