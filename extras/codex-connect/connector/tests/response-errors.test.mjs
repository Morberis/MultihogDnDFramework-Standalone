import test from 'node:test';
import assert from 'node:assert/strict';
import { safeProviderError, buildLocalResponsesProviderRequest, readCompletedProviderResponse } from '../integration/subscription-host/responses-protocol.mjs';

// ResponseError.code inventory from openai-node responses.ts (blob 4d666ce17cca).
const responseErrors = [
    'server_error',
    'rate_limit_exceeded',
    'invalid_prompt',
    'data_residency_mismatch',
    'bio_policy',
    'misalignment_policy_violation',
    'vector_store_timeout',
    'invalid_image',
    'invalid_image_format',
    'invalid_base64_image',
    'invalid_image_url',
    'image_too_large',
    'image_too_small',
    'image_parse_error',
    'image_content_policy_violation',
    'invalid_image_mode',
    'image_file_too_large',
    'unsupported_image_media_type',
    'empty_image_file',
    'failed_to_download_image',
    'image_file_not_found',
];

test('each published Responses failure has a safe, specific diagnostic', () => {
    const messages = new Set();
    for (const code of responseErrors) {
        const result = safeProviderError({ error: {
            code, message: 'private-test-content', param: 'private-test-content',
            misalignment: { details: 'private-test-content' },
        } });
        assert.equal(result.code, code);
        assert.ok(result.status >= 400 && result.status < 600);
        assert.doesNotMatch(JSON.stringify(result), /private-test-content/);
        assert.ok(result.message.length < 240);
        assert.ok(!messages.has(result.message), code);
        messages.add(result.message);
    }
});

test('unknown error names and raw provider fields stay private', () => {
    const fault = safeProviderError({ error: {
        code: 'private-test-content', message: 'private-test-content', param: 'tools[0].private-test-content',
    } }, 403);
    assert.equal(fault.status, 403);
    assert.equal(fault.code, undefined);
    assert.doesNotMatch(JSON.stringify(fault), /private-test-content/);
});

test('assistant history retains an explicit phase without letting a user supply one', () => {
    const makeRequest = (phase, role = 'assistant') => buildLocalResponsesProviderRequest({
        model: 'TEST_model', store: false, stream: true, input: [
            { role, type: 'message', phase, content: 'A synthetic update.' },
            { role: 'user', content: 'Proceed.' },
        ],
    }, {}, { requestBytes: 1024 * 1024 });
    for (const phase of [null, 'commentary', 'final_answer']) {
        assert.equal(makeRequest(phase).providerRequest.input[0].phase, phase);
    }
    assert.throws(() => makeRequest('commentary', 'user'));
    assert.throws(() => makeRequest('unknown'));
});

const readFixture = (events, toolDefinitions = new Map()) => readCompletedProviderResponse(
    new Response('stream', { headers: { 'Content-Type': 'text/event-stream' } }),
    {
        signal: new AbortController().signal,
        parseSse: () => events.map(event => JSON.stringify(event)),
        limits: { textBytes: 16384, jsonBytes: 16384 },
        model: 'TEST_model', toolDefinitions, priorIdentifiers: new Set(),
    },
);
const finish = item => ({ type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [item] } });

test('only an equivalent default namespace may be omitted between tool records', async () => {
    const definitions = new Map(['multihog', 'other'].map(namespace =>
        [namespace + '\u0000lookup', { type: 'function', name: 'lookup', namespace }]));
    const call = { id: 'fc_lookup', call_id: 'call_lookup', type: 'function_call', name: 'lookup', arguments: '{}', status: 'completed' };
    for (const type of ['response.output_item.added', 'response.output_item.done']) {
        const run = namespace => readFixture([
            { type, output_index: 0, item: { ...call, namespace } }, finish(call),
        ], definitions);
        assert.equal((await run('multihog')).response.output[0].name, 'lookup');
        await assert.rejects(run('other'), error => error.causeCode === 'field_mismatch');
    }
});

test('conflicting explicit citations fail even without separate annotation events', async () => {
    const message = url => ({
        type: 'message', id: 'msg_ref', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'Reference', ...(url ? { annotations: [
            { type: 'url_citation', url, title: 'Source', start_index: 0, end_index: 9 },
        ] } : {}) }],
    });
    const run = url => readFixture([
        { type: 'response.output_text.delta', item_id: 'msg_ref', content_index: 0, output_index: 0, delta: 'Reference' },
        { type: 'response.output_item.done', output_index: 0, item: message(url) },
        finish(message('https://example.com/one')),
    ]);
    await run(undefined);
    await run('https://example.com/one');
    await assert.rejects(run('https://example.com/two'), error => error.causeCode === 'field_mismatch');
});

test('tool calls require a call_id and preserve an optional separately reported item id', async () => {
    for (const type of ['function', 'custom']) {
        const definitions = new Map([['multihog\u0000lookup', { type, name: 'lookup', namespace: 'multihog' }]]);
        const call = {
            type: type === 'function' ? 'function_call' : 'custom_tool_call', call_id: 'call_lookup', name: 'lookup', caller: { type: 'direct' }, async: false,
            ...(type === 'function' ? { arguments: '{}' } : { input: 'test' }),
        };
        const added = { type: 'response.output_item.added', output_index: 0, item: call };
        const noItem = await readFixture([added, finish(call)], definitions);
        assert.equal(noItem.response.output[0].call_id, call.call_id);
        assert.equal(noItem.response.output[0].id, undefined);
        const identified = { ...added, item: { ...call, id: 'fc_lookup' } };
        const recovered = await readFixture([identified, finish(call)], definitions);
        assert.equal(recovered.response.output[0].id, 'fc_lookup');
        await assert.rejects(readFixture([identified, finish({ ...call, id: 'fc_other' })], definitions));
        await assert.rejects(readFixture([finish({ ...call, call_id: undefined })], definitions));
    }
});
