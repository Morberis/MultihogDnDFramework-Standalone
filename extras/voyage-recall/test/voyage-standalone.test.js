import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { recallChat, hostProjectionRows } from '../src/service/voyage/native.mjs';
import { createPlugin } from '../voyage-connector/plugin.mjs';

const fixtureKey = 'synthetic-offline-only';

async function example(t) {
    const userRoot = await mkdtemp(path.join(tmpdir(), 'TEST__voyage-native-'));
    t.after(() => rm(userRoot, { recursive: true, force: true, maxRetries: 5 }));
    const row = (ordinal, text) => ({ messageId: randomUUID(), ordinal, revision: 1, role: ordinal % 2 ? 'assistant' : 'user',
        variantId: null, speaker: ordinal % 2 ? 'Narrator' : 'Player', text });
    const input = {
        userRoot, chatId: randomUUID(), runId: randomUUID(), chatRevision: 1, ownerKey: 'Guide', scenarioId: null,
        signal: new AbortController().signal, fitsWithin: (text, cap) => text.length < cap,
        history: ['one', 'two', 'three', 'four'].map((text, i) => row(i, text)), currentInput: row(4, 'which?'),
    };
    const grant = { chatId: input.chatId, ownerKey: input.ownerKey, scenarioId: null, model: 'voyage-context-4', memoryBudget: 500 };
    const sent = [];
    const request = async (url, options) => {
        const body = JSON.parse(options.body);
        sent.push({ url, body });
        assert.equal(options.headers.Authorization ?? options.headers.authorization, 'Bearer ' + fixtureKey);
        if (url.endsWith('/rerank')) {
            return Response.json({ data: [{ index: 1, relevance_score: 0.99 }, { index: 0, relevance_score: 0.2 }] });
        }
        const embedding = [1, ...Array(1023).fill(0)];
        return Response.json({ data: [{ index: 0, data: body.inputs[0].map((_, index) => ({ index, embedding })) }] });
    };
    function instance(transport = request) {
        const plugin = createPlugin({ request: transport });
        const routes = { get: {}, post: {} };
        plugin.init({
            get: (route, handler) => { routes.get[route] = handler; },
            post: (route, handler) => { routes.post[route] = handler; },
        });
        async function settings(body, root = userRoot) {
            const res = { code: 200, status(code) { this.code = code; return this; }, set() {}, json(data) { return { code: this.code, data }; } };
            const route = routes[body ? 'post' : 'get']['/v1/settings'];
            const result = await route({ session: { handle: 'tester' }, user: { profile: { handle: 'tester' }, directories: { root } }, body }, res);
            assert.ok(!JSON.stringify(result).includes(fixtureKey));
            return result;
        }
        return { settings, recall: plugin.provideNarratorRecall };
    }
    const current = instance();
    return { input, grant, sent, instance, request, ...current };
}

test('an explicit save preference verifies owner and scenario and excludes recent text', async t => {
    const { input, grant, settings, recall, sent, instance } = await example(t);
    assert.equal(await recall(input), null);
    assert.equal((await settings()).data.lastSeen.chatId, input.chatId);
    assert.equal((await settings({}, null)).code, 403);
    assert.equal((await settings({ key: fixtureKey, enable: grant, revision: 0, userRoot: input.userRoot })).code, 400);
    assert.equal((await settings({ key: fixtureKey, enable: grant, revision: 0 })).code, 200);
    assert.equal((await settings({ revision: 0, disable: grant.chatId })).code, 409);
    for (const other of [{ ownerKey: 'Changed' }, { scenarioId: randomUUID() },
        { userRoot: path.join(input.userRoot, 'other') }, { chatId: '../not-a-chat' }]) {
        assert.equal(await recall({ ...input, ...other }), null);
    }
    assert.equal(sent.length, 0);
    const restored = instance();
    const recalled = await restored.recall(input);
    assert.match(recalled, /one/);
    assert.doesNotMatch(recalled, /three|four/);
    assert.equal(sent.length, 2);
    const rotated = await settings({ revision: 1, key: 'replacement-test-key' });
    assert.equal(rotated.data.saves[0].mode, 'binding-mismatch');
    assert.equal(rotated.data.saves[0].options, undefined);
    const persisted = JSON.parse(await readFile(path.join(input.userRoot, '.multihog-voyage', 'settings.json'), 'utf8'));
    assert.deepEqual(persisted.saves, [{ ...grant, rerankModel: null }],
        'ordinary edits preserve the prior release readable default grant shape');
    assert.equal(Object.hasOwn(persisted, 'timeoutsMs'), false);
    assert.equal(Object.hasOwn(persisted.options, 'dimensions'), false);
});

test('diagnostics stream before provider completion and persist bounded safe per-save summaries', async t => {
    const { input, grant, settings, recall } = await example(t);
    await settings({ revision: 0, key: fixtureKey, enable: grant });
    const reports = [];
    const result = await recall({ ...input, maxTokens: 420, maxBytes: 2048, reportDiagnostic: value => reports.push(value) });
    assert.equal(typeof result, 'string');
    assert.ok(reports.length >= 2, 'initial budget/eligibility and a later stage are reported');
    assert.ok(reports.every(value => value.runId === input.runId && Number.isSafeInteger(value.configuredBudget)
        && Number.isSafeInteger(value.allowedBudget) && Number.isSafeInteger(value.returnedPassages)));
    const cacheKey = createHash('sha256').update(JSON.stringify({ chatId: input.chatId, ownerKey: input.ownerKey, scenarioId: input.scenarioId })).digest('hex');
    const receipt = JSON.parse(await readFile(path.join(input.userRoot, '.multihog-voyage', 'caches', cacheKey, 'recall-runs.json'), 'utf8'));
    assert.equal(receipt.schema, 1);
    assert.equal(receipt.runs.length, 1);
    assert.equal(receipt.runs[0].runId, input.runId);
    assert.equal(receipt.runs[0].returnedPassages, reports.at(-1).returnedPassages);
    assert.equal(Array.isArray(receipt.runs[0].returnedPassages), false);
    assert.ok(!JSON.stringify(receipt).includes(fixtureKey));
    assert.ok(!JSON.stringify(receipt).includes('"one"'));
});

test('default settings writes retain the old exact-key shape while explicit advanced values are validated', async t => {
    const { input, settings } = await example(t);
    const accepted = await settings({ revision: 0, key: fixtureKey, options: { preset: 'custom', model: 'voyage-context-4', memoryBudget: 600,
        rerankModel: 'rerank-3-lite', dimensions: 512, rerankTopK: 4, rerankTruncation: true },
    timeoutsMs: { referencesMs: 900, loreMs: 1800, rerankMs: 300 } });
    assert.equal(accepted.code, 200);
    assert.deepEqual(accepted.data.options, { preset: 'custom', model: 'voyage-context-4', memoryBudget: 600, rerankModel: 'rerank-3-lite',
        dimensions: 512, rerankTopK: 4, rerankTruncation: true });
    assert.deepEqual(accepted.data.timeoutsMs, { referencesMs: 900, loreMs: 1800, rerankMs: 300 });
    const persisted = JSON.parse(await readFile(path.join(input.userRoot, '.multihog-voyage', 'settings.json'), 'utf8'));
    assert.equal(persisted.options.dimensions, 512);
    assert.equal(persisted.timeoutsMs.referencesMs, 900);
    assert.ok(!JSON.stringify(accepted).includes(fixtureKey));
    const rejected = await settings({ revision: 1, timeoutsMs: { referencesMs: 2001, loreMs: 1800, rerankMs: 300 } });
    assert.equal(rejected.code, 400);
});

test('edited and simultaneous turns use only their own text, model and bounded rerank result', async t => {
    const { input, grant, settings, recall, sent } = await example(t);
    await settings({ revision: 0, key: fixtureKey, enable: { ...grant, rerankModel: 'rerank-2.5-lite' } });
    const results = await Promise.all([recall(input), recall(input)]);
    assert.equal(results[0], results[1]);
    assert.deepEqual(sent.find(item => item.url.endsWith('/rerank')).body.documents, ['Narrator (assistant): two', 'Player (user): one']);
    assert.match(results[0], /^Player \(user\): one/);
    assert.equal(sent.filter(item => item.body.input_type === 'document').length, 1);
    assert.equal(sent.filter(item => item.url.endsWith('/rerank')).length, 2);
    const edited = structuredClone(input.history);
    edited[0].revision++;
    edited[0].text = 'changed';
    const text = await recall({ ...input, history: edited, chatRevision: 2, runId: randomUUID() });
    assert.match(text, /changed/);
    assert.doesNotMatch(text, /one/);
    // Changing model defaults must never replace a populated index during ordinary Send.
    await settings({ revision: 1, options: { model: 'voyage-context-3', memoryBudget: 500 } });
    assert.equal(await recall({ ...input, fitsWithin: () => false }), null);
    assert.equal(sent.at(-2).body.model, 'voyage-context-4');
    assert.equal(sent.at(-2).body.input_type, 'query');
    assert.equal(sent.at(-1).body.model, 'rerank-2.5-lite');
});

test('disable during recall stops further calls and a damaged settings file is preserved', async t => {
    const { input, grant, settings, sent, instance, request } = await example(t);
    await settings({ revision: 0, key: fixtureKey, enable: grant });
    const { recall } = instance(async (...args) => {
        assert.equal((await settings({ revision: 1, disable: grant.chatId })).code, 200);
        return request(...args);
    });
    assert.equal(await recall(input), null);
    assert.equal(sent.length, 1);
    const dir = path.join(input.userRoot, '.multihog-voyage');
    assert.deepEqual((await readdir(dir)).sort(), ['caches', 'settings.json']);
    await writeFile(path.join(dir, 'settings.json'), '{bad');
    assert.equal((await settings({ revision: 0, key: fixtureKey })).code, 503);
    assert.equal(await recall(input), null);
    assert.equal(sent.length, 1);
});

test('account setup covers two saves, preserves opt-outs through rotation and restart and does not share history', async t => {
    const { input, grant, settings, recall, sent, instance } = await example(t);
    const other = { ...input, chatId: randomUUID(), runId: randomUUID(), history: structuredClone(input.history) };
    other.history[0].text = 'different history';
    assert.equal(await recall(input), null);
    assert.equal((await settings({ revision: 0, key: fixtureKey })).data.defaultRecall, true);
    assert.match(await recall(input), /one/);
    const second = await recall(other);
    assert.match(second, /different history/);
    assert.doesNotMatch(second, /one/);
    assert.equal(sent.filter(r => r.body.input_type === 'document').length, 2);
    assert.equal((await settings({ revision: 1, disable: input.chatId })).code, 200);
    assert.equal((await settings({ revision: 2, key: 'replacement-test-key' })).code, 200);
    assert.equal(await instance().recall({ ...input, scenarioId: randomUUID() }), null);
    assert.equal((await settings({ revision: 3, key: null })).data.defaultRecall, false);
    assert.equal(await instance().recall(other), null);
    const updated = (await settings({ revision: 4, key: fixtureKey })).data;
    assert.deepEqual(updated.disabledChatIds, [input.chatId]);
    const restarted = instance();
    assert.equal(await restarted.recall(input), null);
    assert.equal(sent.length, 6);
    assert.equal(sent.filter(r => r.body.model === 'rerank-3-lite').length, 2);
    assert.match(await restarted.recall(other), /different history/);
    assert.equal((await settings({ revision: 5, enable: grant })).data.disabledChatIds.length, 0);
    assert.match(await restarted.recall(input), /one/);
});

test('malformed or ambiguous opt-outs fail closed and automatic recall can be disabled account-wide', async t => {
    const { input, settings, recall, sent } = await example(t);
    const state = await settings({ revision: 0, key: fixtureKey, defaultRecall: false });
    assert.equal(state.code, 200);
    assert.equal(await recall(input), null);
    const file = path.join(input.userRoot, '.multihog-voyage', 'settings.json');
    await writeFile(file, JSON.stringify({ revision: 1, key: fixtureKey, saves: [], disabledChatIds: ['invalid'], defaultRecall: true }));
    assert.equal(await recall(input), null);
    assert.equal(sent.length, 0);
});

test('an old grant-only configuration needs an explicit default decision and remembers exclusions', async t => {
    const { input, grant, settings, recall, sent } = await example(t);
    await settings({ revision: 0, key: fixtureKey });
    const file = path.join(input.userRoot, '.multihog-voyage', 'settings.json');
    await writeFile(file, JSON.stringify({ revision: 3, key: fixtureKey, saves: [grant] }));
    const other = { ...input, chatId: randomUUID() };
    assert.equal(await recall(other), null);
    assert.equal(sent.length, 0);
    assert.match(await recall(input), /one/);
    await settings({ revision: 3, disable: input.chatId });
    await settings({ revision: 4, defaultRecall: true, options: { model: 'voyage-context-3', memoryBudget: 800 } });
    assert.equal(await recall(input), null);
    assert.match(await recall(other), /one/);
    assert.equal(sent.at(-1).body.model, 'voyage-context-3');
});

test('case variations cannot defeat a save exclusion after a restart or account change', async t => {
    const { input, grant, settings, instance, sent } = await example(t);
    input.chatId = 'abcdef01-1234-4567-89ab-123456789abc';
    grant.chatId = input.chatId;
    const upper = input.chatId.toUpperCase();
    await settings({ revision: 0, key: fixtureKey, enable: grant });
    assert.equal((await settings({ revision: 1, disable: upper })).code, 200);
    assert.equal(await instance().recall(input), null);
    await settings({ revision: 2, key: 'other-credential' });
    const restored = instance();
    assert.deepEqual((await restored.settings()).data.disabledChatIds, [input.chatId]);
    assert.equal(await restored.recall({ ...input, chatId: upper }), null);
    const file = path.join(input.userRoot, '.multihog-voyage', 'settings.json');
    const state = { revision: 4, key: fixtureKey, defaultRecall: true, saves: [], disabledChatIds: [upper],
        options: { model: grant.model, memoryBudget: 500 } };
    await writeFile(file, JSON.stringify(state));
    assert.equal(await restored.recall(input), null);
    await writeFile(file, JSON.stringify({ ...state, saves: [grant] }));
    assert.equal((await restored.settings()).code, 503);
    assert.equal(sent.length, 0);
});

test('settings distinguish failed recall, no history and recovery without sharing provider details', async t => {
    const { input, instance, request } = await example(t);
    const other = await example(t);
    let failure;
    const { settings, recall } = instance(async (...args) => {
        if (!failure) return request(...args);
        if (failure instanceof Error) throw failure;
        return Response.json({ error: fixtureKey + input.userRoot }, { status: failure });
    });
    assert.equal((await settings({ revision: 0, key: fixtureKey })).data.lastRecall, null);
    for (const [reason, code, help] of [
        [401, 'unauthorized', /key/i], [403, 'forbidden', /access/i], [429, 'rate-limited', /quota/i],
        [400, 'bad-request', /request/i], [503, 'service-error', /later/i],
        [new Error(fixtureKey), 'transport', /network|connection/i],
        [new DOMException(fixtureKey, 'TimeoutError'), 'timeout', /timed out/i],
        [200, 'invalid-response', /invalid output|response|vector/i],
    ]) {
        failure = reason;
        assert.equal(await recall(input), null);
        const { lastRecall } = (await settings()).data;
        assert.equal(lastRecall.status, 'failed');
        assert.equal(lastRecall.code, code);
        assert.match(lastRecall.message, help);
        assert.ok(!JSON.stringify(lastRecall).includes(input.userRoot));
        assert.equal((await settings(undefined, other.input.userRoot)).data.lastRecall, null);
    }
    failure = null;
    assert.equal(await recall({ ...input, history: input.history.slice(0, 1) }), null);
    assert.equal((await settings()).data.lastRecall.status, 'empty');
    assert.match(await recall(input), /one/);
    assert.equal((await settings()).data.lastRecall.code, 'recall-added');
    assert.equal((await settings({ revision: 1, disable: input.chatId })).data.lastRecall, null);
    assert.equal(await recall(input), null);
    assert.equal((await settings()).data.lastRecall.code, 'disabled');
    assert.match((await settings({ revision: 0, key: fixtureKey })).data.message, /reload/i);
    assert.match((await settings({ revision: 2, options: {} })).data.message, /settings/i);
    assert.match((await settings(undefined, 'relative')).data.message, /sign in/i);
});

test('an older failure cannot overwrite the result of a newer save', async t => {
    const { input, instance, request } = await example(t);
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let first = true;
    const { settings, recall } = instance(async (...args) => {
        if (!first) return request(...args);
        first = false;
        started.resolve();
        await finish.promise;
        throw new Error(fixtureKey);
    });
    await settings({ revision: 0, key: fixtureKey });
    const previous = recall(input);
    await started.promise;
    const next = { ...input, chatId: randomUUID() };
    try { assert.match(await recall(next), /one/); } finally { finish.resolve(); }
    assert.equal(await previous, null);
    const { lastSeen, lastRecall } = (await settings()).data;
    assert.equal(lastSeen.chatId, next.chatId);
    assert.equal(lastRecall.code, 'recall-added');
});

test('an unreadable cache reports a local failure before any new provider request', async t => {
    const { input, settings, recall, sent } = await example(t);
    await settings({ revision: 0, key: fixtureKey });
    assert.match(await recall(input), /one/);
    const calls = sent.length;
    const caches = path.join(input.userRoot, '.multihog-voyage', 'caches');
    const [folder] = await readdir(caches);
    await writeFile(path.join(caches, folder, 'state.json'), fixtureKey);
    assert.equal(await recall(input), null);
    assert.equal(sent.length, calls);
    const { lastRecall } = (await settings()).data;
    assert.equal(lastRecall.status, 'failed');
    assert.equal(lastRecall.code, 'scope-unavailable');
    assert.match(lastRecall.message, /cache/i);
});

test('cancellation during the final settings read prevents a passage and success receipt', { timeout: 5000 }, async t => {
    const { input, request, grant } = await example(t);
    const controller = new AbortController();
    input.signal = controller.signal;
    const finalRead = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const results = [];
    let ranked = false;
    const pending = recallChat(input, hostProjectionRows(input), {
        directory: path.join(input.userRoot, 'synthetic-scope'), key: fixtureKey, request,
        model: grant.model, gameId: input.chatId, scenarioId: 'native-chat', budget: grant.memoryBudget,
        rerank: async (_query, candidates) => { ranked = true; return candidates; },
        async isCurrent() {
            if (!ranked) return true;
            finalRead.resolve();
            return resume.promise;
        },
        onResult: result => results.push(result),
    });
    await Promise.race([finalRead.promise, pending.then(() => assert.fail('The final settings read was not reached.'))]);
    controller.abort();
    resume.resolve(true);
    assert.equal(await pending, null);
    assert.deepEqual(results.map(({ status, code }) => [status, code]), [['skipped', 'cancelled']]);
});

test('host deadline during the final settings read is recorded as timeout, not user cancellation', { timeout: 5000 }, async t => {
    const { input, request, grant } = await example(t);
    const controller = new AbortController();
    input.signal = controller.signal;
    const finalRead = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const results = [];
    let ranked = false;
    const pending = recallChat(input, hostProjectionRows(input), {
        directory: path.join(input.userRoot, 'synthetic-timeout-scope'), key: fixtureKey, request,
        model: grant.model, gameId: input.chatId, scenarioId: 'native-chat', budget: grant.memoryBudget,
        rerank: async (_query, candidates) => { ranked = true; return candidates; },
        async isCurrent() {
            if (!ranked) return true;
            finalRead.resolve();
            return resume.promise;
        },
        onResult: result => results.push(result),
    });
    await Promise.race([finalRead.promise, pending.then(() => assert.fail('The final settings read was not reached.'))]);
    controller.abort(new DOMException('Host send deadline elapsed.', 'TimeoutError'));
    resume.resolve(true);
    assert.equal(await pending, null);
    assert.deepEqual(results.map(({ status, code }) => [status, code]), [['failed', 'timeout']]);
});
