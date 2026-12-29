import path from 'node:path';
import { readdir, rmdir, unlink } from 'node:fs/promises';
import {
    VERSION, MODELS, DIMENSIONS, LIMITS, RAW_MEMORY_INDEX_VERSION, UserError, digest, newId, requireText, requireBudget, requireDimensions,
    gameById, scopeById, embedPassages, embedRawMemoryPassages, referenceCandidates, memoryCandidates, rankCandidates,
    rawMemoryGroupKeys,
} from './core.mjs';
import { atomicJson, loadState, readJson, saveState, readKey, saveKey, serialized } from './storage.mjs';
import { createVoyageEmbedder } from './voyage.mjs';
import { selectRawMemoryWindow } from './raw-memory-window.mjs';

const progressDirectory = directory => path.join(directory, 'raw-memory-progress');
const progressShard = (directory, hash) => path.join(progressDirectory(directory), hash + '.json');

async function writeRawMemoryProgress(directory, group, validity) {
    const file = progressShard(directory, group.hash);
    return serialized(file, () => atomicJson(file, group, validity));
}

async function readRawMemoryProgress(directory, expectedHashes, { prune = true } = {}) {
    const maximumGroups = LIMITS.messages + Math.ceil(LIMITS.sourceCharacters / LIMITS.chunkCharacters);
    if (expectedHashes.length > maximumGroups) return [];
    const folder = progressDirectory(directory);
    const names = await readdir(folder).catch(() => []);
    const expected = new Set(expectedHashes);
    if (prune) for (const name of names) {
        const match = /^([a-f0-9]{64})\.json$/u.exec(name);
        if (match && !expected.has(match[1])) await unlink(path.join(folder, name)).catch(() => {});
    }
    const groups = [];
    for (const hash of expectedHashes) {
        try {
            const group = await readJson(progressShard(directory, hash), () => null);
            if (group?.hash === hash) groups.push(group);
        } catch {
            // Invalid optional progress is ignored. The committed cache remains authoritative.
        }
    }
    return groups;
}

async function clearRawMemoryProgress(directory) {
    const folder = progressDirectory(directory);
    const files = await readdir(folder).catch(() => []);
    for (const name of files) {
        if (/^[a-f0-9]{64}\.json$/u.test(name)) await unlink(path.join(folder, name)).catch(() => {});
    }
    await rmdir(folder).catch(() => {});
}

// Warm only resumable raw-memory progress. This deliberately avoids operate's
// per-save serialization and never publishes a half-prepared memory snapshot.
export async function prepareRawMemoryProgress(directory, { chatId, messages, model, dimensions = DIMENSIONS,
    signal, isCurrent, embed, onProgress } = {}) {
    signal?.throwIfAborted();
    const state = await loadState(directory);
    if (state.model !== model) throw Object.assign(new UserError('The history model changed before warmup.'), { status: 409 });
    const scope = scopeById(state, chatId, chatId, chatId);
    if (!scope.memoryEnabled || scope.referencesEnabled) throw Object.assign(new UserError('This save is not eligible for history warmup.'), { status: 409 });
    dimensions = requireDimensions(dimensions);
    if ((scope.memory.dimensions ?? DIMENSIONS) !== dimensions) {
        throw Object.assign(new UserError('The active history dimension changed before warmup.'), { status: 409 });
    }
    const selected = selectRawMemoryWindow(messages, { excludeRecentMessages: 2 });
    const identityParts = [scope.gameId, scope.id, scope.chatKey, state.model];
    if (dimensions !== DIMENSIONS) identityParts.push(dimensions);
    const cacheIdentity = JSON.stringify(identityParts);
    const expectedHashes = rawMemoryGroupKeys(selected.passages, state.model, cacheIdentity, dimensions);
    const progressGroups = await readRawMemoryProgress(directory, expectedHashes, { prune: false });
    const committedGroups = scope.memory.embeddingModel === state.model && (scope.memory.dimensions ?? DIMENSIONS) === dimensions
        && scope.memory.rawCacheIdentityHash === digest(cacheIdentity) ? scope.memory.groups : [];
    const currentSnapshot = async () => {
        signal?.throwIfAborted();
        const current = await loadState(directory);
        if (current.model !== model) return false;
        let currentScope;
        try { currentScope = scopeById(current, chatId, chatId, chatId); } catch { return false; }
        if (!currentScope.memoryEnabled || currentScope.referencesEnabled
            || (currentScope.memory.dimensions ?? DIMENSIONS) !== dimensions) return false;
        return !isCurrent || await isCurrent();
    };
    const requireCurrent = async () => {
        if (!await currentSnapshot()) throw Object.assign(new UserError('The active save, model, dimensions or selected history changed during warmup.'), { status: 409 });
    };
    // A shared embedding slot may not be available until after the player
    // changes saves or variants. Repeat the same check once capacity is granted.
    const warmEmbed = (chunks, type, selectedModel, options) =>
        embed(chunks, type, selectedModel, { ...options, beforeDispatch: requireCurrent });
    const embedded = await embedRawMemoryPassages(selected.passages, [...committedGroups, ...progressGroups], warmEmbed,
        state.model, cacheIdentity, true, {
            dimensions, concurrency: 3, newestFirst: true, signal,
            async onBeforeEmbed() {
                await requireCurrent();
            },
            async onProgress(progress) {
                await requireCurrent();
                await writeRawMemoryProgress(directory, progress.group, { signal, isCurrent: currentSnapshot });
                await onProgress?.({ completedGroups: progress.completedGroups, expectedGroups: progress.expectedGroups,
                    requestedGroups: progress.requestedGroups, requestedChunks: progress.requestedChunks });
            },
        });
    await requireCurrent();
    return { complete: embedded.complete, expectedGroups: expectedHashes.length, completedGroups: embedded.groups.length,
        requestedGroups: embedded.requestedGroups, requestedChunks: embedded.requestedChunks,
        reusedGroups: embedded.reusedGroups, indexedMessages: selected.passages.length };
}

export function publicStatus(state, hasKey) {
    return {
        version: VERSION, revision: state.revision, model: state.model, dimensions: DIMENSIONS, hasKey,
        games: state.games.map(({ id, name, documents }) => ({ id, name, documents: documents.map(({ id, title, revision, archived, groups }) => ({ id, title, revision, archived, chunks: groups.reduce((count, group) => count + group.chunks.length, 0) })) })),
        scopes: state.scopes.map(({ memory, ...scope }) => ({ ...scope, indexedMessages: memory.messageCount || 0, memoryWindow: memory.window || null })),
    };
}

export async function operate(directory, action, body = {}, embedOverride, {
    signal, expectedModel, isCurrent, sourceKeys, rankHistory, persistPartialRawMemory = false,
    historyDimensions = DIMENSIONS, onRawMemoryProgress, historyDeadlineMs = null, historyEarlyDeadlineMs = null, historyConcurrency = 1,
} = {}) {
    return serialized(directory, async () => {
        signal?.throwIfAborted();
        const state = await loadState(directory);
        const key = await readKey(directory);
        const embed = embedOverride || createVoyageEmbedder(key);
        const status = () => publicStatus(state, Boolean(key));
        if (action === 'status') return status();
        if (action === 'check') {
            await embed(['The blue key opens the observatory.', 'The green key opens the garden.'], 'document', state.model);
            await embed(['Which key opens the observatory?'], 'query', state.model);
            return { ok: true, model: state.model, dimensions: DIMENSIONS };
        }
        if (['account', 'game', 'scope', 'document', 'archive'].includes(action) && body.revision !== state.revision) {
            throw new UserError('Settings changed in another tab. Refresh this panel before saving.');
        }
        if (action === 'account') {
            if (!MODELS.includes(body.model)) throw new UserError('Unsupported Voyage model.');
            // Pin legacy caches to their actual model before changing the
            // preference. Preserve text/vectors; rebuild only an enabled scope's
            // selected sources on next retrieval, never every game at once.
            if (body.model !== state.model) {
                for (const game of state.games) for (const document of game.documents)document.embeddingModel ||= state.model;
                for (const scope of state.scopes)scope.memory.embeddingModel ||= state.model;
            }
            if (body.key) await saveKey(directory, body.key);
            state.model = body.model;
            await saveState(directory, state);
            return publicStatus(state, Boolean(body.key || key));
        }
        if (action === 'game') {
            const name = requireText(body.name, 'Game name', 120).trim();
            if (state.games.length >= 100) throw new UserError('Initial version supports at most 100 game collections.');
            if (state.games.some(game => game.name === name)) throw new UserError('A game with this name already exists. Select it instead.');
            state.games.push({ id: newId(), name, documents: [] });
            await saveState(directory, state);
            return status();
        }
        if (action === 'scope') {
            gameById(state, body.gameId);
            requireText(body.chatKey, 'Chat identity', 1500);
            requireText(body.name, 'Playthrough name', 200);
            if (typeof body.referencesEnabled !== 'boolean' || typeof body.memoryEnabled !== 'boolean') throw new UserError('Both retrieval switches require explicit on/off values.');
            const referenceGameIds = [...new Set([body.gameId, ...(body.referenceGameIds || [])])];
            if (referenceGameIds.length > 10) throw new UserError('Select at most ten reference collections.');
            referenceGameIds.forEach(id => gameById(state, id));
            let scope = body.scopeId ? scopeById(state, body.scopeId, body.gameId, body.chatKey) : state.scopes.find(scope => scope.gameId === body.gameId && scope.chatKey === body.chatKey);
            if (!scope) {
                if (state.scopes.length >= 500) throw new UserError('Initial version supports at most 500 playthroughs.');
                scope = { id: newId(), gameId: body.gameId, chatKey: body.chatKey, memory: { groups: [], snapshot: '', messageCount: 0 } };
                state.scopes.push(scope);
            }
            Object.assign(scope, {
                name: body.name, referenceGameIds, referencesEnabled: body.referencesEnabled, memoryEnabled: body.memoryEnabled,
                referenceBudget: requireBudget(body.referenceBudget), memoryBudget: requireBudget(body.memoryBudget),
            });
            await saveState(directory, state);
            return { ...status(), scopeId: scope.id };
        }
        if (action === 'document') {
            const game = gameById(state, body.gameId);
            const title = requireText(body.title, 'Document title', 200);
            const text = requireText(body.text, 'Reference text');
            const previous = body.documentId ? game.documents.find(document => document.id === body.documentId) : null;
            if (body.documentId && !previous) throw new UserError('Reference document not found in this game.');
            if (!previous && game.documents.length >= 100) throw new UserError('Initial version supports 100 reference documents per game.');
            const embedded = await embedPassages([{ text }], previous?.groups, embed, state.model);
            const document = {
                id: previous?.id || newId(), title, revision: (previous?.revision || 0) + 1,
                archived: false, contentHash: digest(text), groups: embedded.groups, embeddingModel: state.model,
            };
            if (previous) game.documents[game.documents.indexOf(previous)] = document;
            else game.documents.push(document);
            await saveState(directory, state);
            return { ...status(), indexedGroups: embedded.requestedGroups };
        }
        if (action === 'archive') {
            const game = gameById(state, body.gameId);
            const document = game.documents.find(document => document.id === body.documentId);
            if (!document || typeof body.archived !== 'boolean') throw new UserError('Select a reference and its archive state.');
            document.archived = body.archived;
            await saveState(directory, state);
            return status();
        }
        if (action === 'retrieve') {
            if (expectedModel !== undefined && state.model !== expectedModel) {
                throw new UserError('The embedding model changed. Retry with the current settings.');
            }
            const scope = scopeById(state, body.scopeId, body.gameId, body.chatKey);
            if (!scope.referencesEnabled && !scope.memoryEnabled) return { references: [], memories: [], model: state.model, revision: state.revision };
            const query = requireText(body.query, 'Search text', 6000);
            let passages = [];
            let indexedGroups = 0;
            let memoryGroupCount = 0;
            let memoryExpectedGroupCount = 0;
            let reusedMemoryGroups = 0;
            let memoryChanged = false;
            let referencesChanged = false;
            let progressToClear = null;
            let partialMemoryToRestore = null;
            let memoryComplete = true;
            let activeMemoryWindow = scope.memory.window ?? null;
            let activeIndexedMessages = scope.memory.messageCount || 0;
            if (scope.referencesEnabled) {
                for (const gameId of scope.referenceGameIds) for (const document of gameById(state, gameId).documents) {
                    if (document.archived || !document.embeddingModel || document.embeddingModel === state.model) continue;
                    // Reference chunking is lossless and contains one original
                    // document. Verify reconstruction before sending/replacing it.
                    const text = document.groups.flatMap(group => group.chunks.map(chunk => chunk.text)).join('');
                    if (digest(text) !== document.contentHash) throw new UserError('Stored reference text failed verification. Reimport that reference; its existing index was preserved.');
                    const embedded = await embedPassages([{ text }], document.groups, embed, state.model);
                    document.groups = embedded.groups;document.embeddingModel = state.model;
                    indexedGroups += embedded.requestedGroups;referencesChanged = true;
                }
            }
            if (scope.memoryEnabled) {
                const dimensions = persistPartialRawMemory ? requireDimensions(historyDimensions) : DIMENSIONS;
                if (persistPartialRawMemory && (scope.memory.dimensions ?? DIMENSIONS) !== dimensions) {
                    throw Object.assign(new UserError('The active history dimension changed before this lookup. Refresh History and retry.'),
                        { status: 409, publicMessage: 'The active history dimension changed before this lookup. Refresh History and retry.' });
                }
                const selected = selectRawMemoryWindow(body.messages);
                passages = selected.passages;
                const snapshot = digest(JSON.stringify({ rawWindowVersion: RAW_MEMORY_INDEX_VERSION, sourceHash: selected.sourceHash, window: selected.window }));
                const identityParts = [scope.gameId, scope.id, scope.chatKey, state.model];
                if (dimensions !== DIMENSIONS)identityParts.push(dimensions);
                const cacheIdentity = JSON.stringify(identityParts);
                const cacheIdentityHash = digest(cacheIdentity);
                const expectedHashes = persistPartialRawMemory ? rawMemoryGroupKeys(passages, state.model, cacheIdentity, dimensions) : [];
                memoryExpectedGroupCount = persistPartialRawMemory ? expectedHashes.length : 0;
                const progressGroups = persistPartialRawMemory ? await readRawMemoryProgress(directory, expectedHashes) : [];
                const committedGroups = scope.memory.embeddingModel === state.model && (scope.memory.dimensions ?? DIMENSIONS) === dimensions
                    && scope.memory.rawCacheIdentityHash === digest(cacheIdentity) ? scope.memory.groups : [];
                const priorGroups = [...committedGroups, ...progressGroups];
                const deadlineSignal = Number.isSafeInteger(historyDeadlineMs) && historyDeadlineMs > 0
                    ? AbortSignal.timeout(historyDeadlineMs) : undefined;
                const embedded = await embedRawMemoryPassages(passages, priorGroups, embed, state.model, cacheIdentity,
                    true, { dimensions, concurrency: historyConcurrency, newestFirst: !!deadlineSignal, signal, deadlineSignal,
                        earlyDeadlineMs: historyEarlyDeadlineMs,
                        returnPartialOnDeadline: !!deadlineSignal,
                        async onBeforeEmbed() {
                            signal?.throwIfAborted();
                            if (isCurrent && !await isCurrent()) throw Object.assign(new UserError('Recall settings changed. The previous index was preserved.'), { status: 409 });
                        },
                        ...(persistPartialRawMemory ? {
                            async onProgress(progress) {
                                signal?.throwIfAborted();
                                await writeRawMemoryProgress(directory, progress.group, { signal, isCurrent });
                                await onRawMemoryProgress?.({ completedGroups: progress.completedGroups, expectedGroups: progress.expectedGroups,
                                    requestedGroups: progress.requestedGroups, requestedChunks: progress.requestedChunks });
                            },
                        } : {}) });
                const nextMemory = {
                    groups: embedded.groups,
                    snapshot,
                    messageCount: passages.length,
                    embeddingModel: state.model,
                    ...(dimensions === DIMENSIONS ? {} : { dimensions }),
                    rawIndexVersion: RAW_MEMORY_INDEX_VERSION,
                    rawCacheIdentityHash: cacheIdentityHash,
                    window: selected.window,
                    sourceHash: selected.sourceHash,
                    prefixHash: selected.prefixHash,
                };
                const previousMemory = scope.memory;
                if (sourceKeys) {
                    nextMemory.sourceKeys = Object.fromEntries(passages.map(({ sourceIndex }) => [sourceIndex, sourceKeys[sourceIndex]]));
                    // A different selected swipe can have the same text and reuse every embedding.
                    if (JSON.stringify(nextMemory.sourceKeys) !== JSON.stringify(scope.memory.sourceKeys)) memoryChanged = true;
                }
                if (snapshot !== scope.memory.snapshot || scope.memory.embeddingModel !== state.model
                    || (scope.memory.dimensions ?? DIMENSIONS) !== dimensions
                    || scope.memory.rawIndexVersion !== RAW_MEMORY_INDEX_VERSION || embedded.changed) memoryChanged = true;
                scope.memory = nextMemory;
                memoryComplete = embedded.complete;
                activeMemoryWindow = nextMemory.window;
                activeIndexedMessages = embedded.complete ? passages.length : null;
                if (!embedded.complete) partialMemoryToRestore = previousMemory;
                indexedGroups += embedded.requestedGroups;
                memoryGroupCount = embedded.groups.length;
                reusedMemoryGroups = embedded.reusedGroups;
                if (persistPartialRawMemory && embedded.complete) progressToClear = directory;
            }
            const [queryVector] = await embed([query], 'query', state.model);
            const references = scope.referencesEnabled ? rankCandidates(referenceCandidates(state, scope), queryVector) : [];
            const rows = scope.memoryEnabled ? memoryCandidates(scope, passages.length) : [];
            const memories = rankHistory ? rankHistory(scope.memory, rows, queryVector) : rankCandidates(rows, queryVector);
            // A failed document or query request commits nothing, so existing
            // source text and indexes survive partial/provider failures.
            signal?.throwIfAborted();
            if (memoryChanged && memoryComplete) await saveState(directory, state, { signal, isCurrent });
            if (referencesChanged) {
                if (partialMemoryToRestore) scope.memory = partialMemoryToRestore;
                await saveState(directory, state, { signal, isCurrent });
            }
            if (progressToClear) {
                await clearRawMemoryProgress(directory).catch(() => {});
            }
            return {
                references, memories, indexedGroups, indexedMessages: activeIndexedMessages,
                memoryGroupCount, memoryExpectedGroupCount, reusedMemoryGroups, model: state.model,
                historyComplete: memoryComplete,
                memoryWindow: scope.memoryEnabled ? activeMemoryWindow : null,
                budgets: { reference: scope.referenceBudget, memory: scope.memoryBudget },
                revision: state.revision,
            };
        }
        throw new UserError('Unknown retrieval operation.');
    });
}
