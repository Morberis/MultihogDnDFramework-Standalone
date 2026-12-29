import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createPlugin } from '../voyage-connector/plugin.mjs';

async function fixture(t) {
    const root = await mkdtemp(path.join(tmpdir(), 'voyage-workspace-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const binding = { chatId: randomUUID(), ownerKey: 'Guide', scenarioId: null };
    const row = (ordinal, text) => ({ messageId: randomUUID(), ordinal, text, revision: 1, variantId: null,
        role: ordinal % 2 ? 'assistant' : 'user', speaker: ordinal % 2 ? 'Ranger' : 'Player' });
    const input = { ...binding, userRoot: root, chatRevision: 1, runId: randomUUID(), signal: new AbortController().signal,
        fitsWithin: (text, tokens) => text.length <= tokens, history: ['older', 'earlier', 'bridge', 'harbor'].map((s, i) => row(i, s)),
        currentInput: row(4, 'Which one?') };
    const calls = [];
    const control = {};
    const request = async (url, options) => {
        if (control.remote && /\/(files|batches)(\/|$)/.test(url)) return control.remote(new URL(url).pathname, options);
        const body = JSON.parse(options.body);
        calls.push(body);
        if (control.onHistoryQuery && url.endsWith('/contextualizedembeddings') && body.input_type === 'query') {
            return control.onHistoryQuery(options.signal);
        }
        if (control.beforeEmbedding && url.endsWith('/contextualizedembeddings')) await control.beforeEmbedding();
        const dimension = body.output_dimension ?? 1024;
        const embedding = [1, ...Array(dimension - 1).fill(0)];
        const data = items => items.map((_, index) => ({ object: 'embedding', index, embedding }));
        if (control.embed && body.model === 'voyage-context-3') await control.embed(options.signal);
        if (url.endsWith('/contextualizedembeddings')) return Response.json({ data: [{ index: 0, data: data(body.inputs[0]) }] });
        if (url.endsWith('/embeddings')) return Response.json({ object: 'list', model: body.model, data: data(body.input) });
        if (!url.endsWith('/rerank')) throw new Error('Unexpected provider request');
        if (control.rank) return control.rank(body, options);
        return Response.json({ data: body.documents.map((_, index) => ({ index, relevance_score: 1 })).slice(0, body.top_k ?? body.documents.length).reverse() });
    };
    const routes = {};
    function restart() {
        const plugin = createPlugin({ request, readActiveChatHistory: async () => ({
            binding, chatRevision: control.revision ?? input.chatRevision, messages: [...input.history, input.currentInput],
        }) });
        plugin.init({ get: (p, h) => { routes['GET' + p] = h; }, post: (p, h) => { routes['POST' + p] = h; } });
        return plugin.provideNarratorRecall;
    }
    const recall = restart();
    const call = async (route, body, directory = root) => {
        const res = { statusCode: 200, set() {}, status(n) { this.statusCode = n;return this; },
            json(data) { return { code: this.statusCode, data }; } };
        const out = await routes[(body ? 'POST' : 'GET') + '/v1/' + route]({ body, session: { handle: 'tester' }, user: { profile: { handle: 'tester' }, directories: { root: directory } } }, res);
        assert.ok(!JSON.stringify(out).includes('synthetic-secret'));
        return out;
    };
    const settings = body => call('settings', body);
    const workspace = (action, fields = {}) => call('workspace', { revision: 1, binding, action, ...fields });
    const initial = (await settings()).data;
    assert.equal(initial.recallPreference, true);
    assert.equal(initial.defaultRecall, false);
    await settings({ key: 'synthetic-secret', revision: 0 });
    return { input, binding, control, recall, calls, workspace, settings, restart, call };
}

test('managed save must be observed, match the account, and remain enabled after every await', async t => {
    const { input, binding, recall, workspace, call, settings, restart } = await fixture(t);
    assert.equal((await workspace('view')).code, 403);
    assert.match(await recall(input), /older/);
    restart();
    assert.deepEqual((await settings()).data.bindings, [binding]);
    assert.equal((await workspace('view')).code, 200);
    assert.equal((await workspace('view', { binding: { ...binding, ownerKey: 'Elsewhere' } })).code, 403);
    const other = path.join(input.userRoot, 'other');
    await call('settings', { key: 'synthetic-secret', revision: 0 }, other);
    assert.equal((await call('workspace', { binding, action: 'view', revision: 1 }, other)).code, 403);
    await settings({ revision: 1, disable: input.chatId });
    assert.equal((await workspace('view')).code, 409);
    const disabledWorkspace = await workspace('view', { revision: 2 });
    assert.equal(disabledWorkspace.code, 200);
    assert.equal(disabledWorkspace.data.status.eligibility, 'disabled');
});

test('short query keeps player wording, excludes recent candidates and validates the final host budget', async t => {
    const { input, calls, recall, workspace } = await fixture(t);
    const original = await recall(input);
    assert.doesNotMatch(original, /bridge|harbor/);
    const query = calls.find(body => body.input_type === 'query').inputs[0][0];
    assert.match(query, /^Which one\?[\s\S]*Ranger: harbor/);
    assert.doesNotMatch(query, /older/);
    assert.equal(calls.at(-1).model, 'rerank-3-lite');
    const view = await workspace('view');
    const stored = await workspace('text.put', { version: view.data.library.version, kind: 'lore', title: 'Gates', text: 'amber gate', active: true });
    assert.equal(stored.code, 200, stored.data.message);
    const indexed = await workspace('text.migrate', { version: stored.data.library.version, model: 'voyage-4', confirmed: true });
    assert.equal(indexed.code, 200, indexed.data.message);
    const combined = await recall(input);
    assert.match(combined, /amber gate/);
    assert.match(combined, /older/);
    assert.equal(await recall({ ...input, fitsWithin: () => false }), null);
    assert.match(await recall({ ...input, history: [] }), /amber gate/);
    const result = await workspace('compare', { query: 'What happened?', model: 'rerank-3', confirmed: true, includeRecentContext: false });
    assert.equal(result.code, 200, result.data.message);
    assert.equal(result.data.result.baseline.length, 3);
    assert.deepEqual(result.data.result.ranked, result.data.result.baseline.toReversed());
    assert.equal(calls.at(-1).model, 'rerank-3');
    assert.equal(calls.some(c => c.model.includes('multimodal')), false);
    assert.equal(await recall({ ...input, chatId: randomUUID(), history: [] }), null);
});

test('reranking uses the advertised host deadline after a slow index and reserves time for fitting', { timeout: 8000 }, async t => {
    const { input, control, recall, calls } = await fixture(t);
    control.beforeEmbedding = async () => {
        control.beforeEmbedding = null;
        await new Promise(resolve => setTimeout(resolve, 1800));
    };
    assert.match(await recall({ ...input, deadlineAtMs: Date.now() + 5000 }), /earlier/);
    assert.equal(calls.filter(row => row.documents).length, 1);
    assert.match(await recall({ ...input, runId: randomUUID(), deadlineAtMs: Date.now() + 200 }), /earlier/);
    assert.equal(calls.filter(row => row.documents).length, 1, 'The final 250 ms are reserved for fitting and verifying the result.');
});

test('failed, malformed and slow reranking preserve eligible passages with useful diagnostics', { timeout: 5000 }, async t => {
    const { input, control, recall, settings } = await fixture(t);
    for (const responder of [
        () => Response.json({ error: 'private provider details' }, { status: 429 }),
        () => Response.json({ data: [{ index: 0, relevance_score: 1 }, { index: 0, relevance_score: 0.8 }] }),
        (_, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason))),
    ]) {
        control.rank = responder;
        assert.match(await recall(input), /^Ranger .*earlier/);
        const { lastRecall } = (await settings()).data;
        assert.equal(lastRecall.code, 'degraded');
        assert.match(lastRecall.message, /original search order/);
        assert.doesNotMatch(lastRecall.message, /private provider details/);
    }
});

test('revoking consent during reranking never falls back to a stale passage', async t => {
    const { input, control, recall, settings } = await fixture(t);
    control.rank = async () => {
        assert.equal((await settings({ revision: 1, disable: input.chatId })).code, 200);
        return Response.json({}, { status: 500 });
    };
    assert.equal(await recall(input), null);
});

test('explicit background build returns before provider completion and allows active recall, cancellation and resume', { timeout: 6000 }, async t => {
    const { input, control, recall, workspace } = await fixture(t);
    assert.match(await recall(input), /older/);
    const view = async () => (await workspace('view')).data;
    const first = await view();
    const waiting = Promise.withResolvers();
    control.embed = signal => {
        waiting.resolve();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const build = await workspace('history.migrate', { historyVersion: first.history.version, model: 'voyage-context-3',
        confirmed: true, background: true });
    assert.equal(build.data.tasks[0].status, 'running');
    await waiting.promise;
    assert.match(await recall(input), /older/);
    assert.equal((await view()).history.model, 'voyage-context-4');
    await workspace('task.cancel', { layer: 'history' });
    const current = await view();
    assert.equal(current.tasks[0].status, 'cancelled');
    assert.equal(current.history.progress.done, 0);
    control.embed = null;
    const resumed = await workspace('history.resume', { historyVersion: current.history.version });
    assert.equal(resumed.data.history.model, 'voyage-context-3');
    assert.equal(resumed.data.history.progress, null);
});

test('both rerank-3 models can be compared against Off without altering the save or transmitting a second ranking on Send', async t => {
    const { input, recall, calls, settings, workspace } = await fixture(t);
    await recall(input);
    const results = [];
    for (const model of [null, 'rerank-3-lite', 'rerank-3']) {
        const response = await workspace('compare', { query: 'Earlier events?', model, confirmed: true, includeRecentContext: false });
        assert.equal(response.code, 200, response.data.message);
        results.push(response.data.result);
    }
    assert.deepEqual(results[0].baseline, results[0].ranked);
    assert.deepEqual(results[0].baseline, results[1].baseline);
    assert.deepEqual(results[1].ranked, results[2].ranked);
    assert.deepEqual(calls.filter(c => c.documents).map(c => c.model), ['rerank-3-lite', 'rerank-3-lite', 'rerank-3']);
    assert.equal((await settings()).data.options.rerankModel, 'rerank-3-lite');
    assert.ok(results.every(r => r.rankingMs >= 0 && r.elapsedMs >= 0));
});

test('dimension and rerank options reach only supported wire fields and existing history changes only after confirmed migration', async t => {
    const { input, binding, recall, calls, settings, workspace } = await fixture(t);
    await recall(input);
    await settings({ revision: 1, enable: { ...binding, model: 'voyage-context-4', memoryBudget: 600, rerankModel: 'rerank-3-lite',
        dimensions: 512, rerankTopK: 2, rerankTruncation: true } });
    calls.length = 0;
    await recall({ ...input, runId: randomUUID() });
    assert.equal(calls.find(call => call.input_type === 'query').output_dimension, 1024, 'saved target geometry is not applied to an existing index on Send');
    const rerank = calls.find(call => call.documents);
    assert.equal(rerank.top_k, 2);
    assert.equal(rerank.truncation, true);
    const state = await workspace('view', { revision: 2 });
    assert.equal(state.data.history.dimensions, 1024);
    assert.equal(state.data.history.configuredDimensions, 512);
    await workspace('history.migrate', { revision: 2, historyVersion: state.data.history.version, model: 'voyage-context-4', dimensions: 512, confirmed: true });
    calls.length = 0;
    await recall({ ...input, runId: randomUUID() });
    assert.equal(calls.find(call => call.input_type === 'query').output_dimension, 512);
});

test('explicit text batch reaches the file and batch clients, publishes into the selected library, then participates in Send', { timeout: 5000 }, async t => {
    const { input, binding, control, recall, workspace, settings } = await fixture(t);
    let uploaded, job;
    control.remote = async (route, opts) => {
        if (route === '/v1/files' && opts.method === 'POST') {
            uploaded = await opts.body.get('file').text();
            return Response.json({ id: 'file_in', object: 'file', purpose: 'batch' });
        }
        if (route === '/v1/batches' && opts.method === 'POST') {
            job = JSON.parse(opts.body);
            return Response.json({ ...job, object: 'batch', id: 'batch_test', status: 'in_progress' });
        }
        if (route === '/v1/batches/batch_test') {
            return Response.json({ ...job, object: 'batch', id: 'batch_test', status: 'completed', output_file_id: 'file_out',
                request_counts: { total: 1, completed: 1, failed: 0 } });
        }
        if (route === '/v1/files/file_out/content') {
            const { custom_id } = JSON.parse(uploaded);
            return new Response(JSON.stringify({ custom_id, response: { status_code: 200, body: { model: 'voyage-4',
                data: [{ object: 'embedding', index: 0, embedding: [1, ...Array(1023).fill(0)] }] } } }) + '\n',
            { headers: { 'content-type': 'text/plain' } });
        }
        throw new Error('Unexpected route');
    };
    await recall(input);
    const state = (await workspace('view')).data;
    const added = await workspace('text.put', { version: state.library.version, kind: 'item', title: 'Compass', text: 'points south', active: true });
    assert.equal(added.code, 200, added.data.message);
    const version = added.data.library.version;
    assert.equal(uploaded, undefined);
    const sent = await workspace('batch.start', { version, confirmed: true, model: 'voyage-4' });
    assert.equal(sent.code, 200, sent.data.message);
    assert.match(uploaded, /points south/);
    assert.doesNotMatch(uploaded, /harbor|earlier|synthetic-secret/);
    assert.ok(!JSON.stringify(job).includes(binding.chatId));
    assert.ok(!JSON.stringify(job).includes('credential'));
    const id = sent.data.batches.jobs[0].id;
    const applied = await workspace('batch.apply', { id, version });
    assert.equal(applied.code, 200, applied.data.message);
    assert.equal(applied.data.batches.jobs[0].status, 'applied');
    assert.match(await recall(input), /points south/);
    await settings({ revision: 1, key: 'another-synthetic-key' });
    assert.deepEqual((await workspace('view', { revision: 2 })).data.batches.jobs, []);
});

test('preserve the raw player input for native identity through retrieval', async t => {
    const { input, recall, calls } = await fixture(t);
    input.currentInput.text = '  Ask about the bell. \n';
    assert.match(await recall(input), /older/);
    assert.ok(calls.some(call => call.input_type === 'query'));
});
test('only a verified active reference survives independent history query failures', { timeout: 6000 }, async t => {
    const { input, control, recall, workspace, settings, calls } = await fixture(t);
    assert.match(await recall(input), /earlier/);
    const view = await workspace('view');
    const stored = await workspace('text.put', { version: view.data.library.version, kind: 'lore', title: 'Gates', text: 'amber gate', active: true });
    const indexed = await workspace('text.migrate', { version: stored.data.library.version, model: 'voyage-4', confirmed: true });
    assert.equal(indexed.code, 200);
    const send = change => recall({ ...input, runId: randomUUID(), deadlineAtMs: Date.now() + 800, ...change });
    control.onHistoryQuery = async signal => {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('history signal did not expire')), 1500);
            signal.addEventListener('abort', () => { clearTimeout(timer);reject(signal.reason); }, { once: true });
        });
    };
    const before = calls.length;
    const cut = await send({});
    assert.match(cut, /amber gate/);
    assert.doesNotMatch(cut, /earlier|older/);
    assert.equal((await settings()).data.lastRecall.status, 'degraded');
    assert.equal(calls.slice(before).filter(c => c.documents).length, 0);
    control.onHistoryQuery = async () => Response.json({ error: 'synthetic trouble' }, { status: 503 });
    assert.match(await send({}), /amber gate/);
    assert.equal(await send({ fitsWithin: () => false }), null);
    control.revision = 2;
    assert.equal(await send({}), null, 'changed save');
    control.revision = 1;
    assert.equal(await send({ signal: AbortSignal.abort() }), null);
    assert.equal(await send({ currentInput: { ...input.currentInput, messageId: input.history[0].messageId } }), null);
    await settings({ revision: 1, disable: input.chatId });
    assert.equal(await send({}), null, 'opted out');
});
