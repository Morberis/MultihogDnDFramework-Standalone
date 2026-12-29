import { test } from 'node:test';
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createPlugin } from '../voyage-connector/plugin.mjs';

async function fixture(t, { failTest = false, readActiveChatHistory } = {}) {
    const root = await mkdtemp(path.join(tmpdir(), 'voyage-service-inspector-'));
    let plugin;
    t.after(async () => {
        if (plugin) await plugin.exit();
        await rm(root, { recursive: true, force: true });
    });
    const binding = { chatId: randomUUID(), ownerKey: 'Synthetic Guide', scenarioId: randomUUID() };
    const row = (ordinal, text) => ({ messageId: randomUUID(), ordinal, text, revision: 1,
        variantId: null, role: ordinal % 2 ? 'assistant' : 'user', speaker: ordinal % 2 ? 'Guide' : 'Player' });
    const input = { ...binding, userRoot: root, chatRevision: 1, runId: randomUUID(),
        signal: new AbortController().signal, fitsWithin: (text, tokens) => text.length <= tokens,
        history: ['older event one', 'older event two', 'recent context one', 'recent context two'].map((text, i) => row(i, text)),
        currentInput: row(4, 'What changed?') };
    const requests = [];
    const control = {};
    const vector = [1, ...Array(1023).fill(0)];
    const request = async (url, options) => {
        const body = JSON.parse(options.body);
        requests.push({ url: String(url), body });
        if (String(url).endsWith('/embeddings') && body.input?.[0] === 'Synthetic Voyage connection test.' && control.beforeTest) {
            await control.beforeTest();
        }
        if (String(url).endsWith('/contextualizedembeddings') && body.input_type === 'document' && control.beforeDocument) {
            await control.beforeDocument();
        }
        if (failTest && String(url).endsWith('/embeddings')) {
            return Response.json({ error: 'synthetic private detail' }, { status: 401 });
        }
        if (String(url).endsWith('/rerank')) {
            return Response.json({ data: body.documents.map((_, index) => ({ index, relevance_score: 0.9 })), usage: { total_tokens: 11 } });
        }
        if (String(url).endsWith('/contextualizedembeddings')) {
            return Response.json({ model: body.model, usage: { total_tokens: 13 }, data: [{ index: 0,
                data: body.inputs[0].map((_, index) => ({ index, embedding: vector })) }] });
        }
        if (String(url).endsWith('/embeddings') || String(url).endsWith('/multimodalembeddings')) {
            const input = body.input ?? body.inputs;
            return Response.json({ model: body.model, usage: { total_tokens: 7 },
                object: 'list', data: input.map((_, index) => ({ object: 'embedding', index, embedding: vector })) });
        }
        throw new Error('Unexpected synthetic provider operation');
    };
    const routes = {};
    plugin = createPlugin({ request, readActiveChatHistory });
    plugin.init({
        get: (route, handler) => { routes['GET' + route] = handler; },
        post: (route, handler) => { routes['POST' + route] = handler; },
    });
    async function requestRoute(method, route, body, directory = root) {
        const res = { code: 200, headers: {}, set(k, v) { this.headers[k] = v;return this; },
            status(n) { this.code = n;return this; }, json(value) { this.result = { code: this.code, headers: this.headers, data: value };return this.result; },
            sendStatus(n) { this.code = n;this.result = { code: n };return this.result; } };
        await routes[method + '/v1/' + route]({ body, session: { handle: 'tester' }, user: { profile: { handle: 'tester' }, directories: { root: directory } } }, res);
        return res.result;
    }
    const settings = body => requestRoute(body ? 'POST' : 'GET', 'settings', body);
    const workspace = (action, fields = {}, revision = 1) => requestRoute('POST', 'workspace',
        { revision, binding, action, ...fields });
    const initial = (await settings()).data;
    if (!initial.hasKey) {
        await plugin.provideNarratorRecall(input); // Binds the exact synthetic save without provider access.
        await settings({ revision: initial.revision, key: 'synthetic-secret' });
    }
    return { root, binding, input, requests, control, settings, workspace, requestRoute, plugin };
}

test('cold mid-campaign warmup reads one active save and stores menu-free document progress without a query', async t => {
    let activeHistory = async () => null;
    const { root, binding, requests, settings, requestRoute } = await fixture(t, {
        readActiveChatHistory: (...args) => activeHistory(...args),
    });
    const row = (ordinal, role, speaker, text) => ({ messageId: randomUUID(), variantId: null,
        ordinal, revision: 1, role, speaker, text });
    const messages = [
        row(1, 'assistant', 'Guide', '<choices>\n<button>1. Ignore the key</button>\n</choices>'),
        row(2, 'assistant', 'Guide', 'The key rests under the west shelf.\n<choices>\n<button>1. Search east</button>\n</choices>'),
        row(3, 'user', 'Player', 'I search the west shelf.'),
        row(4, 'assistant', 'Guide', 'A brass key glints there.'),
        row(5, 'user', 'Player', 'I take it.'),
        row(6, 'assistant', 'Guide', 'The door opens.'),
        row(7, 'user', 'Player', 'What is beyond it?'),
    ];
    activeHistory = async (_root, chatId) => chatId === binding.chatId ? {
        binding, chatRevision: 8,
        messages,
    } : null;
    const current = (await settings()).data;
    const connected = await settings({ revision: current.revision, key: 'synthetic-secret' });
    assert.equal(connected.code, 200, connected.data.message);

    const result = await requestRoute('POST', 'warm', { chatId: binding.chatId });
    assert.equal(result.code, 200, result.data?.message);
    assert.equal(result.data.status, 'complete');
    assert.equal(result.data.requestedGroups, 1);
    assert.equal(requests.length, 1, 'warmup embeds history only and must not fabricate a search query');
    assert.equal(requests[0].body.input_type, 'document');
    const embedded = requests[0].body.inputs[0].join('\n');
    assert.match(embedded, /The key rests under the west shelf/u);
    assert.doesNotMatch(embedded, /Ignore the key|Search east/u);
    const stateDir = path.join(root, '.multihog-voyage', 'caches');
    const cacheRoot = path.join(stateDir, (await import('node:crypto')).createHash('sha256')
        .update(JSON.stringify(binding)).digest('hex'));
    assert.equal(JSON.parse(await readFile(path.join(cacheRoot, 'state.json'), 'utf8')).scopes[0].memory.groups.length, 0,
        'warmup keeps partial preparation in the existing progress cache, not the committed snapshot');
    assert.equal((await fs.readdir(path.join(cacheRoot, 'raw-memory-progress'))).length, 1);
});

test('same-snapshot warm requests coalesce and a changed source gets fresh groups only', { timeout: 5000 }, async t => {
    let activeHistory;
    const { binding, requests, settings, requestRoute, control } = await fixture(t, {
        readActiveChatHistory: (...args) => activeHistory(...args),
    });
    const row = (ordinal, role, text) => ({ messageId: randomUUID(), variantId: null, ordinal, revision: 1,
        role, speaker: role === 'assistant' ? 'Guide' : 'Player', text });
    let sourceText = 'The old chart marks the north bridge.';
    let sourceRevision = 8;
    const records = [
        row(1, 'assistant', sourceText),
        row(2, 'user', 'I checked the chart.'),
        row(3, 'assistant', 'The path is clear.'),
        row(4, 'user', 'What is at the bridge?'),
    ];
    const readStarted = [];
    activeHistory = async (_root, chatId) => {
        if (chatId !== binding.chatId) return null;
        readStarted.shift()?.resolve();
        return { binding, chatRevision: sourceRevision, messages: records.map((item, index) => index === 0
            ? { ...item, revision: sourceRevision, text: sourceText } : item) };
    };
    const initial = (await settings()).data;
    const connected = await settings({ revision: initial.revision, key: 'synthetic-secret' });
    assert.equal(connected.code, 200, connected.data.message);

    const firstDocumentStarted = Promise.withResolvers();
    const releaseFirstDocument = Promise.withResolvers();
    t.after(() => releaseFirstDocument.resolve());
    let documentCalls = 0;
    control.beforeDocument = async () => {
        documentCalls++;
        if (documentCalls === 1) {
            firstDocumentStarted.resolve();
            await releaseFirstDocument.promise;
        }
    };
    const waitForRead = () => {
        const deferred = Promise.withResolvers();
        readStarted.push(deferred);
        return deferred.promise;
    };
    const first = requestRoute('POST', 'warm', { chatId: binding.chatId });
    const firstStarted = await Promise.race([firstDocumentStarted.promise.then(() => ({ started: true })), first.then(result => ({ result }))]);
    assert.equal(firstStarted.started, true, JSON.stringify(firstStarted.result));
    const secondRead = waitForRead();
    const second = requestRoute('POST', 'warm', { chatId: binding.chatId });
    await secondRead;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.filter(row => row.url.endsWith('/contextualizedembeddings')).length, 1,
        'same selected snapshot must join the existing in-flight provider request');

    sourceText = 'The new chart marks the south ferry.';
    sourceRevision++;
    const changedRead = waitForRead();
    const changed = requestRoute('POST', 'warm', { chatId: binding.chatId });
    await changedRead;
    const changedResult = await changed;
    assert.equal(changedResult.code, 200, changedResult.data?.message);
    assert.equal(changedResult.data.status, 'complete');
    assert.equal(requests.filter(row => row.url.endsWith('/contextualizedembeddings')).length, 2,
        'changed selected history must receive its own fresh document embedding');
    const documentInputs = requests.filter(row => row.url.endsWith('/contextualizedembeddings'))
        .map(row => row.body.inputs.flat().join('\n'));
    assert.match(documentInputs[0], /north bridge/u);
    assert.match(documentInputs[1], /south ferry/u);

    releaseFirstDocument.resolve();
    const [firstResult, secondResult] = await Promise.race([
        Promise.all([first, second]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Superseded warmup responses did not settle')), 1500)),
    ]);
    assert.equal(firstResult.code, 409);
    assert.equal(firstResult.data.code, 'source-changed');
    assert.equal(secondResult.code, 409);
    assert.equal(secondResult.data.code, 'source-changed');
    assert.equal(requests.filter(row => row.url.endsWith('/contextualizedembeddings')).length, 2,
        'superseded history must not start another document request or write stale progress');
});

test('per-save Inherit, Off and Custom retain explicit settings and use the selected model on first index', async t => {
    const { binding, input, settings, workspace, plugin } = await fixture(t);
    const current = (await settings()).data;
    const custom = await settings({ revision: current.revision, setSave: {
        ...binding, mode: 'custom', options: { preset: 'custom', model: 'voyage-context-3', memoryBudget: 250, rerankModel: null },
    } });
    assert.equal(custom.code, 200, custom.data.message);
    assert.deepEqual(custom.data.saves[0], {
        ...binding, mode: 'custom', options: { preset: 'custom', model: 'voyage-context-3', memoryBudget: 250, rerankModel: null,
            dimensions: 1024, rerankTopK: 12, rerankTruncation: false },
    });
    const before = await workspace('view', {}, custom.data.revision);
    assert.equal(before.data.history.configuredModel, 'voyage-context-3');
    assert.equal(before.data.history.effectiveModel, 'voyage-context-3');
    assert.equal(await plugin.provideNarratorRecall(input) !== null, true);
    const ws = await workspace('view', {}, custom.data.revision);
    assert.equal(ws.code, 200, ws.data.message);
    assert.equal(ws.data.status.mode, 'custom');
    assert.equal(ws.data.status.effective.model, 'voyage-context-3');
    assert.equal(ws.data.status.effective.memoryBudget, 250);
    assert.equal(ws.data.history.model, 'voyage-context-3');
});

test('settings retain a save-level exclusion and normalize a legacy explicit-only grant', async t => {
    const { root, binding, settings } = await fixture(t);
    const stateDir = path.join(root, '.multihog-voyage');
    await mkdir(stateDir, { recursive: true });
    const legacyBinding = { ...binding, model: 'voyage-context-3', memoryBudget: 600, rerankModel: null };
    await writeFile(path.join(stateDir, 'settings.json'), JSON.stringify({
        revision: 8, key: 'synthetic-secret', saves: [legacyBinding],
    }));
    const legacy = (await settings()).data;
    assert.equal(legacy.recallPreference, false);
    assert.deepEqual(legacy.saves, [{ ...binding, mode: 'custom', options: {
        preset: 'custom', model: 'voyage-context-3', memoryBudget: 600, rerankModel: null,
        dimensions: 1024, rerankTopK: 12, rerankTruncation: false,
    } }]);
    const off = await settings({ revision: 8, setSave: { ...binding, mode: 'off' } });
    assert.equal(off.code, 200, off.data.message);
    assert.equal(off.data.saves[0].mode, 'off');
    assert.ok(off.data.disabledChatIds.includes(binding.chatId));
    const inherited = await settings({ revision: 9, setSave: { ...binding, mode: 'inherit' } });
    assert.equal(inherited.code, 200, inherited.data.message);
    assert.equal(inherited.data.saves.length, 1);
    assert.equal(inherited.data.saves[0].mode, 'inherit');
    assert.ok(!inherited.data.disabledChatIds.includes(binding.chatId));
    assert.equal(inherited.data.recallPreference, false);
});

test('primary settings retain the predecessor schema while prices and presets round-trip separately', async t => {
    const { root, binding, settings } = await fixture(t);
    const initial = (await settings()).data;
    const byModel = { ...initial.prices.byModel, 'voyage-context-4': 1.25, 'rerank-3-lite': 2.5 };
    const configured = await settings({ revision: initial.revision,
        options: { preset: 'high-recall', model: 'voyage-context-4', memoryBudget: 4000, rerankModel: 'rerank-3' }, prices: { byModel } });
    assert.equal(configured.code, 200, configured.data.message);
    const optedOut = await settings({ revision: configured.data.revision, setSave: { ...binding, mode: 'off' } });
    assert.equal(optedOut.code, 200, optedOut.data.message);
    const grant = { chatId: randomUUID(), ownerKey: 'Synthetic Archivist', scenarioId: randomUUID(), model: 'voyage-context-3', memoryBudget: 700, rerankModel: null };
    const enabled = await settings({ revision: optedOut.data.revision, defaultRecall: false, enable: grant });
    assert.equal(enabled.code, 200, enabled.data.message);

    const stateDir = path.join(root, '.multihog-voyage');
    const core = JSON.parse(await readFile(path.join(stateDir, 'settings.json'), 'utf8'));
    assert.deepEqual(Object.keys(core).sort(), ['revision', 'key', 'saves', 'defaultRecall', 'disabledChatIds', 'options'].sort());
    assert.equal(core.key, 'synthetic-secret');
    assert.equal(core.defaultRecall, false);
    assert.deepEqual(core.disabledChatIds, [binding.chatId]);
    assert.deepEqual(core.options, { model: 'voyage-context-4', memoryBudget: 4000, rerankModel: 'rerank-3' });
    assert.deepEqual(core.saves, [grant]);
    assert.equal(Object.hasOwn(core, 'prices'), false);
    assert.equal(Object.hasOwn(core.options, 'preset'), false);
    assert.equal(Object.hasOwn(core.saves[0], 'preset'), false);
    assert.deepEqual(enabled.data.options, { preset: 'high-recall', model: 'voyage-context-4', memoryBudget: 4000, rerankModel: 'rerank-3',
        dimensions: 1024, rerankTopK: 12, rerankTruncation: false });
    assert.equal(enabled.data.saves.find(save => save.chatId === grant.chatId).options.preset, 'custom');
    assert.deepEqual(enabled.data.prices.byModel, byModel);
    assert.equal(enabled.data.pricesAvailable, true);

    const pricing = JSON.parse(await readFile(path.join(stateDir, 'pricing.json'), 'utf8'));
    assert.equal(pricing.schema, 1);
    assert.equal(pricing.pending, null);
    assert.equal(pricing.committed.revision, core.revision);
    assert.equal(pricing.committed.settingsDigest.length, 64);
    assert.deepEqual(pricing.committed.prices.byModel, byModel);
});

test('pricing write failures do not block core settings or activate a failed primary write', async t => {
    const { root, settings } = await fixture(t);
    const initial = (await settings()).data;
    const byModel = { ...initial.prices.byModel, 'voyage-context-4': 3.75 };
    const priced = await settings({ revision: initial.revision, prices: { byModel } });
    assert.equal(priced.code, 200, priced.data.message);
    const dir = path.join(root, '.multihog-voyage');
    const pricingPending = path.join(dir, 'pricing.json.pending');
    await mkdir(pricingPending);
    const coreOnly = await settings({ revision: priced.data.revision, key: 'synthetic-rotated-secret' });
    assert.equal(coreOnly.code, 200, coreOnly.data.message);
    assert.match(coreOnly.data.priceWarning, /Other settings were saved/);
    assert.equal(coreOnly.data.hasKey, true);
    assert.equal(coreOnly.data.prices.byModel['voyage-context-4'], 3.75);
    await rm(pricingPending, { recursive: true, force: true });

    const before = (await settings()).data;
    const settingsPending = path.join(dir, 'settings.json.pending');
    await mkdir(settingsPending);
    const changed = { ...byModel, 'voyage-context-4': 9.5 };
    const failed = await settings({ revision: before.revision, key: 'synthetic-failed-write-secret', prices: { byModel: changed } });
    assert.equal(failed.code, 503);
    const after = (await settings()).data;
    assert.equal(after.revision, before.revision);
    assert.equal(after.hasKey, true);
    assert.equal(after.prices.byModel['voyage-context-4'], 3.75);
    const disk = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8'));
    assert.equal(disk.key, 'synthetic-rotated-secret');
    assert.equal(disk.revision, before.revision);
    await rm(settingsPending, { recursive: true, force: true });

    const retry = await settings({ revision: before.revision, key: 'synthetic-failed-write-secret', prices: { byModel: changed } });
    assert.equal(retry.code, 200, retry.data.message);
    assert.equal(retry.data.hasKey, true);
    assert.equal(retry.data.prices.byModel['voyage-context-4'], 9.5);
});
test('disconnected selected save remains locally inspectable and clear preserves imported sources', async t => {
    const { settings, workspace, requests } = await fixture(t);
    const current = (await workspace('view')).data;
    const added = await workspace('text.put', { version: current.library.version, kind: 'lore', title: 'Test record',
        text: 'Synthetic record remains local.', active: true, priority: 2 });
    assert.equal(added.code, 200, added.data.message);
    const built = await workspace('text.migrate', { version: added.data.library.version, model: 'voyage-4', confirmed: true });
    assert.equal(built.code, 200, built.data.message);
    const before = requests.length;
    const fresh = (await settings()).data;
    const disconnected = await settings({ revision: fresh.revision, key: null });
    assert.equal(disconnected.code, 200, disconnected.data.message);
    const offlineView = await workspace('view', {}, disconnected.data.revision);
    assert.equal(offlineView.code, 200, offlineView.data.message);
    assert.equal(offlineView.data.status.connection, 'disconnected');
    assert.equal(offlineView.data.library.documents[0].text, 'Synthetic record remains local.');
    assert.equal(offlineView.data.library.storage.text.fileBytes > 0, true);
    const exported = await workspace('text.export', { version: offlineView.data.library.version }, disconnected.data.revision);
    assert.equal(exported.code, 200, exported.data.message);
    assert.match(JSON.stringify(exported.data.result), /Synthetic record remains local/);
    const cleared = await workspace('text.clear', { version: offlineView.data.library.version, confirmed: true }, disconnected.data.revision);
    assert.equal(cleared.code, 200, cleared.data.message);
    assert.equal(cleared.data.library.documents[0].text, 'Synthetic record remains local.');
    assert.equal(cleared.data.library.text.progress.status, 'needs-migration');
    const denied = await workspace('text.search', { query: 'synthetic' }, disconnected.data.revision);
    assert.equal(denied.code, 403);
    assert.equal(requests.length, before);
});

test('synthetic connection test sends one generic query only after confirmed current settings', async t => {
    const { requests, requestRoute, settings } = await fixture(t);
    const current = (await settings()).data;
    const stale = await requestRoute('POST', 'test', { revision: current.revision - 1, confirmed: true });
    assert.equal(stale.code, 409);
    assert.equal(requests.length, 0);
    const unconfirmed = await requestRoute('POST', 'test', { revision: current.revision });
    assert.equal(unconfirmed.code, 400);
    assert.equal(requests.length, 0);
    const passed = await requestRoute('POST', 'test', { revision: current.revision, confirmed: true });
    assert.equal(passed.code, 200, passed.data.message);
    assert.equal(passed.data.status, 'passed');
    assert.equal(passed.data.model, 'voyage-4');
    assert.equal(passed.data.usage.totalTokens, 7);
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.endsWith('/embeddings'));
    assert.deepEqual(requests[0].body.input, ['Synthetic Voyage connection test.']);
    assert.equal(requests[0].body.input_type, 'query');
    assert.doesNotMatch(JSON.stringify(passed.data), /synthetic-secret|private detail/);
});

test('synthetic connection test faults are actionable and never include provider bodies', async t => {
    const { requestRoute, settings } = await fixture(t, { failTest: true });
    const current = (await settings()).data;
    const failed = await requestRoute('POST', 'test', { revision: current.revision, confirmed: true });
    assert.equal(failed.code, 502);
    assert.equal(failed.data.status, 'failed');
    assert.equal(failed.data.code, 'unauthorized');
    assert.doesNotMatch(JSON.stringify(failed.data), /synthetic-secret|private detail/);
});

test('newer settings during the opt-in connection test discard the result without a retry', async t => {
    const { control, requests, requestRoute, settings } = await fixture(t);
    const current = (await settings()).data;
    const waiting = Promise.withResolvers();
    const resume = Promise.withResolvers();
    control.beforeTest = async () => { waiting.resolve();await resume.promise; };
    const pending = requestRoute('POST', 'test', { revision: current.revision, confirmed: true });
    await waiting.promise;
    const changed = await settings({ revision: current.revision, key: 'different-synthetic-key' });
    assert.equal(changed.code, 200);
    resume.resolve();
    const result = await pending;
    assert.equal(result.code, 409);
    assert.equal(result.data.code, 'settings_changed');
    assert.equal(requests.length, 1);
});

test('per-save mismatch and disconnected key never reuse a stale explicit grant or call the provider', async t => {
    const { root, binding, input, requests, settings, workspace, plugin } = await fixture(t);
    const initial = (await settings()).data;
    const prices = initial.prices;
    const configured = await settings({ revision: initial.revision, defaultRecall: false,
        setSave: { ...binding, mode: 'custom', options: { preset: 'custom', model: 'voyage-context-3', memoryBudget: 500, rerankModel: null } } });
    assert.equal(configured.code, 200, configured.data.message);
    requests.length = 0;
    const changedBinding = { ...binding, ownerKey: 'Different Guide', scenarioId: randomUUID() };
    const changedInput = { ...input, ...changedBinding };
    assert.equal(await plugin.provideNarratorRecall(changedInput), null);
    assert.equal(requests.length, 0);
    const mismatch = await workspace('view', { binding: changedBinding }, configured.data.revision);
    assert.equal(mismatch.code, 200, mismatch.data.message);
    assert.equal(mismatch.data.status.mode, 'binding-mismatch');
    assert.equal(mismatch.data.status.eligibility, 'binding-mismatch');
    assert.equal(mismatch.data.status.effective, null);
    const explicitlyCleared = await settings({ revision: configured.data.revision, disable: binding.chatId });
    assert.equal(explicitlyCleared.code, 200, explicitlyCleared.data.message);
    requests.length = 0;
    const disconnected = await settings({ revision: explicitlyCleared.data.revision, key: null });
    assert.equal(disconnected.code, 200, disconnected.data.message);
    const local = await workspace('view', { binding: changedBinding }, disconnected.data.revision);
    assert.equal(local.code, 200, local.data.message);
    assert.equal(local.data.status.connection, 'disconnected');
    assert.equal(local.data.status.eligibility, 'missing-key');
    assert.deepEqual(local.data.status.lastLookup.returnedPassages, undefined);
    assert.equal(requests.length, 0);
    assert.deepEqual(prices.byModel['voyage-context-4'], null);
    assert.ok(path.isAbsolute(root));
});

test('an explicit grant for one save does not transfer to another save when inheritance is off', async t => {
    const { binding, input, requests, settings, workspace, plugin } = await fixture(t);
    const current = (await settings()).data;
    const first = await settings({ revision: current.revision, defaultRecall: false,
        setSave: { ...binding, mode: 'custom', options: { preset: 'custom', model: 'voyage-context-4', memoryBudget: 720, rerankModel: null } } });
    assert.equal(first.code, 200, first.data.message);
    requests.length = 0;
    const otherBinding = { ...binding, chatId: randomUUID() };
    const otherInput = { ...input, ...otherBinding, runId: randomUUID() };
    assert.equal(await plugin.provideNarratorRecall(otherInput), null);
    assert.equal(requests.length, 0);
    const other = await workspace('view', { binding: otherBinding }, first.data.revision);
    assert.equal(other.code, 200, other.data.message);
    assert.equal(other.data.status.eligibility, 'not-enabled');
    assert.equal(other.data.status.effective, null);
    assert.equal((await settings()).data.saves.find(save => save.chatId === binding.chatId).mode, 'custom');
    assert.equal(typeof await plugin.provideNarratorRecall(input), 'string');
    assert.ok(requests.length > 0);
});

test('stale settings revisions return current values and make no partial edit', async t => {
    const { settings, workspace } = await fixture(t);
    const current = (await settings()).data;
    const conflict = await settings({ revision: current.revision - 1, defaultRecall: false });
    assert.equal(conflict.code, 409);
    assert.equal(conflict.data.current.revision, current.revision);
    assert.equal(conflict.data.current.recallPreference, current.recallPreference);
    assert.equal((await settings()).data.recallPreference, current.recallPreference);
    const staleWorkspace = await workspace('view', {}, current.revision - 1);
    assert.equal(staleWorkspace.code, 409);
});

test('incomplete usage retains known and priced subtotals without inventing a complete estimate', async t => {
    const { root, input, settings, workspace, plugin } = await fixture(t);
    const current = (await settings()).data;
    const priced = await settings({ revision: current.revision, prices: { byModel: { 'voyage-context-4': 1.25 } } });
    assert.equal(priced.code, 200);
    await plugin.provideNarratorRecall(input);
    const caches = path.join(root, '.multihog-voyage', 'caches');
    const file = path.join(caches, (await fs.readdir(caches))[0], 'usage.json');
    async function usage(...rows) {
        const operations = Object.fromEntries(rows.map(row => [row.model + '|' + row.operation, row]));
        await writeFile(file, JSON.stringify({ schema: 1, operations }));
        return (await workspace('view', {}, priced.data.revision)).data.usage;
    }
    const known = { model: 'voyage-context-4', operation: 'contextualized embeddings', requests: 3, failures: 1,
        tokens: 80, unknownTokenRequests: 1, latencyMs: 125 };
    const other = { ...known, model: 'rerank-3-lite', operation: 'rerank', requests: 1, tokens: 10, failures: 0, unknownTokenRequests: 0 };
    const mixed = await usage(known, other);
    assert.equal(mixed.tokens, null);
    assert.equal(mixed.knownTokens, 90);
    assert.equal(mixed.unknownTokenRequests, 1);
    assert.equal(mixed.unpricedRequests, 1);
    assert.equal(mixed.estimatedCostUsd, null);
    assert.equal(mixed.knownCostUsd, 0.0001);
    const unknown = await usage({ ...known, tokens: 0, unknownTokenRequests: 3 });
    assert.equal(unknown.knownTokens, null);
    assert.equal(unknown.knownCostUsd, null);
    const empty = await usage();
    assert.equal(empty.knownTokens, 0);
    assert.equal(empty.knownCostUsd, 0);
    const zero = await usage({ ...known, tokens: 0, unknownTokenRequests: 0 });
    assert.equal(zero.knownTokens, 0);
    assert.equal(zero.estimatedCostUsd, 0);
});

test('usage, configured prices and returned passages are scoped to the selected save', async t => {
    const { input, settings, workspace, plugin } = await fixture(t);
    const current = (await settings()).data;
    const byModel = { ...current.prices.byModel, 'voyage-context-4': 1.25, 'rerank-3-lite': 2.5 };
    const priced = await settings({ revision: current.revision, prices: { byModel } });
    assert.equal(priced.code, 200, priced.data.message);
    const passages = await plugin.provideNarratorRecall(input);
    assert.equal(typeof passages, 'string');
    const view = await workspace('view', {}, priced.data.revision);
    assert.equal(view.code, 200, view.data.message);
    const returned = view.data.status.lastLookup.returnedPassages;
    assert.ok(Array.isArray(returned) && returned.length > 0);
    assert.ok(returned.every(row => row.sourceType === 'history' && typeof row.text === 'string'));
    assert.equal(view.data.status.outcomeBasis, 'Voyage passages returned to the host extension. Host acceptance is not reported.');
    assert.equal(view.data.usage.available, true);
    assert.equal(view.data.usage.operations['voyage-context-4|contextualized embeddings'].tokens, 26);
    assert.equal(view.data.usage.operations['rerank-3-lite|rerank'].tokens, 11);
    assert.equal(view.data.usage.estimatedCostUsd, 0.00006);
    assert.equal(view.data.status.lastLookup.latencyMs >= 0, true);
    assert.equal(view.data.status.lastLookup.cache.passageGroups >= 0, true);
    assert.equal(view.data.status.lastLookup.cache.reusedGroups + view.data.status.lastLookup.cache.indexedGroups,
        view.data.status.lastLookup.cache.passageGroups);
    assert.doesNotMatch(JSON.stringify((await settings()).data.lastRecall), /older|earlier|bridge|harbor/);
});

test('per-save cache efficiency distinguishes passage reuse from fresh embedding work', async t => {
    const { input, workspace, plugin } = await fixture(t);
    await plugin.provideNarratorRecall(input);
    const first = (await workspace('view')).data.status.lastLookup.cache;
    assert.ok(first.passageGroups > 0);
    assert.ok(first.indexedGroups > 0);
    await plugin.provideNarratorRecall(input);
    const second = (await workspace('view')).data.status.lastLookup.cache;
    assert.equal(second.passageGroups, first.passageGroups);
    assert.equal(second.indexedGroups, 0);
    assert.equal(second.reusedGroups, second.passageGroups);
    assert.equal(second.reuseRate, 1);
});

test('compare includes recent context only on the explicit confirmed request', async t => {
    const { input, requests, workspace, plugin } = await fixture(t);
    await plugin.provideNarratorRecall(input);
    requests.length = 0;
    const off = await workspace('compare', { query: 'Where is the marker?', rerankModel: null,
        includeRecentContext: false, recentContext: 'private recent detail', confirmed: true });
    assert.equal(off.code, 200, off.data.message);
    assert.equal(requests.some(row => JSON.stringify(row.body).includes('private recent detail')), false);
    requests.length = 0;
    const on = await workspace('compare', { query: 'Where is the marker?', rerankModel: null,
        includeRecentContext: true, recentContext: 'private recent detail', confirmed: true });
    assert.equal(on.code, 200, on.data.message);
    assert.equal(requests.some(row => JSON.stringify(row.body).includes('private recent detail')), true);
});

test('priority and active exclusions affect retrieval while export and clear preserve text and visual source data', async t => {
    const { binding, settings, workspace } = await fixture(t);
    const initial = (await workspace('view')).data;
    let view = (await workspace('text.put', { version: initial.library.version, id: '33333333-3333-4333-8333-333333333333',
        kind: 'reference', title: 'Low tier', text: 'low priority fact', active: true, priority: 0 })).data;
    view = (await workspace('text.put', { version: view.library.version, id: '44444444-4444-4444-8444-444444444444',
        kind: 'reference', title: 'High tier', text: 'high priority fact', active: true, priority: 3 })).data;
    view = (await workspace('text.put', { version: view.library.version, id: '55555555-5555-4555-8555-555555555555',
        kind: 'reference', title: 'Excluded', text: 'excluded fact', active: false, priority: 3 })).data;
    const indexed = await workspace('text.migrate', { version: view.library.version, model: 'voyage-4', confirmed: true });
    assert.equal(indexed.code, 200, indexed.data.message);
    const search = await workspace('text.search', { query: 'priority fact' });
    assert.equal(search.code, 200, search.data.message);
    assert.equal(search.data.result.results[0].title, 'High tier');
    assert.equal(search.data.result.results.some(row => row.title === 'Excluded'), false);
    const exported = await workspace('text.export', { version: search.data.library.version });
    assert.equal(exported.code, 200, exported.data.message);
    assert.match(exported.data.result.filename, /text-library/);
    assert.doesNotMatch(exported.data.result.content, /"vector"|synthetic-secret/);
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/t8kAAAAASUVORK5CYII=';
    const image = await workspace('visual.put', { version: search.data.library.version, title: 'Synthetic scene', image: png, confirmed: true });
    assert.equal(image.code, 200, image.data.message);
    const visualIndex = await workspace('visual.migrate', { version: image.data.library.version, model: 'voyage-multimodal-3.5', confirmed: true });
    assert.equal(visualIndex.code, 200, visualIndex.data.message);
    assert.equal(visualIndex.data.library.visual.enabled, true);
    const visualExport = await workspace('visual.export', { version: visualIndex.data.library.version });
    assert.equal(visualExport.code, 200, visualExport.data.message);
    assert.match(visualExport.data.result.content, /Synthetic scene/);
    const current = (await settings()).data;
    const disconnected = await settings({ revision: current.revision, key: null });
    assert.equal(disconnected.code, 200, disconnected.data.message);
    const offlineView = await workspace('view', {}, disconnected.data.revision);
    const textClear = await workspace('text.clear', { version: offlineView.data.library.version, confirmed: true }, disconnected.data.revision);
    assert.equal(textClear.code, 200, textClear.data.message);
    assert.equal(textClear.data.library.documents.length, 3);
    assert.equal(textClear.data.library.text.progress.status, 'needs-migration');
    const visualClear = await workspace('visual.clear', { version: textClear.data.library.version, confirmed: true }, disconnected.data.revision);
    assert.equal(visualClear.code, 200, visualClear.data.message);
    assert.equal(visualClear.data.library.images.length, 1);
    assert.equal(visualClear.data.library.visual.progress.status, 'needs-migration');
    assert.equal(visualClear.data.library.visual.enabled, true);
    assert.equal(binding.chatId.length > 0, true);
});

test('stopping during the last preference read returns no passage or success receipt', { timeout: 5000 }, async t => {
    const { input, requests, workspace, plugin } = await fixture(t);
    const controller = new AbortController();
    input.signal = controller.signal;
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    t.mock.method(fs, 'readFile', async (file, ...args) => {
        if (path.basename(file) === 'history-preferences.json' && requests.some(row => row.body.documents)) {
            entered.resolve();
            await resume.promise;
        }
        return readFile(file, ...args);
    });
    const pending = plugin.provideNarratorRecall(input);
    try {
        await Promise.race([entered.promise, pending.then(() => assert.fail('Post-rerank preference read missing'))]);
        controller.abort();
    } finally {
        resume.resolve();
    }
    assert.equal(await pending, null);
    const last = (await workspace('view')).data.status.lastLookup;
    assert.equal(last.code, 'cancelled');
    assert.equal(last.returnedPassages, undefined);
});

test('mixed-source shortlist keeps relevant prioritized chat ahead of ordinary references in Preview and Send', async t => {
    const { input, requests, workspace, plugin } = await fixture(t);
    input.history = Array.from({ length: 11 }, (_, ordinal) => ({ ...input.history[1], messageId: randomUUID(), ordinal, text: 'old clue ' + ordinal }));
    input.currentInput.ordinal = input.history.length;
    await plugin.provideNarratorRecall(input);
    let view = (await workspace('view')).data;
    const keys = view.status.lastLookup.returnedPassages.slice(-7).map(row => row.historyKey);
    assert.equal(keys.length, 7);
    for (const historyKey of keys) {
        const response = await workspace('history.preference', { choice: 'priority', historyKey,
            historyVersion: view.history.version, preferenceRevision: view.history.preferences.revision });
        assert.equal(response.code, 200, response.data.message);
        view = response.data;
    }
    for (let i = 0;i < 8;i++) {
        const response = await workspace('text.put', { kind: 'lore', title: 'Note ' + i, text: 'note ' + i, active: true, version: view.library.version });
        assert.equal(response.code, 200, response.data.message);
        view = response.data;
    }
    const indexed = await workspace('text.migrate', { version: view.library.version, model: 'voyage-4', confirmed: true });
    assert.equal(indexed.code, 200, indexed.data.message);
    const check = rows => {
        assert.equal(rows.length, 12);
        assert.ok(rows.some(row => row.sourceType === 'reference'));
        assert.deepEqual(rows.slice(0, 7).map(row => row.historyKey), keys);
    };
    const comparison = await workspace('compare', { confirmed: true, query: 'clues', model: 'rerank-3-lite' });
    assert.equal(comparison.code, 200, comparison.data.message);
    const content = await plugin.provideNarratorRecall({ ...input, runId: randomUUID() });
    const latest = (await workspace('view')).data.status.lastLookup;
    assert.match(content, /old clue 0/);
    assert.ok(requests.at(-1).body.documents.some(text => text.includes('old clue 0')));
    check(latest.returnedPassages);
    check(comparison.data.result.baseline);
    check(comparison.data.result.fitted);
});

test('queued preparation drops an inactive or reselected save before transport and frees the slot', { timeout: 12000 }, async t => {
    const makeSave = async () => {
        const checked = Promise.withResolvers();
        let reads = 0;
        let active;
        const f = await fixture(t, { readActiveChatHistory: async () => {
            // The route reads the initial snapshot and verifies it again immediately
            // before waiting for automatic document capacity.
            if (++reads === 2) checked.resolve();
            return active;
        } });
        active = { binding: f.binding, chatRevision: 7, messages: f.input.history };
        return { ...f, checked: checked.promise, warm: () => f.requestRoute('POST', 'warm', { chatId: f.binding.chatId }),
            deactivate: () => { active = null; },
            reselect: () => { active.messages[1] = { ...active.messages[1], variantId: randomUUID() }; } };
    };
    const gate = Promise.withResolvers();
    const holders = await Promise.all(Array.from({ length: 3 }, makeSave));
    const entered = holders.map(() => Promise.withResolvers());
    holders.forEach((save, i) => {
        save.control.beforeDocument = async () => { entered[i].resolve();await gate.promise; };
    });
    const held = holders.map(save => save.warm());
    const stale = await Promise.all([makeSave(), makeSave()]);
    const follower = await makeSave();
    const waiting = [];
    try {
        await Promise.all(entered.map(item => item.promise));
        for (const save of stale) {
            waiting.push(save.warm());
            await save.checked;
        }
        await new Promise(resolve => setImmediate(resolve));
        stale[0].deactivate();
        stale[1].reselect();
        waiting.push(follower.warm());
        await follower.checked;
    } finally {
        gate.resolve();
    }
    const results = await Promise.all(waiting);
    assert.ok((await Promise.all(held)).every(result => result.data.status === 'complete'));
    assert.equal(results[2].data.status, 'complete');
    assert.equal(follower.requests.length, 1);
    for (const [i, save] of stale.entries()) {
        assert.equal(results[i].code, 409);
        assert.equal(results[i].data.code, 'source-changed');
        assert.equal(save.requests.length, 0, 'stale queued save reached the transport');
        const cacheRoot = path.join(save.root, '.multihog-voyage', 'caches');
        const entries = await fs.readdir(cacheRoot, { recursive: true });
        const stateFile = entries.find(name => name.endsWith(path.sep + 'state.json'));
        assert.ok(stateFile);
        const state = JSON.parse(await readFile(path.join(cacheRoot, stateFile), 'utf8'));
        assert.equal(state.scopes[0].memory.groups.length, 0);
        assert.equal(entries.some(name => name.startsWith('raw-memory-progress' + path.sep) ||
            name.includes(path.sep + 'raw-memory-progress' + path.sep)), false);
    }
});
