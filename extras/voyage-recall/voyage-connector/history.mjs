import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MODELS, DIMENSIONS, SUPPORTED_DIMENSIONS, RAW_MEMORY_INDEX_VERSION, digest, requireDimensions, validateEmbeddingResponse, memoryCandidates, rankCandidates, scopeById } from '../src/service/voyage/core.mjs';
import { atomicJson, loadState, readJson, saveState, serialized } from '../src/service/voyage/storage.mjs';
import { createVoyageClient, VoyageApiError } from '../src/service/voyage/api.mjs';

const hash = value => digest(JSON.stringify(value));
const snapshotPath = (dir, slot) => path.join(dir, 'history-rollback-' + slot + '.json');
const shardPath = (dir, index) => path.join(dir, 'history-group-' + index + '.json');
const journal = dir => path.join(dir, 'history-build.json');
const invalid = message => Object.assign(new Error(message), { publicMessage: message });
const stale = () => invalid('The conversation index changed. Refresh and start a new build using the current selected history.');
const damaged = () => invalid('History verification failed. Preserve the cache and check the selected save and index files.');
const validVector = (vector, dimensions = DIMENSIONS) => Array.isArray(vector) && vector.length === dimensions
    && vector.every(Number.isFinite) && vector.some(v => v !== 0);

const automaticHistorySlots = { active: 0, activeWarm: 0, warm: [], send: [] };
const MAX_AUTOMATIC_HISTORY_REQUESTS = 4;
const MAX_WARM_HISTORY_REQUESTS = 3;

function abortedWaitError() {
    return new DOMException('The queued history embedding was cancelled.', 'AbortError');
}

function removeWaiter(queue, waiter) {
    const index = queue.indexOf(waiter);
    if (index >= 0) queue.splice(index, 1);
}

function cleanWaiter(waiter) {
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.onAbort = null;
}

function drainAutomaticHistorySlots() {
    while (automaticHistorySlots.active < MAX_AUTOMATIC_HISTORY_REQUESTS) {
        let waiter = automaticHistorySlots.send.shift();
        if (!waiter && automaticHistorySlots.activeWarm < MAX_WARM_HISTORY_REQUESTS) {
            waiter = automaticHistorySlots.warm.shift();
        }
        if (!waiter) return;
        if (waiter.state !== 'queued') continue;
        if (waiter.signal?.aborted) {
            waiter.state = 'cancelled';
            cleanWaiter(waiter);
            waiter.reject(abortedWaitError());
            continue;
        }
        waiter.state = 'active';
        automaticHistorySlots.active++;
        if (waiter.priority === 'warm') automaticHistorySlots.activeWarm++;
        cleanWaiter(waiter);
        waiter.resolve(() => {
            if (waiter.state !== 'active') return;
            waiter.state = 'released';
            automaticHistorySlots.active--;
            if (waiter.priority === 'warm') automaticHistorySlots.activeWarm--;
            drainAutomaticHistorySlots();
        });
    }
}

function acquireAutomaticHistorySlot(priority, signal) {
    return new Promise((resolve, reject) => {
        const waiter = { priority, signal, resolve, reject, state: 'queued', onAbort: null };
        const queue = priority === 'send' ? automaticHistorySlots.send : automaticHistorySlots.warm;
        waiter.onAbort = () => {
            if (waiter.state !== 'queued') return;
            waiter.state = 'cancelled';
            removeWaiter(queue, waiter);
            cleanWaiter(waiter);
            reject(abortedWaitError());
            drainAutomaticHistorySlots();
        };
        if (signal?.aborted) {
            waiter.state = 'cancelled';
            reject(abortedWaitError());
            return;
        }
        signal?.addEventListener('abort', waiter.onAbort, { once: true });
        queue.push(waiter);
        drainAutomaticHistorySlots();
    });
}

export function historyEmbedder(ctx, timeoutMs = 60000, dimensions = ctx.grant.dimensions ?? DIMENSIONS, priority = null) {
    requireDimensions(dimensions);
    if (priority !== null && priority !== 'warm' && priority !== 'send') {
        throw new TypeError('Automatic history embedding priority must be warm or send.');
    }
    const client = createVoyageClient(ctx.key, { request: ctx.send, timeoutMs, onUsage: ctx.onUsage });
    return async (chunks, inputType, model, { signal = ctx.signal, beforeDispatch } = {}) => {
        if (!MODELS.includes(model)) throw damaged();
        const release = priority ? await acquireAutomaticHistorySlot(priority, signal) : null;
        try {
            signal?.throwIfAborted();
            if (priority === 'warm' && beforeDispatch) await beforeDispatch();
            else if (priority) await ctx.check();
            signal?.throwIfAborted();
            const response = await client.contextualizedEmbeddings({
                inputs: [chunks], model, input_type: inputType, output_dimension: dimensions, output_dtype: 'float',
            }, { signal });
            try {
                if (response.model !== undefined && response.model !== model) throw damaged();
                return validateEmbeddingResponse(response, chunks.length, dimensions);
            } catch {
                throw new VoyageApiError('Voyage returned a different model, invalid chunks or incompatible vectors. The current index was preserved.',
                    { operation: 'contextualized embeddings', kind: 'invalid-response' });
            }
        } finally {
            release?.();
        }
    };
}

function scopeFor(state, chatId) {
    if (state.scopes.length !== 1 || state.games.length !== 1) throw damaged();
    const scope = scopeById(state, chatId, chatId, chatId);
    if (!scope.memoryEnabled || scope.referencesEnabled || !Array.isArray(scope.memory?.groups)) throw damaged();
    return scope;
}

// Existing state.json remains the only authority for the conversation model, including after restart.
export async function prepareHistory(ctx) {
    const { dir, binding: { chatId }, grant } = ctx;
    return serialized(dir, async () => {
        await ctx.check();
        const state = await loadState(dir);
        if (!state.scopes.length && !state.games.length) {
            state.model = grant.model;
            state.games.push({ id: chatId, name: 'Registered game', documents: [] });
            state.scopes.push({
                id: chatId, gameId: chatId, chatKey: chatId, name: 'Campaign recall',
                referenceGameIds: [], referencesEnabled: false, memoryEnabled: true,
                referenceBudget: grant.memoryBudget, memoryBudget: grant.memoryBudget,
                memory: { groups: [], snapshot: '', messageCount: 0,
                    ...(grant.dimensions && grant.dimensions !== DIMENSIONS ? { dimensions: requireDimensions(grant.dimensions) } : {}) },
            });
            await saveState(dir, state, validity(ctx));
        }
        scopeFor(state, chatId);
        const memory = scopeFor(state, chatId).memory;
        return { model: state.model, dimensions: memory.dimensions ?? DIMENSIONS };
    });
}

function validity(ctx) {
    return { signal: ctx.signal, isCurrent: async () => { await ctx.check(); return true; } };
}

function identity(chatId, model, dimensions = DIMENSIONS) {
    return JSON.stringify(dimensions === DIMENSIONS ? [chatId, chatId, chatId, model] : [chatId, chatId, chatId, model, dimensions]);
}

// Preserve the exact bucket and Unicode boundaries used by embedRawMemoryPassages.
function groupHash(chatId, model, group, dimensions = DIMENSIONS) {
    const chunks = group.chunks.map(({ text, speaker, role, sourceIndex, part }) => ({ text, speaker, role, sourceIndex, part }));
    const cacheIdentity = JSON.stringify([identity(chatId, model), RAW_MEMORY_INDEX_VERSION, group.sourceBucket]);
    return hash({ model, dimensions, chunks, cacheIdentity });
}

function verify(memory, chatId, model, dimensions = memory.dimensions ?? DIMENSIONS) {
    try { requireDimensions(dimensions); } catch { throw damaged(); }
    if (!MODELS.includes(model) || !Array.isArray(memory.groups)) throw damaged();
    if (!memory.groups.length && memory.messageCount === 0 && !memory.snapshot) return;
    if (memory.embeddingModel !== model || memory.rawIndexVersion !== RAW_MEMORY_INDEX_VERSION
        || (memory.dimensions ?? DIMENSIONS) !== dimensions
        || memory.rawCacheIdentityHash !== digest(identity(chatId, model, dimensions))
        || memory.snapshot !== hash({ rawWindowVersion: RAW_MEMORY_INDEX_VERSION, sourceHash: memory.sourceHash, window: memory.window })) throw damaged();
    for (const group of memory.groups) {
        if (group.rawIndexVersion !== RAW_MEMORY_INDEX_VERSION || !Array.isArray(group.chunks) || !group.chunks.length
            || groupHash(chatId, model, group, dimensions) !== group.hash || !group.chunks.every(c => validVector(c.vector, dimensions))) throw damaged();
    }
}

function sourceVersion(state, chatId) {
    const { memory } = scopeFor(state, chatId);
    const baseline = [chatId, state.revision, state.model, memory.snapshot, memory.groups.map(g => g.hash)];
    if ((memory.dimensions ?? DIMENSIONS) !== DIMENSIONS)baseline.splice(3, 0, memory.dimensions);
    return hash(baseline);
}

async function readStage(ctx) {
    const stage = await readJson(journal(ctx.dir), () => null);
    if (stage && (stage.schema !== 1 || stage.chatId !== ctx.binding.chatId || !Array.isArray(stage.groups)
        || !MODELS.includes(stage.model) || (stage.dimensions !== undefined && !SUPPORTED_DIMENSIONS.includes(stage.dimensions))
        || typeof stage.id !== 'string')) throw damaged();
    return stage;
}

export async function historyIsCurrent(ctx, revision) {
    const state = await loadState(ctx.dir);
    scopeFor(state, ctx.binding.chatId);
    return state.revision === revision;
}

async function readPrevious(ctx, record) {
    if (![0, 1].includes(record.slot)) throw damaged();
    const memory = await readJson(snapshotPath(ctx.dir, record.slot), () => null);
    if (!memory || hash(memory) !== record.checksum) throw damaged();
    verify(memory, ctx.binding.chatId, record.model, record.dimensions ?? DIMENSIONS);
    return memory;
}

const preferencesFile = ctx => path.join(ctx.dir, 'history-preferences.json');
const isKey = key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
const changed = () => Object.assign(invalid('The passage or its settings changed. Refresh History and try again.'), { status: 409 });

export async function readPreferences(ctx) {
    const prefs = await readJson(preferencesFile(ctx), () => ({ revision: 0, items: [] }));
    if (!Number.isSafeInteger(prefs?.revision) || prefs.revision < 0 || !Array.isArray(prefs.items)
        || prefs.items.some(item => !isKey(item?.historyKey) || !['priority', 'exclude'].includes(item.choice)
            || !Number.isSafeInteger(item.sourceIndex) || item.sourceIndex < 0 || !Number.isSafeInteger(item.part) || item.part < 0)
        || new Set(prefs.items.map(item => item.historyKey)).size !== prefs.items.length) throw damaged();
    return prefs;
}

// Never derive identity from the display ordinal alone. Even text-identical swipes can be distinct.
export function historySources(binding, sources) {
    return Object.fromEntries(sources.map(source => [source.sourceIndex, hash([
        binding.chatId, binding.ownerKey, binding.scenarioId, source.messageId,
        source.occurrenceId, source.revision, source.variantId, source.formattedText,
    ])]));
}

function passageKey(memory, row) {
    const source = memory.sourceKeys?.[row.sourceIndex];
    return isKey(source) ? hash([source, row.part, row.text]) : null;
}

function currentPassages(scope) {
    const rows = memoryCandidates(scope, scope.memory.messageCount);
    return new Map(rows.map(row => [passageKey(scope.memory, row), row]));
}

export function rankHistory(memory, rows, vector, prefs) {
    const rules = new Map(prefs.items.map(item => [item.historyKey, item.choice]));
    const eligible = [];
    for (const row of rows) {
        const historyKey = passageKey(memory, row);
        if (!historyKey && rules.size) continue; // Old cache without provenance. Refresh it on normal Send.
        const choice = rules.get(historyKey);
        if (choice !== 'exclude') eligible.push({ ...row, historyKey, preferred: choice === 'priority' });
    }
    return rankCandidates(eligible, vector, row => row.preferred);
}

async function changePreference(ctx, body) {
    const { historyKey, choice } = body;
    if (!isKey(historyKey) || !['default', 'exclude', 'priority'].includes(choice)) {
        throw invalid('Select a returned passage and a valid recall preference.');
    }
    const file = preferencesFile(ctx);
    // Use a separate queue so an in-flight retrieval can see a correction before returning.
    await serialized(file, async () => {
        await ctx.check();
        const prefs = await readPreferences(ctx);
        if (prefs.revision !== body.preferenceRevision) throw changed();
        const items = prefs.items.filter(item => item.historyKey !== historyKey);
        if (choice === 'default') {
            if (items.length === prefs.items.length) throw changed();
        } else {
            const state = await loadState(ctx.dir);
            const { chatId } = ctx.binding;
            if (!state.scopes.length || sourceVersion(state, chatId) !== body.historyVersion) throw changed();
            const scope = scopeFor(state, chatId);
            verify(scope.memory, chatId, state.model);
            const row = currentPassages(scope).get(historyKey);
            if (!row) throw changed();
            items.push({ historyKey, choice, sourceIndex: row.sourceIndex, part: row.part });
        }
        await atomicJson(file, { revision: prefs.revision + 1, items }, {
            signal: ctx.signal,
            isCurrent: async () => {
                await ctx.check();
                if (choice !== 'default' && sourceVersion(await loadState(ctx.dir), ctx.binding.chatId) !== body.historyVersion) throw changed();
                return true;
            },
        });
    });
}

export async function historyView(ctx) {
    const { dir, binding: { chatId } } = ctx;
    const [state, preferences] = await Promise.all([loadState(dir), readPreferences(ctx)]);
    if (!state.scopes.length && !state.games.length) {
        return { preferences, model: ctx.grant.model, effectiveModel: ctx.grant.model, configuredModel: ctx.grant.model,
            dimensions: ctx.grant.dimensions ?? DIMENSIONS, configuredDimensions: ctx.grant.dimensions ?? DIMENSIONS,
            count: 0, cache: { passageGroups: 0, indexedMessages: 0 }, models: MODELS, version: 'empty', previous: null, previousDimensions: null, progress: null };
    }
    const scope = scopeFor(state, chatId);
    const { memory } = scope;
    const activeDimensions = memory.dimensions ?? DIMENSIONS;
    if (preferences.items.length) {
        const passages = currentPassages(scope);
        preferences.items = preferences.items.map(item => ({ ...item, active: passages.has(item.historyKey) }));
    }
    const stage = await readStage(ctx);
    const version = sourceVersion(state, chatId);
    return {
        version, preferences, revision: state.revision, model: state.model, effectiveModel: state.model, configuredModel: ctx.grant.model,
        dimensions: activeDimensions, configuredDimensions: ctx.grant.dimensions ?? DIMENSIONS,
        models: MODELS, count: memory.messageCount, cache: { passageGroups: memory.groups.length, indexedMessages: memory.messageCount },
        previous: state.voyagePrevious?.model ?? null, previousDimensions: state.voyagePrevious?.dimensions ?? (state.voyagePrevious ? DIMENSIONS : null),
        progress: stage && stage.id !== state.voyagePublished ? {
            model: stage.model, dimensions: stage.dimensions ?? DIMENSIONS, done: stage.groups.length, total: stage.total, stale: stage.version !== version,
        } : null,
    };
}

export async function previewHistory(ctx, query, preferences) {
    const state = await loadState(ctx.dir);
    if (!state.scopes.length) return [];
    const scope = scopeFor(state, ctx.binding.chatId);
    if (!scope.memory.groups.length) return [];
    const dimensions = scope.memory.dimensions ?? DIMENSIONS;
    verify(scope.memory, scope.id, state.model, dimensions);
    preferences ??= await readPreferences(ctx);
    const embed = historyEmbedder(ctx, undefined, dimensions);
    const [vector] = await embed([query], 'query', state.model);
    return rankHistory(scope.memory, memoryCandidates(scope, scope.memory.messageCount), vector, preferences)
        .map(row => ({ title: row.source, text: row.text, historyKey: row.historyKey, preferred: row.preferred }));
}

function convert(group, vectors, chatId, model, dimensions = DIMENSIONS) {
    if (vectors.length !== group.chunks.length || !vectors.every(vector => validVector(vector, dimensions))) throw damaged();
    return { ...group, hash: groupHash(chatId, model, group, dimensions),
        chunks: group.chunks.map((chunk, i) => ({ ...chunk, vector: vectors[i] })) };
}

async function saveProgress(ctx, stage, expected, vectors) {
    return serialized(ctx.dir, async () => {
        const current = await readStage(ctx);
        if (current?.id !== expected?.id || current?.groups.length !== expected?.groups.length
            || sourceVersion(await loadState(ctx.dir), ctx.binding.chatId) !== stage.version) throw stale();
        if (vectors) await atomicJson(shardPath(ctx.dir, stage.groups.length - 1), vectors, validity(ctx));
        await atomicJson(journal(ctx.dir), stage, validity(ctx));
    });
}

export async function historyAction(ctx, body) {
    if (body.action === 'history.preference') return changePreference(ctx, body);
    const { dir, binding: { chatId } } = ctx;
    const rollback = body.action === 'history.rollback';
    const resume = body.action === 'history.resume';
    if (!rollback && !resume && (body.action !== 'history.migrate' || body.confirmed !== true)) {
        throw invalid('Confirm the history rebuild and its Voyage requests first.');
    }
    const initial = await historyView(ctx);
    if (initial.version !== body.historyVersion) throw stale();
    if (initial.version === 'empty') await prepareHistory(ctx);
    const state = await loadState(dir);
    const version = sourceVersion(state, chatId);
    if (initial.version !== 'empty' && initial.version !== version) throw stale();
    const memory = scopeFor(state, chatId).memory;
    verify(memory, chatId, state.model);
    const old = await readStage(ctx);
    const previous = state.voyagePrevious;
    if (rollback && !previous) throw invalid('There is no earlier conversation model to restore.');
    if (resume && (!old || old.id === state.voyagePublished || old.version !== version
        || old.credentialId !== ctx.credentialId || old.revision !== ctx.revision)) throw stale();
    const model = rollback ? previous.model : resume ? old.model : body.model;
    if (!MODELS.includes(model)) throw invalid('Select a supported conversational embedding model.');
    let dimensions;
    try { dimensions = rollback ? (previous.dimensions ?? DIMENSIONS) : resume ? (old.dimensions ?? DIMENSIONS) : requireDimensions(body.dimensions ?? DIMENSIONS); } catch { throw invalid('Select a supported embedding dimension.'); }
    const stage = resume ? old : { schema: 1, chatId, version, model, dimensions, id: randomUUID(), groups: [],
        credentialId: ctx.credentialId, revision: ctx.revision, total: memory.groups.length };
    if (!resume) await saveProgress(ctx, stage, old);

    // Roll back the model, never the story. Updated/added sources are embedded afresh.
    const prior = rollback ? await readPrevious(ctx, previous) : null;
    const reusable = new Map(prior ? prior.groups.map(g => [g.hash, g]) : []);
    const embed = historyEmbedder(ctx, undefined, dimensions);
    const groups = [];
    for (const [index, group] of memory.groups.entries()) {
        const target = groupHash(chatId, model, group, dimensions);
        const saved = stage.groups[index];
        const completed = saved && await readJson(shardPath(dir, index), () => null);
        if (saved && (!completed || saved.hash !== target || saved.checksum !== hash(completed))) throw damaged();
        const cached = reusable.get(target);
        const vectors = completed ?? cached?.chunks.map(c => c.vector)
            ?? await embed(group.chunks.map(c => c.text), 'document', model);
        groups.push(convert(group, vectors, chatId, model, dimensions));
        if (!saved) {
            const expected = { id: stage.id, groups: stage.groups.slice() };
            stage.groups.push({ hash: target, checksum: hash(vectors) });
            await saveProgress(ctx, stage, expected, vectors);
        }
    }
    const baseMemory = { ...memory };
    delete baseMemory.dimensions;
    const next = { ...baseMemory, ...(dimensions === DIMENSIONS ? {} : { dimensions }), groups, embeddingModel: model,
        rawCacheIdentityHash: digest(identity(chatId, model, dimensions)) };
    verify(next, chatId, model, dimensions);
    await serialized(dir, async () => {
        const latest = await loadState(dir);
        const active = await readStage(ctx);
        if (sourceVersion(latest, chatId) !== version || active?.id !== stage.id || active.groups.length !== groups.length) throw stale();
        // Write the inactive rollback slot first. A crash before the state switch leaves the old slot intact.
        const slot = previous?.slot === 1 ? 0 : 1;
        await atomicJson(snapshotPath(dir, slot), memory, validity(ctx));
        latest.voyagePrevious = { model: state.model, dimensions: memory.dimensions ?? DIMENSIONS, slot, checksum: hash(memory) };
        await readPrevious(ctx, latest.voyagePrevious);
        latest.voyagePublished = stage.id;
        latest.model = model;
        scopeFor(latest, chatId).memory = next;
        await saveState(dir, latest, validity(ctx));
        const confirmed = await loadState(dir);
        if (confirmed.voyagePublished !== stage.id || confirmed.model !== model) throw stale();
        verify(scopeFor(confirmed, chatId).memory, chatId, model, dimensions);
    });
}
