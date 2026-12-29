import assert from 'node:assert/strict';
import test from 'node:test';

import { createVoyageClient } from '../src/service/voyage/api.mjs';

test('rerank sends its documented options to Voyage and preserves the native response', async () => {
    const controller = new AbortController();
    const calls = [];
    const responseBody = {
        object: 'list',
        data: [{ index: 1, relevance_score: 0.91, document: 'A synthetic matching passage.' }],
        model: 'rerank-2.5',
        usage: { total_tokens: 12 },
    };
    const client = createVoyageClient('synthetic-key-only', {
        request: async (url, options) => {
            calls.push({ url, options });
            return { ok: true, status: 200, async json() { return responseBody; } };
        },
    });

    const result = await client.rerank({
        query: 'Synthetic query',
        documents: ['A non-matching passage.', 'A synthetic matching passage.'],
        model: 'rerank-2.5',
        top_k: 1,
        return_documents: true,
        truncation: false,
    }, { signal: controller.signal });

    assert.deepEqual(result, responseBody);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.voyageai.com/v1/rerank');
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer synthetic-key-only');
    assert.deepEqual(JSON.parse(calls[0].options.body), {
        query: 'Synthetic query',
        documents: ['A non-matching passage.', 'A synthetic matching passage.'],
        model: 'rerank-2.5',
        top_k: 1,
        return_documents: true,
        truncation: false,
    });
    assert.equal(calls[0].options.signal.aborted, false);
});

test('text embeddings preserve model, retrieval, truncation, dimension and encoding options', async () => {
    const calls = [];
    const responseBody = { object: 'list', data: [{ object: 'embedding', embedding: [0.25, -0.5], index: 0 }], model: 'voyage-4', usage: { total_tokens: 3 } };
    const client = createVoyageClient('synthetic-key-only', {
        request: async (url, options) => {
            calls.push({ url, options });
            return { ok: true, status: 200, async json() { return responseBody; } };
        },
    });

    const result = await client.embeddings({
        input: ['Synthetic document'], model: 'voyage-4', input_type: 'document',
        truncation: false, output_dimension: 512, output_dtype: 'int8', encoding_format: 'base64',
    });

    assert.deepEqual(result, responseBody);
    assert.equal(calls[0].url, 'https://api.voyageai.com/v1/embeddings');
    assert.deepEqual(JSON.parse(calls[0].options.body), {
        input: ['Synthetic document'], model: 'voyage-4', input_type: 'document',
        truncation: false, output_dimension: 512, output_dtype: 'int8', encoding_format: 'base64',
    });
});

test('contextualized embeddings preserve grouped chunks and model options', async () => {
    const calls = [];
    const responseBody = { object: 'list', data: [{ index: 0, data: [{ index: 0, embedding: [0.1] }] }], model: 'voyage-context-3' };
    const client = createVoyageClient('synthetic-key-only', {
        request: async (url, options) => {
            calls.push({ url, options });
            return { ok: true, status: 200, async json() { return responseBody; } };
        },
    });
    const body = {
        inputs: [['Chunk A', 'Chunk B'], ['Other document']], model: 'voyage-context-3',
        input_type: 'document', output_dimension: 1024, output_dtype: 'float', encoding_format: 'base64',
    };

    assert.deepEqual(await client.contextualizedEmbeddings(body), responseBody);
    assert.equal(calls[0].url, 'https://api.voyageai.com/v1/contextualizedembeddings');
    assert.deepEqual(JSON.parse(calls[0].options.body), body);
});

test('multimodal embeddings preserve text, URL and base64 image or video representations', async () => {
    const calls = [];
    const responseBody = { object: 'list', data: [{ object: 'embedding', index: 0, embedding: 'AQID' }], model: 'voyage-multimodal-3.5' };
    const client = createVoyageClient('synthetic-key-only', {
        request: async (url, options) => {
            calls.push({ url, options });
            return { ok: true, status: 200, async json() { return responseBody; } };
        },
    });
    const body = {
        inputs: [
            { content: [
                { type: 'text', text: 'Synthetic scene caption' },
                { type: 'image_url', image_url: 'https://media.example.test/scene.jpg' },
                { type: 'video_base64', video_base64: 'data:video/mp4;base64,AAAA' },
            ] },
        ],
        model: 'voyage-multimodal-3.5', input_type: 'query', truncation: false, output_encoding: 'base64',
    };

    assert.deepEqual(await client.multimodalEmbeddings(body), responseBody);
    assert.equal(calls[0].url, 'https://api.voyageai.com/v1/multimodalembeddings');
    assert.deepEqual(JSON.parse(calls[0].options.body), body);
});

test('file upload uses multipart form data and lists files with documented filters', async () => {
    const calls = [];
    const client = createVoyageClient('synthetic-key-only', {
        request: async (url, options) => {
            calls.push({ url, options });
            if (options.method === 'POST') {
                const uploaded = options.body.get('file');
                assert.equal(options.body.get('purpose'), 'batch');
                assert.equal(uploaded.name, 'synthetic-input.jsonl');
                assert.equal(await uploaded.text(), '{"custom_id":"synthetic-1","body":{}}\n');
                assert.equal(options.headers['Content-Type'], undefined, 'fetch must set the multipart boundary');
                return { ok: true, status: 200, async json() { return { object: 'file', id: 'file-synthetic-1', purpose: 'batch' }; } };
            }
            return { ok: true, status: 200, async json() { return { object: 'list', data: [{ id: 'file-synthetic-1' }], has_more: false }; } };
        },
    });
    const file = new File(['{"custom_id":"synthetic-1","body":{}}\n'], 'synthetic-input.jsonl', { type: 'application/jsonl' });

    const uploaded = await client.uploadFile({ file });
    const listed = await client.listFiles({ purpose: 'batch', limit: 17, order: 'asc', after: 'file-synthetic-0' });

    assert.equal(uploaded.id, 'file-synthetic-1');
    assert.equal(listed.data[0].id, 'file-synthetic-1');
    assert.equal(calls[0].url, 'https://api.voyageai.com/v1/files');
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[1].url, 'https://api.voyageai.com/v1/files?purpose=batch&limit=17&order=asc&after=file-synthetic-0');
    assert.equal(calls[1].options.method, 'GET');
});

test('file metadata can be retrieved and single or bulk deletion preserve native results', async () => {
    const calls = [];
    const client = createVoyageClient('synthetic-key-only', {
        request: async (url, options) => {
            calls.push({ url, options });
            return { ok: true, status: 200, async json() { return { object: 'file', id: 'file-synthetic-1' }; } };
        },
    });

    assert.equal((await client.retrieveFile('file-synthetic-1')).id, 'file-synthetic-1');
    assert.equal((await client.deleteFile('file-synthetic-1')).id, 'file-synthetic-1');
    assert.equal((await client.bulkDeleteFiles({ file_ids: ['file-synthetic-1', 'file-synthetic-2'] })).id, 'file-synthetic-1');
    assert.deepEqual(calls.map(({ url, options }) => [url, options.method, options.body && JSON.parse(options.body)]), [
        ['https://api.voyageai.com/v1/files/file-synthetic-1', 'GET', undefined],
        ['https://api.voyageai.com/v1/files/file-synthetic-1', 'DELETE', undefined],
        ['https://api.voyageai.com/v1/files/delete', 'POST', { file_ids: ['file-synthetic-1', 'file-synthetic-2'] }],
    ]);
});

test('file content respects text and JSON accept types without changing their native values', async () => {
    const calls = [];
    const client = createVoyageClient('synthetic-key-only', {
        request: async (url, options) => {
            calls.push({ url, options });
            const json = calls.length === 2;
            return {
                ok: true, status: 200,
                headers: { get: () => json ? 'application/json' : 'text/plain' },
                async text() { return json ? '{"records":[{"id":"synthetic-1"}]}' : '{"custom_id":"synthetic-1"}\n'; },
            };
        },
    });

    assert.equal(await client.retrieveFileContent('file-synthetic-1'), '{"custom_id":"synthetic-1"}\n');
    assert.deepEqual(await client.retrieveFileContent('file-synthetic-2', { accept: 'application/json' }), { records: [{ id: 'synthetic-1' }] });
    assert.equal(calls[0].url, 'https://api.voyageai.com/v1/files/file-synthetic-1/content');
    assert.equal(calls[0].options.headers.Accept, 'application/json');
    assert.equal(calls[1].options.headers.Accept, 'application/json');
});


test('batch creation preserves completion, endpoint, request and metadata options', async () => {
    const calls = [];
    const responseBody = { object: 'batch', id: 'batch-synthetic-1', status: 'validating' };
    const client = createVoyageClient('synthetic-key-only', {
        request: async (url, options) => {
            calls.push({ url, options });
            return { ok: true, status: 200, async json() { return responseBody; } };
        },
    });
    const body = {
        endpoint: '/v1/rerank', input_file_id: 'file-synthetic-1', completion_window: '12h',
        request_params: { model: 'rerank-2.5', top_k: 4, return_documents: true },
        metadata: { fixture: 'synthetic', case: 'creation' },
    };

    assert.deepEqual(await client.createBatch(body), responseBody);
    assert.equal(calls[0].url, 'https://api.voyageai.com/v1/batches');
    assert.equal(calls[0].options.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].options.body), body);
});

test('batch list and retrieval use documented cursors and encoded IDs', async () => {
    const calls = [];
    const client = createVoyageClient('synthetic-key-only', {
        request: async (url, options) => {
            calls.push({ url, options });
            return {
                ok: true, status: 200,
                async json() {
                    return url.includes('?')
                        ? { object: 'list', data: [{ object: 'batch', id: 'batch-synthetic-1' }] }
                        : { object: 'batch', id: 'batch-synthetic 1' };
                },
            };
        },
    });

    await client.listBatches({ limit: 33, after: 'batch-synthetic-0' });
    await client.retrieveBatch('batch-synthetic 1');

    assert.equal(calls[0].url, 'https://api.voyageai.com/v1/batches?limit=33&after=batch-synthetic-0');
    assert.equal(calls[0].options.method, 'GET');
    assert.equal(calls[1].url, 'https://api.voyageai.com/v1/batches/batch-synthetic%201');
    assert.equal(calls[1].options.method, 'GET');
});

test('batch cancellation is a POST and preserves the returned native batch', async () => {
    const calls = [];
    const controller = new AbortController();
    const responseBody = { object: 'batch', id: 'batch-synthetic-1', status: 'cancelling' };
    const client = createVoyageClient('synthetic-key-only', {
        request: async (url, options) => {
            calls.push({ url, options });
            return { ok: true, status: 200, async json() { return responseBody; } };
        },
    });

    assert.deepEqual(await client.cancelBatch('batch-synthetic-1', { signal: controller.signal }), responseBody);
    assert.equal(calls[0].url, 'https://api.voyageai.com/v1/batches/batch-synthetic-1/cancel');
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.signal.aborted, false);
});

test('a failed batch submission is not retried and exposes only safe ambiguity metadata', async () => {
    let calls = 0;
    const secretPayloadMarker = 'synthetic-private-input-marker';
    const client = createVoyageClient('synthetic-secret-key', {
        request: async () => {
            calls++;
            throw new Error(`Synthetic transport failure ${secretPayloadMarker} synthetic-secret-key`);
        },
    });

    await assert.rejects(client.createBatch({ endpoint: '/v1/embeddings', private_marker: secretPayloadMarker }), error => {
        assert.equal(error.name, 'VoyageApiError');
        assert.equal(error.kind, 'transport');
        assert.equal(error.operation, 'batch creation');
        assert.equal(error.remoteOutcome, 'unknown');
        assert.doesNotMatch(error.message, /synthetic-private-input-marker|synthetic-secret-key/u);
        assert.doesNotMatch(error.stack, /synthetic-private-input-marker|synthetic-secret-key/u);
        return true;
    });
    assert.equal(calls, 1, 'one request attempt leaves an ambiguous submission for caller reconciliation');
});

test('HTTP failures distinguish rejection from an ambiguous provider failure without reading error bodies', async () => {
    const calls = [];
    const client = createVoyageClient('synthetic-secret-key', {
        request: async (url, options) => {
            calls.push({ url, options });
            const status = calls.length === 1 ? 429 : 503;
            return { ok: false, status, async json() { throw new Error('Synthetic provider body is not read.'); } };
        },
    });

    await assert.rejects(client.rerank({ query: 'Synthetic query', documents: [], model: 'rerank-2.5' }), error => {
        assert.equal(error.status, 429);
        assert.equal(error.remoteOutcome, 'not-applied');
        return true;
    });
    await assert.rejects(client.createBatch({ endpoint: '/v1/rerank' }), error => {
        assert.equal(error.status, 503);
        assert.equal(error.remoteOutcome, 'unknown');
        assert.doesNotMatch(error.message, /synthetic-secret-key/u);
        return true;
    });
    assert.equal(calls.length, 2, 'each explicit operation made one call and neither retried');
    assert.ok(calls.every(({ url, options }) => url.startsWith('https://api.voyageai.com/v1/') && options.redirect === 'error'));
});

test('caller cancellation reaches the request and does not expose the abort reason', async () => {
    const controller = new AbortController();
    let requestStarted;
    let capturedSignal;
    const started = new Promise(resolve => { requestStarted = resolve; });
    const client = createVoyageClient('synthetic-secret-key', {
        request: async (_url, options) => {
            capturedSignal = options.signal;
            requestStarted();
            return new Promise((_resolve, reject) => {
                options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
            });
        },
    });

    const pending = client.rerank({ query: 'Synthetic query', documents: [], model: 'rerank-2.5' }, { signal: controller.signal });
    await started;
    controller.abort(new Error('Synthetic private cancellation detail'));
    await assert.rejects(pending, error => {
        assert.equal(error.kind, 'aborted');
        assert.equal(error.remoteOutcome, 'unknown');
        assert.doesNotMatch(error.message, /Synthetic private cancellation detail|synthetic-secret-key/u);
        return true;
    });
    assert.equal(capturedSignal.aborted, true);
});

test('request boundaries reject invalid timeout, identifier, list query and response shape before use', async () => {
    let calls = 0;
    const request = async () => {
        calls++;
        return { ok: true, status: 200, async json() { return { object: 'list', data: [{ index: 'wrong', embedding: [] }] }; } };
    };
    for (const timeoutMs of [0, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
        assert.throws(() => createVoyageClient('synthetic-key-only', { request, timeoutMs }), /timeout/u);
    }
    assert.doesNotThrow(() => createVoyageClient('synthetic-key-only', { request, timeoutMs: 2_147_483_647 }));
    const client = createVoyageClient('synthetic-key-only', { request });

    assert.throws(() => client.retrieveFile('../alternate-origin'), /path-segment/u);
    assert.throws(() => client.retrieveFile('.'), /path-segment/u);
    assert.throws(() => client.retrieveBatch('..'), /path-segment/u);
    assert.throws(() => client.listFiles({ limit: 10_001 }), /limit/u);
    assert.throws(() => client.listBatches({ unexpected: 'query' }), /Unsupported/u);
    await assert.rejects(client.embeddings({ input: ['Synthetic'], model: 'voyage-4' }), error => error.kind === 'invalid-response');
    assert.equal(calls, 1, 'only the deliberately malformed response was sent');
});

test('a configured timeout reports unknown submission state without retrying', async () => {
    let calls = 0;
    const client = createVoyageClient('synthetic-secret-key', {
        timeoutMs: 5,
        request: async (_url, options) => {
            calls++;
            return new Promise((_resolve, reject) => {
                options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
            });
        },
    });

    await assert.rejects(client.cancelBatch('batch-synthetic-1'), error => {
        assert.equal(error.kind, 'timeout');
        assert.equal(error.remoteOutcome, 'unknown');
        assert.match(error.message, /timed out after 5 milliseconds/u);
        return true;
    });
    assert.equal(calls, 1);
});


test('a signal aborted before dispatch marks the operation not sent', async () => {
    const controller = new AbortController();
    controller.abort(new Error('Synthetic abort before dispatch.'));
    let calls = 0;
    const client = createVoyageClient('synthetic-secret-key', {
        request: async () => { calls++; throw new Error('Request should not start.'); },
    });

    await assert.rejects(client.createBatch({ endpoint: '/v1/rerank' }, { signal: controller.signal }), error => {
        assert.equal(error.kind, 'aborted');
        assert.equal(error.remoteOutcome, 'not-sent');
        return true;
    });
    assert.equal(calls, 0);
});

test('cancellation while reading a successful response remains an ambiguous submission', async () => {
    const controller = new AbortController();
    let startBodyRead;
    const bodyReadStarted = new Promise(resolve => { startBodyRead = resolve; });
    const client = createVoyageClient('synthetic-secret-key', {
        request: async () => ({
            ok: true, status: 200,
            json: async () => {
                startBodyRead();
                return new Promise((_resolve, reject) => {
                    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
                });
            },
        }),
    });

    const pending = client.createBatch({ endpoint: '/v1/embeddings' }, { signal: controller.signal });
    await bodyReadStarted;
    controller.abort(new Error('Synthetic response read detail.'));
    await assert.rejects(pending, error => {
        assert.equal(error.kind, 'aborted');
        assert.equal(error.remoteOutcome, 'unknown');
        assert.doesNotMatch(error.message, /Synthetic response read detail|synthetic-secret-key/u);
        return true;
    });
});

test('HTTP error response bodies are cancelled and never copied into safe errors', async () => {
    let cancelled = 0;
    let parsed = 0;
    const client = createVoyageClient('synthetic-secret-key', {
        request: async () => ({
            ok: false, status: 401,
            body: { cancel() { cancelled++; return Promise.reject(new Error('Synthetic provider detail and secret body')); } },
            async json() { parsed++; throw new Error('Synthetic body parser must not run.'); },
        }),
    });

    await assert.rejects(client.retrieveBatch('batch-synthetic-1'), error => {
        assert.equal(error.status, 401);
        assert.equal(error.remoteOutcome, 'not-applicable');
        assert.doesNotMatch(error.message, /Synthetic provider detail|secret body|synthetic-secret-key/u);
        return true;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, 1);
    assert.equal(parsed, 0);
});

test('contextualized embeddings pass documented automatic chunking fields through REST', async () => {
    const calls = [];
    const responseBody = {
        data: [{ index: 0, data: [{ embedding: [0.1, 0.2], index: 0, text: 'Synthetic returned chunk' }] }],
        model: 'voyage-context-4', usage: { total_tokens: 3 }, chunker_version: 'synthetic-1',
    };
    const client = createVoyageClient('synthetic-key-only', {
        request: async (url, options) => {
            calls.push({ url, options });
            return { ok: true, status: 200, async json() { return responseBody; } };
        },
    });
    const body = {
        inputs: ['Synthetic full document'], model: 'voyage-context-4', input_type: 'document',
        enable_auto_chunking: true, chunk_size: 512, chunk_overlap: 64, output_dimension: 512, output_dtype: 'int8',
    };

    assert.deepEqual(await client.contextualizedEmbeddings(body), responseBody);
    assert.equal(calls[0].url, 'https://api.voyageai.com/v1/contextualizedembeddings');
    assert.deepEqual(JSON.parse(calls[0].options.body), body);
    assert.throws(() => client.contextualizedEmbeddings({ ...body, chunk_overlap: 512 }), /chunk_overlap/u);
    assert.throws(() => client.contextualizedEmbeddings({ ...body, input_type: 'query' }), /requires input_type document/u);
    for (const chunk_fn of [() => [], null, undefined]) {
        assert.throws(() => client.contextualizedEmbeddings({ ...body, chunk_fn }), /client-side SDK option/u);
    }
    assert.equal(calls.length, 1, 'invalid local combinations are rejected before dispatch');
});

test('server-side retrieval preserves JSONL batch files and handles the raw-download option', async () => {
    const rows = '{"custom_id":"one"}\n{"custom_id":"two"}\n';
    const client = createVoyageClient('synthetic-key-only', {
        request: async () => new Response(rows, { headers: { 'Content-Type': 'application/json' } }),
    });
    assert.equal(await client.retrieveFileContent('file-results'), rows);
    assert.equal(await client.retrieveFileContent('file-results', { accept: 'text/plain' }), rows);
});

test('a mismatched file or batch identity cannot confirm the requested operation', async () => {
    const client = createVoyageClient('synthetic-key-only', {
        request: async () => Response.json({ id: 'wrong-resource' }),
    });
    for (const method of ['retrieveFile', 'deleteFile', 'retrieveBatch', 'cancelBatch']) {
        await assert.rejects(client[method]('requested-resource'), { kind: 'invalid-response' });
    }
});
