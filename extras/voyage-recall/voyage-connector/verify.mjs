// Run in a fresh process so the host reads only this test's plugin configuration.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const [hostRoot, installed] = process.argv.slice(2);
assert.ok(hostRoot && installed, 'Supply a host checkout and an assembled Voyage plugin.');
const host = path.resolve(hostRoot);
const load = file => import(pathToFileURL(path.join(host, file)));
const express = createRequire(path.join(host, 'package.json'))('express');
const root = await mkdtemp(path.join(tmpdir(), 'TEST__voyage-host-'));
const db = new DatabaseSync(':memory:');
const localFetch = globalThis.fetch;
let server, unload;
try {
    const plugins = path.join(root, 'plugins');
    await mkdir(plugins);
    await cp(installed, path.join(plugins, 'voyage-recall'), { recursive: true });
    const config = path.join(root, 'config.yaml');
    await writeFile(config, 'enableServerPlugins: true\nenableServerPluginsAutoUpdate: false\nnarratorRecallPlugin: voyage-recall\n');
    const { setConfigFilePath } = await load('src/util.js');
    setConfigFilePath(config);
    const { loadPlugins, getNarratorRecallProvider } = await load('src/plugin-loader.js');
    const { prepareNarratorRecall } = await load('src/multihog/narrator-recall.js');
    const calls = [];
    let rejectKey = false;
    globalThis.fetch = async (url, options) => {
        assert.ok(String(url).startsWith('https://api.voyageai.com/v1/'));
        assert.equal(options.headers.Authorization ?? options.headers.authorization, 'Bearer synthetic-offline');
        const { inputs, input_type, model, documents, input } = JSON.parse(options.body);
        if (url.endsWith('/rerank')) {
            calls.push('rerank');
            assert.equal(model, 'rerank-3-lite');
            return Response.json({ data: documents.map((_, index) => ({ index, relevance_score: 0.8 })) });
        }
        if (url.endsWith('/embeddings')) {
            calls.push('text-' + input_type);
            return Response.json({ object: 'list', model, data: input.map((_, index) => ({
                object: 'embedding', index, embedding: [1, ...Array(1023).fill(0)],
            })) });
        }
        assert.equal(String(url), 'https://api.voyageai.com/v1/contextualizedembeddings');
        calls.push(input_type);
        if (rejectKey) return Response.json({ error: 'synthetic-offline' }, { status: 401 });
        const embedding = Array(1024).fill(0);
        embedding[0] = 1;
        const data = inputs[0].map((_, index) => ({ index, embedding }));
        return Response.json({ data: [{ index: 0, data }] });
    };
    const app = express();
    app.use(express.json());
    app.get('/csrf-token', (_req, res) => res.json({ token: 'test-token' }));
    app.use((req, res, next) => req.method === 'POST' && req.headers['x-csrf-token'] !== 'test-token'
        ? res.sendStatus(403) : next());
    app.use((req, _res, next) => { req.user = { profile: { handle: 'tester' }, directories: { root } }; req.session = { handle: 'tester' }; next(); });
    unload = await loadPlugins(app, plugins);
    assert.equal(typeof getNarratorRecallProvider(), 'function');
    await new Promise((resolve, reject) => { server = app.listen(0, '127.0.0.1', resolve).once('error', reject); });
    const base = 'http://127.0.0.1:' + server.address().port + '/api/plugins/';
    const installedRecall = await import(pathToFileURL(path.join(plugins, 'voyage-recall/index.mjs')).href);
    assert.equal(getNarratorRecallProvider(), installedRecall.provideNarratorRecall);
    const settings = async body => {
        const result = await localFetch(base + 'voyage-recall/v1/settings', {
            method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-token' },
            body: JSON.stringify(body), redirect: 'error',
        });
        assert.equal(result.status, 200);
        assert.equal(result.headers.get('cache-control'), 'no-store');
        const value = await result.json();
        assert.doesNotMatch(JSON.stringify(value), /synthetic-offline/);
        return value;
    };
    const chatId = randomUUID(), runId = randomUUID(), scenarioId = randomUUID(), currentId = randomUUID();
    db.exec(`
        CREATE TABLE chat_owners (id, external_key, kind);
        CREATE TABLE chats (id, revision, owner_id, metadata_json, deleted_at);
        CREATE TABLE chat_messages (chat_id, message_id, ordinal, revision, payload_json);
        CREATE TABLE multihog_variant_selection (message_id, variant_id);
        CREATE TABLE multihog_generation_runs (id, chat_id, user_message_id, prompt_snapshot_json);
        INSERT INTO chat_owners VALUES (1, 'Test', 'character');
    `);
    function seedChat(chatId, runId, currentId, selectedScenarioId = scenarioId) {
        const metadata = { multihogScenario: { id: selectedScenarioId } };
        db.prepare('INSERT INTO chats VALUES (?,1,1,?,NULL)').run(chatId, JSON.stringify(metadata));
        db.prepare('INSERT INTO multihog_generation_runs VALUES (?,?,?,?)').run(runId, chatId, currentId, JSON.stringify({ mode: 'append' }));
        const add = db.prepare('INSERT INTO chat_messages VALUES (?,?,?,1,?)');
        for (let i = 0;i <= 8;i++) {
            add.run(chatId, i === 8 ? currentId : randomUUID(), i, JSON.stringify({ is_user: i % 2 === 0, mes: 'marker ' + i }));
        }
    }
    seedChat(chatId, runId, currentId);

    async function snapshot(selectedChat = chatId, selectedRun = runId) {
        let finished;
        const task = prepareNarratorRecall({ database: db, userRoot: root, completePromptSnapshotJob: job => { finished = job; } },
            { chatId: selectedChat, runId: selectedRun, inputRevisions: { chat: 1 } }, getNarratorRecallProvider);
        assert.equal(typeof task, 'function');
        await task({ signal: new AbortController().signal });
        assert.ok(finished);
        return finished.recall?.content;
    }
    if (process.env.VOYAGE_PLAYWRIGHT_ENTRY) {
        const excluded = randomUUID(), excludedRun = randomUUID(), excludedScenarioId = randomUUID();
        seedChat(excluded, excludedRun, randomUUID(), excludedScenarioId);
        assert.equal(await snapshot(excluded, excludedRun), undefined);
        const { checkOptOut } = await import('./verify-browser.mjs');
        await checkOptOut(base + 'voyage-recall/manage', excluded, host);
        const before = await settings();
        assert.equal(before.hasKey, true);
        assert.equal(before.defaultRecall, true);
        assert.deepEqual(before.disabledChatIds, [excluded]);
        const excludedPreference = before.saves.find(save => save.chatId === excluded);
        assert.ok(excludedPreference, 'the exact opted-out save remains visible');
        assert.equal(excludedPreference.ownerKey, 'Test');
        assert.equal(excludedPreference.scenarioId, excludedScenarioId);
        assert.equal(excludedPreference.mode, 'off');
        assert.equal(Object.hasOwn(excludedPreference, 'options'), false);
        assert.equal(await snapshot(excluded, excludedRun), undefined);
        assert.equal((await settings()).lastRecall.code, 'disabled');
        assert.equal(calls.length, 0);
        const rotated = await settings({ revision: before.revision, key: 'synthetic-offline' });
        assert.deepEqual(rotated.disabledChatIds, [excluded]);
        const preservedOptOut = rotated.saves.find(save => save.chatId === excluded);
        assert.equal(preservedOptOut.ownerKey, 'Test');
        assert.equal(preservedOptOut.scenarioId, excludedScenarioId);
        assert.equal(preservedOptOut.mode, 'off');
        assert.equal(await snapshot(excluded, excludedRun), undefined);
        assert.equal(calls.length, 0);
    }
    const initial = await settings();
    if (!initial.hasKey) {
        assert.equal(await snapshot(), undefined);
        assert.deepEqual((await settings()).lastSeen, { chatId, ownerKey: 'Test', scenarioId });
    }
    assert.equal(calls.length, 0);
    const enabled = initial.hasKey ? initial : await settings({ revision: initial.revision, key: 'synthetic-offline' });
    assert.equal(enabled.defaultRecall, true);
    assert.equal(enabled.hasKey, true);
    const content = await snapshot();
    const currentPreference = (await settings()).saves.find(save => save.chatId === chatId);
    assert.ok(currentPreference, 'the current save remains visible after the other save opts out');
    assert.equal(currentPreference.ownerKey, 'Test');
    assert.equal(currentPreference.scenarioId, scenarioId);
    assert.equal(currentPreference.mode, 'inherit');
    assert.equal(Object.hasOwn(currentPreference, 'options'), false);
    assert.deepEqual(calls, ['document', 'query', 'rerank']);
    assert.match(content, /marker 0/);
    assert.doesNotMatch(content, /marker [678]/);
    assert.equal(await snapshot(), content);
    assert.deepEqual(calls, ['document', 'query', 'rerank', 'query', 'rerank']);
    assert.equal((await settings()).lastRecall.status, 'success');
    rejectKey = true;
    assert.equal(await snapshot(), undefined);
    const failure = (await settings()).lastRecall;
    assert.equal(failure.status, 'failed');
    assert.equal(failure.code, 'unauthorized');
    assert.match(failure.message, /key/i);
    assert.equal(calls.length, 6);
    rejectKey = false;
    assert.equal(await snapshot(), content);
    assert.equal((await settings()).lastRecall.code, 'recall-added');
    assert.equal(calls.length, 8);
    const page = await localFetch(base + 'voyage-recall/manage');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /workspace\.js/);
    for (const file of ['workspace.js', 'workspace.css']) {
        const asset = await localFetch(base + 'voyage-recall/' + file);
        assert.equal(asset.status, 200);
        assert.ok((await asset.text()).length > 300);
    }
    const workspace = async (action, fields = {}) => {
        const res = await localFetch(base + 'voyage-recall/v1/workspace', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-token' },
            body: JSON.stringify({ action, binding: { chatId, ownerKey: 'Test', scenarioId }, revision: enabled.revision, ...fields }) });
        const value = await res.json();
        assert.equal(res.status, 200, value.message);
        assert.doesNotMatch(JSON.stringify(value), /synthetic-offline/);
        return value;
    };
    const view = await workspace('view');
    assert.equal(view.history.count, 6);
    assert.equal(view.history.model, 'voyage-context-4');
    assert.equal(view.library.text.model, 'voyage-4');
    assert.equal(view.library.visual.model, 'voyage-multimodal-3.5');
    const saved = await workspace('text.put', { version: view.library.version, kind: 'lore', title: 'Field guide', text: 'amber gate', active: true });
    const indexed = await workspace('text.migrate', { version: saved.library.version, model: 'voyage-4', confirmed: true });
    const exported = await workspace('text.export', { version: indexed.library.version, includeIndex: true });
    const bundle = JSON.parse(exported.result.content);
    assert.equal(bundle.index?.model, 'voyage-4');
    assert.equal(bundle.index.rows.length, 1);
    assert.equal(bundle.index.rows[0].id, bundle.sources[0].id);
    assert.equal(bundle.index.rows[0].vector.length, 1024);
    assert.match(await snapshot(), /amber gate/);
    const migrated = await workspace('history.migrate', { confirmed: true, historyVersion: saved.history.version, model: 'voyage-context-3' });
    assert.equal(migrated.history.model, 'voyage-context-3');
    const restored = await workspace('history.rollback', { historyVersion: migrated.history.version });
    assert.equal(restored.history.model, 'voyage-context-4');
    if (process.env.VOYAGE_PLAYWRIGHT_ENTRY) {
        const { checkWorkspace } = await import('./verify-browser.mjs');
        await checkWorkspace(base + 'voyage-recall/manage', chatId);
    }
    const count = calls.length;
    await settings({ revision: enabled.revision, disable: chatId });
    assert.equal(await snapshot(), undefined);
    assert.equal((await settings()).lastRecall.code, 'disabled');
    assert.equal(calls.length, count);
    console.log('Native plugin, workspace, merged recall, context migration, rollback, redacted failure and revocation passed.');
} finally {
    globalThis.fetch = localFetch;
    if (server) await new Promise(resolve => server.close(resolve));
    await unload?.();
    db.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
