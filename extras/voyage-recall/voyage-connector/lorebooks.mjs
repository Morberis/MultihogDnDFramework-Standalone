import { join } from 'node:path';
import { digest, UserError } from '../src/service/voyage/core.mjs';
import { atomicJson, readJson, serialized } from '../src/service/voyage/storage.mjs';

// Each plugin owns its own jobs, even if another installation uses the same directory.
export function createLoreJobs() {
    const stop = new AbortController();
    const pending = new Map();
    const failures = new Map();
    return {
        pending, failures, signal: stop.signal,
        async close() {
            stop.abort();
            await Promise.allSettled([...pending.values()]);
            failures.clear();
        },
    };
}

const filepath = ctx => join(ctx.dir, 'active-lore.json');
const hash = value => digest(JSON.stringify(value));
const emptyIndex = () => ({ revision: 0, selected: [], scopeId: null, rows: [] });
const changed = () => Object.assign(new Error('The active books or your choices changed. Refresh the preview.'),
    { status: 409, publicMessage: 'The active books or your choices changed. Refresh the preview.' });

async function state(ctx) {
    const index = await readJson(filepath(ctx), emptyIndex);
    if (!Number.isSafeInteger(index?.revision) || !Array.isArray(index.selected) || !Array.isArray(index.rows)) {
        throw new UserError('The local lore index is unreadable. Its files were preserved.');
    }
    return index;
}

// Use the authenticated host repositories already open for this user. Never initialize a missing account.
export function activeScope(campaigns, lore, binding) {
    const { chatId, ownerKey, scenarioId } = binding;
    const chat = campaigns.database.prepare(`SELECT o.external_key AS ownerKey,
        json_extract(c.metadata_json, '$.multihogScenario.id') AS scenarioId FROM chats c
        JOIN chat_owners o ON o.id=c.owner_id WHERE c.id=? AND c.deleted_at IS NULL AND o.kind='character'`).get(chatId);
    if (!chat || chat.ownerKey !== ownerKey || chat.scenarioId !== scenarioId) throw changed();
    const scopeId = campaigns.getStoredComponent('campaign', chatId, 'campaign-config').value.lorebookScopeId || chatId;
    const { database } = lore;
    const own = !database.isTransaction;
    if (own) database.exec('BEGIN');
    try {
        const view = lore.getScopeView(scopeId, chatId);
        const books = database.prepare(`SELECT b.id,b.name,b.revision FROM scope_books s JOIN lorebooks b
            ON b.id=s.lorebook_id WHERE s.scope_id=? ORDER BY b.id`).all(scopeId);
        const scoped = new Set(database.prepare(`SELECT e.public_id AS id FROM entries e JOIN scope_books s
            ON s.lorebook_id=e.lorebook_id WHERE s.scope_id=?`).all(scopeId).map(row => row.id));
        const stored = view.scopeState.value;
        const expected = new Set(['activeRouterKeys', 'activeWorldKeys', 'pinnedRouterKeys', 'keywordActivatedKeys']
            .flatMap(key => stored[key] || []).concat(view.promptKeywordIds || []).filter(id => scoped.has(id)));
        if (view.scopeId !== scopeId || !Array.isArray(view.entries) || expected.size !== view.entries.length
            || view.entries.some(row => !expected.delete(row.id))) throw changed();
        if (own) database.exec('COMMIT');
        const nativeIds = ['activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys']
            .flatMap(key => stored[key] || []).concat(view.promptKeywordIds || []);
        return { scopeId, books, entries: view.entries, nativeIds };
    } catch (err) {
        if (own) database.exec('ROLLBACK');
        throw err;
    }
}

async function nativeSource(ctx) {
    const [host, registry] = await Promise.all(['multihog', 'lorebooks'].map(name =>
        import(new URL('../../src/' + name + '/registry.js', import.meta.url))));
    if (!host.getMultihogStatus(ctx.userRoot).healthy || !registry.getLorebookStatus(ctx.userRoot).healthy) throw changed();
    return activeScope(host.getMultihogRepository(ctx.userRoot), registry.getLorebookRepository(ctx.userRoot), ctx.binding);
}

async function preview(ctx, saved) {
    const { scopeId, books, entries, nativeIds = [] } = await (ctx.nativeLore || nativeSource)(ctx);
    if (!scopeId || !Array.isArray(books) || !Array.isArray(entries)) throw changed();
    const byName = new Map(books.map(row => [row.name, { id: String(row.id), name: row.name, count: 0,
        selected: saved.scopeId === scopeId && saved.selected.includes(String(row.id)) }]));
    const rows = [];
    for (const { id, book, role, entry } of entries) {
        const owner = byName.get(book);
        if (!owner || !entry || !id) throw changed();
        if (role !== 'lore' || entry.disable || entry.hidden || entry.private || entry.gmOnly
            || entry.extensions?.hidden || entry.extensions?.rpgSkeleton || entry.extensions?.gmOnly
            || typeof entry.content !== 'string' || !entry.content.trim()) continue;
        const title = String(entry.comment || book).slice(0, 200);
        const text = entry.content.trim();
        owner.count++;
        rows.push({ id, bookId: owner.id, title, text, fingerprint: hash([scopeId, id, owner.id, title, text]) });
    }
    const version = hash([saved.revision, scopeId, nativeIds, books.map(b => [b.id, b.name, b.revision]), rows.map(r => r.fingerprint)]);
    const selected = new Set([...byName.values()].filter(b => b.selected).map(b => b.id));
    const enabled = rows.filter(row => selected.has(row.bookId));
    return { scopeId, version, books: [...byName.values()], enabled, native: new Set(nativeIds) };
}

export async function loreView(ctx) {
    const { pending, failures } = ctx.loreJobs;
    const saved = await state(ctx);
    try {
        const { version, books, enabled } = await preview(ctx, saved);
        const indexed = new Set(saved.rows.map(r => r.fingerprint));
        const count = enabled.filter(r => indexed.has(r.fingerprint)).length;
        const status = pending.has(ctx.dir) ? 'Updating' : failures.get(ctx.dir) || (!saved.selected.length
            ? 'Off' : !books.some(b => b.selected) ? 'No selected book in this scope' : count === enabled.length ? 'Current' : 'Waiting for sync');
        return { available: true, version, books, selected: saved.selected, indexed: count, status,
            message: 'Only active, visible lore text and titles in selected books are sent to Voyage. Changes sync on Send.' };
    } catch {
        return { available: false, version: hash(['offline', saved.revision]), books: [], selected: saved.selected, indexed: 0,
            status: 'Unavailable', message: 'Could not verify active books for this save. No automatic lore will be used. Manual references still work.' };
    }
}

export async function selectLore(ctx, { version, bookIds }) {
    if (!Array.isArray(bookIds) || new Set(bookIds).size !== bookIds.length) throw changed();
    await serialized(filepath(ctx), async () => {
        const saved = await state(ctx);
        await ctx.check();
        let view;
        try { view = await preview(ctx, saved); } catch {
            if (bookIds.length || version !== hash(['offline', saved.revision])) throw changed();
        }
        if (view && (view.version !== version || bookIds.some(id => !view.books.some(b => b.id === id)))) throw changed();
        if (bookIds.length && (ctx.localOnly || !ctx.grant || !ctx.key)) throw new UserError('Connect Voyage and enable this save before syncing.');
        const next = { revision: saved.revision + 1, selected: bookIds, scopeId: view?.scopeId ?? null,
            rows: saved.rows.filter(row => view?.scopeId === saved.scopeId && bookIds.includes(row.bookId)) };
        await atomicJson(filepath(ctx), next, { signal: ctx.signal, isCurrent: async () => { await ctx.check(); return true; } });
        ctx.loreJobs.failures.delete(ctx.dir);
    });
    if (bookIds.length) scheduleLore(ctx);
}

function validatedVector(vector) {
    if (!Array.isArray(vector) || vector.length !== 1024 || !vector.every(Number.isFinite) || !vector.some(n => n !== 0)) {
        throw new UserError('Invalid Voyage lore embedding.');
    }
    return vector;
}

async function vectors(ctx, input, input_type) {
    const response = await ctx.client.embeddings({ model: 'voyage-4', input_type, input }, { signal: ctx.signal });
    if (!Array.isArray(response?.data) || response.data.length !== input.length) throw changed();
    return response.data.slice().sort((a, b) => a.index - b.index).map((item, i) => {
        if (item.index !== i) throw changed();
        return validatedVector(item.embedding);
    });
}

async function refresh(ctx) {
    const saved = await state(ctx);
    if (!saved.selected.length || ctx.localOnly || !ctx.grant || !ctx.key) return;
    const { version, enabled, scopeId } = await preview(ctx, saved);
    if (scopeId !== saved.scopeId) return;
    if (enabled.length > 1000 || enabled.some(row => row.text.length > 10000)
        || enabled.reduce((n, r) => n + r.text.length, 0) > 1000000) throw changed();
    const cache = new Map(saved.rows.map(row => [row.fingerprint, row.vector]));
    const missing = enabled.filter(row => !cache.has(row.fingerprint));
    if (!missing.length && enabled.length === saved.rows.length) return;
    const stillCurrent = async () => {
        await ctx.check();
        if ((await preview(ctx, await state(ctx))).version !== version) throw changed();
        return true;
    };
    for (let i = 0;i < missing.length;i += 16) {
        const chunk = missing.slice(i, i + 16);
        await stillCurrent();
        const encoded = await vectors(ctx, chunk.map(row => row.title + '\n' + row.text), 'document');
        chunk.forEach((row, j) => cache.set(row.fingerprint, encoded[j]));
    }
    // Persist only hashes and vectors. Read the current titles and passages again for every retrieval.
    const rows = enabled.map(({ bookId, fingerprint }) => ({ bookId, fingerprint, vector: cache.get(fingerprint) }));
    await serialized(filepath(ctx), async () => {
        await stillCurrent();
        await atomicJson(filepath(ctx), { ...saved, rows }, { signal: ctx.signal, isCurrent: stillCurrent });
    });
}

export function scheduleLore(ctx) {
    const { pending, failures, signal } = ctx.loreJobs;
    if (signal.aborted) return Promise.resolve();
    if (pending.has(ctx.dir)) return pending.get(ctx.dir);
    const job = ctx.backgroundLore?.(AbortSignal.any([signal, AbortSignal.timeout(60000)])) || ctx;
    const work = refresh(job)
        .then(() => failures.delete(ctx.dir))
        .catch(() => failures.set(ctx.dir, 'Sync incomplete. Verify the connection and active entries. The next Send checks again.'))
        .finally(async () => {
            await Promise.allSettled(job.usageWrites || []);
            pending.delete(ctx.dir);
        });
    pending.set(ctx.dir, work);
    return work;
}

function score(a, b) {
    let dot = 0, m = 0, n = 0;
    for (let i = 0;i < a.length;i++) { dot += a[i] * b[i]; m += a[i] ** 2; n += b[i] ** 2; }
    return dot / Math.sqrt(m * n);
}

export async function loreCandidates(ctx, query, { send = false } = {}) {
    const empty = { rows: [], check: async () => {} };
    const saved = await state(ctx);
    if (!saved.selected.length || ctx.localOnly || !ctx.grant || !ctx.key || !saved.rows.length) return empty;
    let view;
    try { view = await preview(ctx, saved); } catch { return empty; }
    const index = new Map(saved.rows.map(row => [row.fingerprint, row.vector]));
    // The native prompt includes routed, world and keyword-active rows independently of recall.
    const active = view.enabled.filter(r => index.has(r.fingerprint) && !(send && view.native.has(r.id)));
    if (!active.length) return empty;
    const check = async () => {
        await ctx.check();
        if ((await preview(ctx, await state(ctx))).version !== view.version) throw changed();
    };
    await check();
    const [vector] = await vectors(ctx, [query], 'query');
    await check();
    const rows = active.map(row => ({ id: 'lore-' + row.id, title: row.title, text: row.text,
        score: score(vector, validatedVector(index.get(row.fingerprint))) }))
        .sort((a, b) => b.score - a.score).slice(0, 6);
    return { rows, check };
}
