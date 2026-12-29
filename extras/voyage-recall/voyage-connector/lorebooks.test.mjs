import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as lore from './lorebooks.mjs';

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'TEST-voyage-lore-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const calls = [];
    const source = { scopeId: 'a', books: [{ id: '1', name: 'Harbor', revision: 1 }, { id: '2', name: 'Woods', revision: 1 }],
        entries: [{ book: 'Harbor', id: 'a', role: 'lore', entry: { comment: 'Dock', content: 'The key lies under the mooring.' } },
            { book: 'Harbor', id: 'b', role: 'lore', entry: { disable: true, content: 'Inactive text' } },
            { book: 'Harbor', id: 'c', role: 'lore', entry: { hidden: true, content: 'Private text' } },
            { book: 'Woods', id: 'd', role: 'lore', entry: { content: 'Other book' } }] };
    const ctx = { dir, loreJobs: lore.createLoreJobs(), grant: {}, key: 'synthetic', binding: { chatId: 'a' }, check: async () => {}, signal: new AbortController().signal,
        nativeLore: async () => structuredClone(source), client: { async embeddings({ input, input_type }) {
            calls.push(...input);
            return { data: input.map((_, index) => ({ index, embedding: [1, ...Array(1023).fill(0)] })) };
        } } };
    return { ctx, source, calls };
}
test('automatic lore requires a scoped selection, filters disabled entries and respects revocation', async t => {
    const { ctx, source, calls } = await fixture(t);
    assert.equal(typeof lore.loreView, 'function', 'No save-specific lore selection is available');
    const first = await lore.loreView(ctx);
    assert.equal(first.books[0].count, 1);
    assert.deepEqual((await lore.loreCandidates(ctx, 'key')).rows, []);
    await assert.rejects(lore.selectLore(ctx, { version: first.version, bookIds: ['3'] }));
    assert.deepEqual(calls, []);
    await lore.selectLore(ctx, { version: first.version, bookIds: ['1'] });
    await lore.scheduleLore(ctx);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /mooring/);
    const current = await lore.loreCandidates(ctx, 'key');
    assert.equal(current.rows.length, 1);
    assert.match(current.rows[0].text, /mooring/);
    await current.check();
    source.entries[0].entry.content = 'The key is with the captain.';
    await assert.rejects(current.check());
    assert.deepEqual((await lore.loreCandidates(ctx, 'key')).rows, []);
    await lore.scheduleLore(ctx);
    assert.match((await lore.loreCandidates(ctx, 'key')).rows[0].text, /captain/);
    await assert.rejects(lore.selectLore(ctx, { version: first.version, bookIds: [] }));
    await lore.selectLore(ctx, { version: (await lore.loreView(ctx)).version, bookIds: [] });
    assert.deepEqual((await lore.loreCandidates(ctx, 'key')).rows, []);
});

test('a late provider response cannot restore a deselected book and partial reads never supply a row', async t => {
    const { ctx, calls } = await fixture(t);
    const { promise, resolve } = Promise.withResolvers();
    const started = Promise.withResolvers();
    const original = ctx.client.embeddings;
    ctx.client.embeddings = async input => { started.resolve();await promise;return original(input); };
    const before = await lore.loreView(ctx);
    await lore.selectLore(ctx, { version: before.version, bookIds: ['1'] });
    const pending = lore.scheduleLore(ctx);
    await started.promise;
    const active = await lore.loreView(ctx);
    await lore.selectLore(ctx, { version: active.version, bookIds: [] });
    resolve();
    await pending;
    assert.equal((await lore.loreView(ctx)).indexed, 0);
    ctx.nativeLore = async () => { throw Error('incomplete'); };
    assert.equal((await lore.loreView(ctx)).available, false);
    assert.deepEqual((await lore.loreCandidates(ctx, 'anything')).rows, []);
    assert.equal(calls.length, 1);
});

test('the real MultiHog scope resolves selected entries and rejects an unrelated owner or scenario',
    { skip: !process.env.STCS_MULTIHOG_STOCK_ROOT }, async t => {
        const { pathToFileURL } = await import('node:url');
        const { mkdir } = await import('node:fs/promises');
        const host = process.env.STCS_MULTIHOG_STOCK_ROOT;
        const load = file => import(pathToFileURL(join(host, file)));
        (await load('src/util.js')).setConfigFilePath(join(host, 'default/config.yaml'));
        const { AppStateRepository } = await load('src/app-state/repository.js');
        const { LorebookRepository } = await load('src/lorebooks/repository.js');
        const { ChatStateRepository } = await load('src/chat-state/repository.js');
        const { MultihogRepository } = await load('src/multihog/repository.js');
        const root = await mkdtemp(join(tmpdir(), 'TEST-voyage-native-'));
        const dirs = { root, chats: join(root, 'chats'), groupChats: join(root, 'group chats'), groups: join(root, 'groups'), worlds: join(root, 'worlds') };
        for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
        const app = new AppStateRepository(root);
        const books = new LorebookRepository(root);
        const chats = new ChatStateRepository(dirs, { importExisting: false, reconcileProjections: false });
        const repo = new MultihogRepository(root);
        t.after(async () => { for (const r of [repo, chats, books, app])r.close(); await rm(root, { recursive: true, force: true }); });
        const { chatId } = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Test', mutationId: 'create',
            messages: [{ is_user: false, mes: 'Dock' }] });
        const source = books.commitEntries({ scopeId: chatId, chatId, mutationId: 'seed',
            operations: [{ op: 'create', book: 'Harbor', category: 'NPC', label: 'Pilot', content: 'The pilot has the key.' },
                { op: 'create', book: 'Harbor', category: 'NPC', label: 'Stranger', content: 'Out of scope.' }] });
        books.saveScopeState({ scopeId: chatId, chatId, mutationId: 'activate', expectedRevision: books.getScopeState(chatId).revision,
            state: { activeRouterKeys: [source.created[0].id], campaignBooks: ['Harbor'] } });
        const binding = { chatId, ownerKey: 'fixture', scenarioId: null };
        const scoped = lore.activeScope(repo, books, binding);
        assert.deepEqual(scoped.entries.map(e => e.entry.content), ['The pilot has the key.']);
        assert.throws(() => lore.activeScope(repo, books, { ...binding, ownerKey: 'another' }));
        assert.throws(() => lore.activeScope(repo, books, { ...binding, scenarioId: 'another' }));
        const incomplete = { database: books.database, getScopeView: (scope, id) => ({ ...books.getScopeView(scope, id), entries: [] }) };
        assert.throws(() => lore.activeScope(repo, incomplete, binding));
    });

test('ordinary Send skips local active lore without another query, while explicit search can still find it', async t => {
    const { ctx, source, calls } = await fixture(t);
    source.nativeIds = ['a'];
    await lore.selectLore(ctx, { version: (await lore.loreView(ctx)).version, bookIds: ['1'] });
    await lore.scheduleLore(ctx);
    assert.equal(calls.length, 1);
    assert.equal((await lore.loreCandidates(ctx, 'the ship', { send: true })).rows.length, 0);
    assert.equal(calls.length, 1);
    assert.match((await lore.loreCandidates(ctx, 'the ship')).rows[0].text, /mooring/);
    assert.equal(calls.length, 2);
});
