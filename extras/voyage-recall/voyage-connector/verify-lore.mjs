import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
if (!process.env.STCS_MULTIHOG_STOCK_ROOT) throw Error('Provide an isolated MultiHog installation with the candidate Voyage plugin.');
const host = path.resolve(process.env.STCS_MULTIHOG_STOCK_ROOT);
const load = file => import(pathToFileURL(path.join(host, file)));
(await load('src/util.js')).setConfigFilePath(path.join(host, 'default/config.yaml'));
const { createPlugin } = await load('plugins/voyage-recall/index.mjs');

async function fixture(t, { count = 1, onRequest, reverseRank = false } = {}) {
    const root = await mkdtemp(path.join(tmpdir(), 'voyage-service-inspector-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dirs = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
    const { AppStateRepository } = await load('src/app-state/repository.js');
    const { ChatStateRepository } = await load('src/chat-state/repository.js');
    const L = await load('src/lorebooks/registry.js');
    const M = await load('src/multihog/registry.js');
    const app = new AppStateRepository(root);
    const books = L.initializeLorebookRoot(root, dirs.worlds);
    const chats = new ChatStateRepository(dirs, { importExisting: false, reconcileProjections: false });
    M.initializeMultihogRoot(root, { chats, lore: books });
    const { chatId } = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Test', mutationId: 'create', messages: [{ is_user: false, mes: 'Dock' }] });
    const seed = books.commitEntries({ scopeId: chatId, chatId, mutationId: 'seed', operations: [
        ...Array.from({ length: count }, (_, i) => ({ op: 'create', book: 'Harbor', category: 'NPC', label: 'Pilot ' + i, content: 'The pilot holds the brass map. ' + i })),
        { op: 'create', book: 'Harbor', category: 'NPC', label: 'Stranger', content: 'Excluded-item-xyz.' }] });
    const activate = keys => books.saveScopeState({ scopeId: chatId, chatId, mutationId: randomUUID(), expectedRevision: books.getScopeState(chatId).revision, state: { ...keys, campaignBooks: ['Harbor'] } });
    activate({ pinnedRouterKeys: seed.created.slice(0, count).map(row => row.id) });
    const binding = { chatId, ownerKey: 'fixture', scenarioId: null };
    const cleanup = () => { M.closeMultihogRepository(root);L.closeLorebookRepository(root); chats.close();app.close(); };
    const row = (ordinal, text) => ({ messageId: randomUUID(), ordinal, text, revision: 1,
        variantId: null, role: ordinal % 2 ? 'assistant' : 'user', speaker: ordinal % 2 ? 'Guide' : 'Player' });
    const input = { ...binding, userRoot: root, chatRevision: 1, runId: randomUUID(),
        signal: new AbortController().signal, fitsWithin: (text, tokens) => text.length <= tokens,
        history: ['older event one', 'older event two', 'recent context one', 'recent context two'].map((text, i) => row(i, text)),
        currentInput: row(4, 'What changed?') };
    const requests = [];
    const vector = [1, ...Array(1023).fill(0)];
    const request = async (url, options) => {
        const body = JSON.parse(options.body);
        requests.push({ url: String(url), body });
        await onRequest?.(options.signal, body);
        if (String(url).endsWith('/rerank')) {
            return Response.json({ data: body.documents.map((_, index) => ({ index: reverseRank ? body.documents.length - index - 1 : index, relevance_score: 0.9 })), usage: { total_tokens: 11 } });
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
    let plugin;
    function reopen() {
        plugin = createPlugin({ request });
        plugin.init({
            get: (route, handler) => { routes['GET' + route] = handler; },
            post: (route, handler) => { routes['POST' + route] = handler; },
        });
    }
    reopen();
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
    return { root, input, requests, workspace, settings, get plugin() { return plugin; }, reopen, cleanup, activate, seed };
}

test('real installed plugin uses the actual account-scoped books and suppresses duplicate native lore', async t => {
    const x = await fixture(t);
    try {
        const current = await x.workspace('view');
        assert.equal(current.code, 200);
        const { lore } = current.data;
        assert.equal(lore.available, true, lore.message);
        assert.equal(lore.books.length, 1);
        assert.equal(lore.books[0].count, 1);
        assert.equal(x.requests.length, 0);
        const opt = await x.workspace('lore.select', { version: lore.version, bookIds: [lore.books[0].id] });
        assert.equal(opt.code, 200);
        let latest;
        for (let i = 0;i < 20;i++) { latest = (await x.workspace('view')).data.lore; if (latest.indexed === 1) break; }
        assert.equal(latest.indexed, 1, latest.status);
        assert(!JSON.stringify(x.requests).includes('Excluded-item-xyz'));
        const first = await x.plugin.provideNarratorRecall(x.input);
        assert.match(first, /brass map/);
        x.activate({ activeRouterKeys: [x.seed.created[0].id] });
        const second = await x.plugin.provideNarratorRecall({ ...x.input, runId: randomUUID() });
        assert.doesNotMatch(second || '', /brass map/);
        assert(!JSON.stringify(x.requests).includes('Excluded-item-xyz'));
    } finally { await x.plugin.exit();x.cleanup(); }
});
test('plugin shutdown cancels the first batch, drains it and never publishes or starts the next batch', { timeout: 15000 }, async t => {
    const first = Promise.withResolvers();
    const release = Promise.withResolvers();
    const x = await fixture(t, { count: 17, onRequest: signal => {
        first.resolve(signal);
        return release.promise; // A transport can still reply after cancellation.
    } });
    try {
        const { lore } = (await x.workspace('view')).data;
        assert.equal(lore.books[0].count, 17);
        const saved = await x.workspace('lore.select', { version: lore.version, bookIds: [lore.books[0].id] });
        assert.equal(saved.code, 200);
        const signal = await first.promise;
        assert.equal(signal.aborted, false);
        assert.equal(x.requests[0].body.input.length, 16);
        let stopped = false;
        const closing = x.plugin.exit().then(() => { stopped = true; });
        await new Promise(resolve => setImmediate(resolve));
        const observed = { aborted: signal.aborted, stopped };
        release.resolve();
        await closing;
        assert.deepEqual(observed, { aborted: true, stopped: false });
        assert.equal(stopped, true);
        assert.equal(x.requests.length, 1);
        const { glob, readFile } = await import('node:fs/promises');
        const indexes = await Array.fromAsync(glob('.multihog-voyage/caches/*/active-lore.json', { cwd: x.root }));
        assert.equal(indexes.length, 1);
        const index = JSON.parse(await readFile(path.join(x.root, indexes[0]), 'utf8'));
        assert.deepEqual(index.rows, []);
        assert.deepEqual(index.selected, [lore.books[0].id]);
    } finally {
        release.resolve();
        await x.plugin.exit();
        x.cleanup();
    }
});

test('a visual rebuild sends only included images and cannot restore a disabled vector', async t => {
    const x = await fixture(t);
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/t8kAAAAASUVORK5CYII=';
    try {
        let view = (await x.workspace('view')).data.library;
        async function edit(action, fields) {
            const res = await x.workspace(action, { version: view.version, ...fields });
            assert.equal(res.code, 200, res.data?.message);
            view = res.data.library;
            return res.data.result;
        }
        await edit('visual.put', { title: 'Private harbor', image: png, confirmed: true });
        await edit('visual.put', { title: 'Public square', image: png, confirmed: true });
        const [hidden, visible] = view.images;
        const rebuild = () => edit('visual.migrate', { model: 'voyage-multimodal-3.5', confirmed: true });
        await rebuild();
        assert.match(JSON.stringify(x.requests), /Private harbor/);
        await edit('visual.configure', { id: hidden.id, active: false });
        x.requests.length = 0;
        await rebuild();
        const sent = JSON.stringify(x.requests);
        assert.match(sent, /Public square/);
        assert.equal(sent.includes('Private harbor'), false, 'Excluded image entered the rebuild request.');
        const { index } = JSON.parse((await edit('visual.export', { includeIndex: true })).content);
        assert.deepEqual(index.rows.map(row => row.id), [visible.id]);
        assert.equal(index.rows[0].vector.length, 1024);
        assert.equal(view.images.length, 2);
    } finally { await x.plugin.exit(); x.cleanup(); }
});

const sendTurn = x => x.plugin.provideNarratorRecall({ ...x.input, runId: randomUUID() });
const inspect = async x => (await x.workspace('view')).data;
const preference = (x, view, historyKey, choice) => x.workspace('history.preference', {
    historyVersion: view.history.version, preferenceRevision: view.history.preferences.revision, historyKey, choice,
});
const passage = (view, text) => view.status.lastLookup.returnedPassages.find(row => row.text.includes(text));

test('passage corrections apply before the shortlist, persist across restart, and undo without modifying chat', async t => {
    let failRerank = false;
    const x = await fixture(t, { reverseRank: true, onRequest: (_, body) => { if (failRerank && body.documents) throw Error('reranker unavailable'); } });
    try {
        await sendTurn(x);
        const start = await inspect(x);
        const first = passage(start, 'older event one').historyKey;
        assert.match(first, /^[a-f0-9]{64}$/);
        const chosen = await preference(x, start, first, 'priority');
        assert.equal(chosen.code, 200);
        assert.equal((await preference(x, start, first, 'exclude')).code, 409);
        x.input.history.push(...Array.from({ length: 15 }, (_, i) => ({ ...x.input.history[1], messageId: randomUUID(), ordinal: i + 4, text: 'event-' + (10 + i) })));
        x.input.currentInput.ordinal = x.input.history.length;
        const original = structuredClone(x.input.history);
        const result = await sendTurn(x);
        assert.match(result, /^Player \(user\): older event one/);
        assert.doesNotMatch(result, /event-11/);
        const long = await inspect(x);
        const newest = passage(long, 'event-22').historyKey;
        assert.equal((await preference(x, long, newest, 'exclude')).code, 200);
        const before = x.requests.length;
        const updated = await sendTurn(x);
        assert.doesNotMatch(updated, /event-22/);
        assert.match(updated, /event-11/);
        const reranking = x.requests.slice(before).find(r => r.body.documents)?.body.documents;
        assert.equal(reranking.length, 12);
        assert(!reranking.some(text => text.includes('event-22')));
        assert(!updated.includes(first));
        const compare = await x.workspace('compare', { confirmed: true, query: 'event', model: 'rerank-3-lite' });
        assert.equal(compare.code, 200);
        assert.equal(compare.data.result.fitted[0].historyKey, first);
        assert(!JSON.stringify(compare.data.result).includes('event-22'));
        assert.deepEqual(x.input.history, original);
        await x.plugin.exit();
        await x.reopen();
        failRerank = true;
        const fallback = await sendTurn(x);
        assert.match(fallback, /^Player \(user\): older event one/);
        assert.doesNotMatch(fallback, /event-22/);
        assert.equal((await inspect(x)).status.lastLookup.status, 'degraded');
        const other = { ...x.input, chatId: randomUUID(), runId: randomUUID() };
        assert.match(await x.plugin.provideNarratorRecall(other), /event-22/);
        const foreign = await x.workspace('view', { binding: { chatId: other.chatId, ownerKey: other.ownerKey, scenarioId: null } });
        assert.deepEqual(foreign.data.history.preferences.items, []);
        const restore = await preference(x, await inspect(x), newest, 'default');
        assert.equal(restore.code, 200);
        assert.match(await sendTurn(x), /event-22/);
    } finally { await x.plugin.exit();x.cleanup(); }
});

test('passage rules follow one exact selected variant and can be undone offline after editing', async t => {
    const x = await fixture(t);
    try {
        const row = x.input.history[1];
        row.variantId = randomUUID();
        x.input.history.splice(2, 0, { ...row, ordinal: 2, messageId: randomUUID() });
        x.input.history.forEach((r, i) => r.ordinal = i);
        x.input.currentInput.ordinal = 5;
        await sendTurn(x);
        const start = await inspect(x);
        const key = passage(start, 'older event two').historyKey;
        assert.equal((await preference(x, start, key, 'exclude')).code, 200);
        await sendTurn(x);
        const sibling = await inspect(x);
        const duplicate = passage(sibling, 'older event two');
        assert.notEqual(duplicate.historyKey, key);
        assert.match(duplicate.title, /message 2/);
        x.input.history[2].variantId = randomUUID();
        await sendTurn(x);
        const changed = await inspect(x);
        assert.equal(changed.history.preferences.items[0].active, false);
        assert.notEqual(passage(changed, 'older event two').historyKey, key);
        assert.equal((await preference(x, changed, key, 'priority')).code, 409);
        const next = passage(changed, 'older event two').historyKey;
        assert.equal((await preference(x, changed, next, 'exclude')).code, 200);
        x.input.history[2].revision++;
        x.input.history[2].text = 'revised event two';
        assert.match(await sendTurn(x), /revised event two/);
        const before = x.requests.length;
        assert.equal((await x.settings({ revision: 1, key: null })).code, 200);
        const offline = await x.workspace('view', {}, 2);
        assert.equal(offline.data.status.connection, 'disconnected');
        const undo = await x.workspace('history.preference', { choice: 'default', historyKey: key, preferenceRevision: offline.data.history.preferences.revision }, 2);
        assert.equal(undo.code, 200);
        assert.deepEqual(undo.data.history.preferences.items.map(item => item.historyKey), [next]);
        assert.equal(x.requests.length, before);
    } finally { await x.plugin.exit();x.cleanup(); }
});

test('passage policy changes during reranking discard the old response without a retry', { timeout: 12000 }, async t => {
    const seen = Promise.withResolvers(), release = Promise.withResolvers();
    let hold = false;
    const x = await fixture(t, { onRequest: async (_, body) => { if (hold && body.documents) { seen.resolve();await release.promise; } } });
    try {
        await sendTurn(x);
        const view = await inspect(x);
        const key = passage(view, 'older event one').historyKey;
        hold = true;
        const delayed = sendTurn(x);
        await seen.promise;
        const count = x.requests.length;
        assert.equal((await preference(x, view, key, 'exclude')).code, 200);
        release.resolve();
        assert.equal(await delayed, null);
        assert.equal(x.requests.length, count);
        assert.doesNotMatch(await sendTurn(x), /older event one/);
    } finally { release.resolve();await x.plugin.exit();x.cleanup(); }
});
test('one part can be excluded without hiding another part of the same message', async t => {
    const x = await fixture(t);
    try {
        x.input.history[1].text = 'first-part-' + 'x'.repeat(1400) + 'last-part';
        x.input.fitsWithin = text => text.length <= 4000;
        await sendTurn(x);
        const view = await inspect(x);
        const first = passage(view, 'first-part-').historyKey;
        const second = passage(view, 'last-part').historyKey;
        assert.notEqual(first, second);
        const edit = await preference(x, view, first, 'exclude');
        assert.equal(edit.code, 200);
        const result = await sendTurn(x);
        assert.match(result, /last-part/);
        assert.doesNotMatch(result, /first-part-/);
        assert.equal(passage(await inspect(x), 'last-part').historyKey, second);
    } finally { await x.plugin.exit();x.cleanup(); }
});
