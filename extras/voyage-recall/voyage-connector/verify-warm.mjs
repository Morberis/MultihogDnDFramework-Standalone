// Run against a packaged plugin and the pinned host without a server, user files or a live API.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, copyFile, readFile, symlink, unlink } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const host = process.env.MULTIHOG_HOST_ROOT;
assert.ok(host && process.argv[2], 'Set MULTIHOG_HOST_ROOT to the isolated host and supply a built plugin index.mjs and optional message count.');
const artifact = path.resolve(process.argv[2]);
const load = file => import(pathToFileURL(path.join(host, file + '.js')).href);
(await load('src/util')).setConfigFilePath(path.join(host, 'default/config.yaml'));
const n = Object.assign({}, ...await Promise.all([
    'src/app-state/repository', 'src/lorebooks/repository', 'src/chat-state/repository',
    'src/multihog/registry', 'src/multihog/narrator-recall',
].map(load)));
const fixture = await mkdtemp(path.join(tmpdir(), 'mh-native-warm-'));
const root = path.join(fixture, 'synthetic');
const links = [];
let plugin, chats, lore, app;
const calls = [];
let unavailable = false;
async function request(url, options) {
    assert.ok(String(url).startsWith('https://api.voyageai.com/v1/'));
    const { model, input, inputs, input_type, documents } = JSON.parse(options.body);
    calls.push({ input_type, text: input || inputs || documents });
    const vec = () => [1, ...Array(1023).fill(0)];
    if (url.endsWith('/rerank')) return Response.json({ data: documents.map((_, index) => ({ index, relevance_score: 0.8 })) });
    if (url.endsWith('/embeddings')) return Response.json({ object: 'list', model,
        data: input.map((_, index) => ({ object: 'embedding', index, embedding: vec() })) });
    assert.ok(url.endsWith('/contextualizedembeddings'));
    if (unavailable && input_type === 'query') return Response.json({ error: 'Synthetic history failure' }, { status: 503 });
    return Response.json({ data: inputs.map((group, index) => ({ index, data: group.map((_, index) => ({ index, embedding: vec() })) })) });
}
globalThis.fetch = async () => { throw Error('Unexpected external request'); };
try {
    const dirs = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
    app = new n.AppStateRepository(root);
    lore = new n.LorebookRepository(root, { worldsDirectory: dirs.worlds });
    chats = new n.ChatStateRepository(dirs, { importExisting: false, reconcileProjections: false });
    const db = n.initializeMultihogRoot(root, { chats, lore });
    const params = { kind: 'character', ownerKey: 'Guide', metadata: { multihogScenario: { id: randomUUID() } } };
    const other = chats.createChat({ ...params, name: 'Earlier', mutationId: 'other', messages: [{ is_user: false, mes: 'EXCLUDED_EARLIER' }] });
    const rows = Array.from({ length: Number(process.argv[3] || 96) }, (_, i) => ({ is_user: i % 2 === 0, mes: 'The amber compass points home. Chapter ' + i + '.' }));
    rows[1] = { is_user: false, mes: 'The lantern is burning.\n<choices>\n1. EXCLUDED_MENU\n2. EXCLUDED_OTHER\n</choices>' };
    rows[2] = { is_user: true, mes: 'I take the selected path.' };
    rows[3] = { is_user: false, mes: '<choices>\nHere is an inscription.\n1. Written in ink.\n</choices>' };
    rows[4] = { is_user: true, mes: '  I examine the inscription.  ' };
    rows[5] = { is_user: false, mes: 'Listen.\n&lt;choices&gt;\n1. EXCLUDED_ESCAPED\n2. EXCLUDED_OPTION\n&lt;/choices&gt;' };
    rows[7] = { is_user: false, mes: 'EXCLUDED_PRIVATE', is_private: true };
    rows[9] = { is_user: false, mes: 'EXCLUDED_TOOL', extra: { is_tool_intermediary: true } };
    rows[21] = { is_user: false, mes: 'EXCLUDED_HIDDEN', extra: { is_hidden: true } };
    rows[15] = { is_user: false, mes: 'EXCLUDED_SUMMARY', extra: { summary: true } };
    const chat = chats.createChat({ ...params, name: 'Active', mutationId: 'active', messages: rows });
    lore.replaceBook('Helper', { entries: { 0: { uid: 0, comment: 'Helper', content: 'EXCLUDED_LORE.', extensions: { rpgCategory: 'NPC' } } } }, { scopeId: chat.chatId });
    const file = path.join(fixture, 'plugins/voyage-recall/index.mjs');
    await mkdir(path.dirname(file), { recursive: true });
    await copyFile(artifact, file);
    for (const name of ['src', 'public']) {
        await symlink(path.join(host, name), path.join(fixture, name), 'junction');
        links.push(path.join(fixture, name));
    }
    const digest = createHash('sha256').update(await readFile(file)).digest('hex');
    const mod = await import(pathToFileURL(file).href);
    plugin = mod.createPlugin({ request });
    const routes = new Map();
    const attach = method => (route, handler) => routes.set(method + route, handler);
    await plugin.init({ get: attach('GET'), post: attach('POST') });
    const run = async (route, body) => {
        const handler = routes.get((body ? 'POST' : 'GET') + route);
        assert.equal(typeof handler, 'function');
        let result;
        const res = { code: 200, set() { return this; }, status(code) { this.code = code;return this; }, json(data) { result = { code: this.code, data };return this; } };
        await handler({ session: { handle: 'tester' }, user: { profile: { handle: 'tester' }, directories: dirs }, body }, res);
        assert.ok(result, 'Handler did not respond');
        return result;
    };
    const warm = (chatId = chat.chatId) => run('/v1/warm', { chatId });
    const settings = async body => (await run('/v1/settings', body)).data;
    const before = await warm();
    assert.equal(before.data.code, 'missing-credentials', JSON.stringify(before));
    const config = await settings({ revision: (await settings()).revision, key: 'synthetic-offline' });
    assert.ok(config.hasKey);
    assert.equal((await warm(other.chatId)).code, 409);
    assert.equal((await run('/v1/warm', { chatId: chat.chatId, messages: [] })).code, 400);
    assert.equal(calls.length, 0);
    const cold = await warm();
    assert.equal(cold.data.status, 'complete', JSON.stringify(cold));
    const text = JSON.stringify(calls);
    assert.doesNotMatch(text, /EXCLUDED_/);
    if (rows.length < 3000) {
        assert.match(text, /lantern is burning/);
        assert.match(text, /I take the selected path/);
        assert.match(text, /Here is an inscription/);
        assert.match(text, /I examine the inscription/);
    }
    const warmRequests = calls.length;
    const repeat = await warm();
    assert.equal(repeat.data.requestedGroups, 0, JSON.stringify(repeat));
    assert.equal(calls.length, warmRequests);
    const profile = db.saveGenerationProfile({ name: 'Narrator', provider: 'openrouter', config: { model: 'test/model' },
        secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile' });
    const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
        mutationId: 'queue', userMessage: { is_user: true, mes: '  Where does the amber compass point? \n' }, profileId: profile.id });
    let completed, sendInput;
    const diagnostic = {};
    const rev = db.database.prepare('SELECT revision FROM chats WHERE id=?').get(chat.chatId).revision;
    const work = n.prepareNarratorRecall({ database: db.database, userRoot: root, completePromptSnapshotJob: job => { completed = job; } },
        { chatId: chat.chatId, runId: queued.runId, inputRevisions: { chat: rev } }, () => input => { sendInput = input;return plugin.provideNarratorRecall(input); }, diagnostic);
    assert.equal(typeof work, 'function', JSON.stringify(diagnostic));
    await work({ signal: AbortSignal.timeout(10000) });
    assert.match(completed?.recall?.content || '', /amber compass/i, JSON.stringify(diagnostic));
    assert.doesNotMatch(JSON.stringify(calls), /EXCLUDED_/);
    const extraDocuments = calls.slice(warmRequests).filter(c => c.input_type === 'document').length;
    assert.equal(extraDocuments, 0, 'Send should reuse verified warm history across ' + String(cold.data.expectedGroups) + ' groups');
    // The host includes the latest input in its physical row cap before filtering hidden rows.
    // Independently indexed references remain usable when the history query fails.
    const binding = { chatId: chat.chatId, ownerKey: params.ownerKey, scenarioId: params.metadata.multihogScenario.id };
    const workspace = (action, fields = {}) => run('/v1/workspace', { binding, action, revision: config.revision, ...fields });
    const view = await workspace('view');
    const stored = await workspace('text.put', { version: view.data.library.version, kind: 'lore', title: 'Independent reference',
        text: 'copper astrolabe', active: true });
    const indexed = await workspace('text.migrate', { version: stored.data.library.version, model: 'voyage-4', confirmed: true });
    assert.equal(indexed.code, 200);
    unavailable = true;
    const fallback = changes => plugin.provideNarratorRecall({ ...sendInput, runId: randomUUID(), signal: AbortSignal.timeout(10000),
        deadlineAtMs: Date.now() + 10000, ...changes });
    if (rows.length === 3010) {
        assert.equal(sendInput.history.length, 2997, 'Two excluded rows inside the native window');
        assert.match(sendInput.history[0].text, /Chapter 11\./);
    }
    const reference = await fallback({});
    assert.match(reference || '', /copper astrolabe/, 'Current reference was dropped after history failure');
    assert.doesNotMatch(reference, /amber compass/);
    const changed = sendInput.history.map((message, index) => index === 0 ? { ...message, variantId: randomUUID() } : message);
    assert.equal(await fallback({ history: changed }), null, 'the oldest source selection changed');
    const optedOut = await settings({ revision: (await settings()).revision, disable: chat.chatId });
    assert.ok(optedOut.hasKey);
    const count = calls.length;
    assert.equal((await warm()).data.code, 'recall-not-enabled');
    assert.equal(calls.length, count);
    console.log(JSON.stringify({ sha256: digest, synthetic: true, preexistingRows: rows.length, cold: cold.data,
        repeat: repeat.data, extraDocuments, recall: diagnostic.status, hiddenLoreMenuAndOlderSaveExcluded: true, filteredReferenceFallback: true, changedSelectionSuppressed: true, optOut: true }));
} finally {
    await plugin?.exit();
    n.closeMultihogRepository(root);
    chats?.close(); lore?.close(); app?.close();
    for (const link of links) await unlink(link);
    await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
}
