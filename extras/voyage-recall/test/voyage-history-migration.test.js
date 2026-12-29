import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { prepareHistory, historyView, historyAction, previewHistory } from '../voyage-connector/history.mjs';
import { operate } from '../src/service/voyage/service.mjs';
import { loadState } from '../src/service/voyage/storage.mjs';

const vector = (i, dimensions = 1024) => [1, i, ...Array(dimensions - 2).fill(0)];
async function setup(t) {
    const dir = await mkdtemp(path.join(tmpdir(), 'voyage-upgrade-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const chatId = randomUUID();
    const ctx = { dir, binding: { chatId }, check: async () => {}, grant: { model: 'voyage-context-3', memoryBudget: 900 },
        signal: new AbortController().signal, credentialId: 'synthetic', revision: 1, key: 'offline-only' };
    const calls = [];
    const send = async (_, options) => {
        const { inputs, input_type, model, output_dimension } = JSON.parse(options.body);
        calls.push({ input_type, model, dimensions: output_dimension });
        return Response.json({ data: [{ index: 0, data: inputs[0].map((_, index) => ({ index, embedding: vector(index, output_dimension) })) }] });
    };
    ctx.send = send;
    const messages = Array.from({ length: 7 }, (_, i) => ({ role: 'user', speaker: 'A', sourceIndex: i * 256, text: 'source ' + i }));
    const index = () => operate(dir, 'retrieve', { gameId: chatId, scopeId: chatId, chatKey: chatId, query: 'where', messages },
        async (chunks, type) => { calls.push({ input_type: type }); return chunks.map((_, i) => vector(i)); });
    await prepareHistory(ctx);
    await index();
    calls.length = 0;
    const action = async (name, extra = {}) => historyAction(ctx, { action: 'history.' + name, historyVersion: (await historyView(ctx)).version, ...extra });
    return { ctx, send, index, action, calls, messages };
}

test('context-3 survives interruption, resumes by group, reuses verified context-4 vectors and rolls back with later edits', async t => {
    const { ctx, send, index, action, calls, messages } = await setup(t);
    ctx.send = (...args) => calls.length === 1 ? Promise.reject(new Error('offline')) : send(...args);
    await assert.rejects(action('migrate', { model: 'voyage-context-4', confirmed: true }));
    const before = await historyView(ctx);
    assert.equal(before.model, 'voyage-context-3');
    assert.equal(before.progress.done, 1);
    ctx.send = send;
    const state = await loadState(ctx.dir);
    const baselineVersion = createHash('sha256').update(JSON.stringify([ctx.binding.chatId, state.revision, state.model,
        state.scopes[0].memory.snapshot, state.scopes[0].memory.groups.map(group => group.hash)])).digest('hex');
    assert.equal(before.progress.stale, false);
    assert.equal((await readFile(path.join(ctx.dir, 'history-build.json'), 'utf8')).includes(baselineVersion), true,
        'default 1024 stages retain the prior source-version pin shape');
    assert.equal((await previewHistory(ctx, 'where')).length, 4);
    await action('resume');
    const active = await historyView(ctx);
    assert.equal(active.model, 'voyage-context-4');
    assert.equal(active.previous, 'voyage-context-3');
    assert.equal(active.progress, null);
    assert.equal(calls.filter(c => c.input_type === 'document').length, 4);
    calls.length = 0;
    await index();
    assert.deepEqual(calls, [{ input_type: 'query' }]);
    messages[1].text = 'the source was edited';
    await index();
    await action('rollback');
    const restored = await loadState(ctx.dir);
    assert.equal(restored.model, 'voyage-context-3');
    assert.match(restored.scopes[0].memory.groups[1].chunks[0].text, /was edited/);
    assert.equal(calls.filter(c => c.model === 'voyage-context-3').length, 1);
});

test('history-only dimension migration stages, publishes and rolls back vectors without changing 1024 defaults', async t => {
    const { ctx, action, calls } = await setup(t);
    calls.length = 0;
    await action('migrate', { model: 'voyage-context-3', dimensions: 256, confirmed: true });
    const active = await historyView(ctx);
    assert.equal(active.dimensions, 256);
    assert.equal(active.configuredDimensions, 1024);
    assert.equal(calls.filter(call => call.input_type === 'document').length, 4);
    assert.ok(calls.filter(call => call.input_type === 'document').every(call => call.dimensions === 256));
    calls.length = 0;
    assert.equal((await previewHistory(ctx, 'where')).length, 4);
    assert.deepEqual(calls.map(call => call.dimensions), [256]);
    await action('rollback');
    const restored = await historyView(ctx);
    assert.equal(restored.dimensions, 1024);
    assert.equal(restored.previousDimensions, 256);
    calls.length = 0;
    assert.equal((await previewHistory(ctx, 'where')).length, 4);
    assert.deepEqual(calls.map(call => call.dimensions), [1024]);
});

test('a stale same-model geometry capture fails before provider requests or index writes', async t => {
    const { ctx, action, calls, messages } = await setup(t);
    await action('migrate', { model: 'voyage-context-3', dimensions: 256, confirmed: true });
    calls.length = 0;
    const before = await readFile(path.join(ctx.dir, 'state.json'), 'utf8');
    await assert.rejects(operate(ctx.dir, 'retrieve', { gameId: ctx.binding.chatId, scopeId: ctx.binding.chatId,
        chatKey: ctx.binding.chatId, query: 'where', messages }, async () => { throw new Error('must not request provider'); },
    { expectedModel: 'voyage-context-3', persistPartialRawMemory: true, historyDimensions: 1024 }), /active history dimension changed/);
    assert.equal(calls.length, 0);
    assert.equal(await readFile(path.join(ctx.dir, 'state.json'), 'utf8'), before);
});

test('a lookup can commit while migration waits and a stale migration cannot publish', { timeout: 5000 }, async t => {
    const { ctx, send, index, action, messages } = await setup(t);
    const waiting = Promise.withResolvers(), proceed = Promise.withResolvers();
    ctx.send = async (...args) => { waiting.resolve(); await proceed.promise; return send(...args); };
    const pending = action('migrate', { confirmed: true, model: 'voyage-context-4' });
    await waiting.promise;
    messages[0].text = 'newer';
    await index();
    proceed.resolve();
    await assert.rejects(pending, /changed/);
    await assert.rejects(action('resume'), /changed/);
    assert.equal((await historyView(ctx)).model, 'voyage-context-3');
});

test('unconfirmed, malformed, future or cross-save migration cannot transmit or replace an active index', async t => {
    const { ctx, action, calls } = await setup(t);
    const args = { confirmed: true, model: 'voyage-context-4' };
    await assert.rejects(action('migrate', { model: args.model }), /Confirm/);
    await assert.rejects(historyView({ ...ctx, binding: { chatId: randomUUID() } }));
    const file = path.join(ctx.dir, 'state.json');
    const raw = await readFile(file, 'utf8');
    for (const change of [s => s.schema++, s => s.scopes[0].memory.groups[0].chunks[0].text = 'poisoned']) {
        const state = JSON.parse(raw);
        change(state);
        const value = JSON.stringify(state);
        await writeFile(file, value);
        await assert.rejects(action('migrate', args));
        assert.equal(await readFile(file, 'utf8'), value);
    }
    assert.equal(calls.length, 0);
});

test('a provider response for the wrong model never replaces a conversation index even at the same dimension', async t => {
    const { ctx, action } = await setup(t);
    ctx.send = async () => Response.json({ model: 'voyage-context-3', data: [{ index: 0, data: [{ index: 0, embedding: vector(1) }] }] });
    await assert.rejects(action('migrate', { confirmed: true, model: 'voyage-context-4' }), /different model/);
    const saved = await historyView(ctx);
    assert.equal(saved.model, 'voyage-context-3');
    assert.equal(saved.progress.done, 0);
});
