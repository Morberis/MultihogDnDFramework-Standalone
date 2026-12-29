import { createHash, randomUUID } from 'node:crypto';

export const VERSION = '0.5.4';
export const DIMENSIONS = 1024;
export const SUPPORTED_DIMENSIONS = Object.freeze([256, 512, 1024, 2048]);
export const MODELS = ['voyage-context-4', 'voyage-context-3'];
export const LIMITS = Object.freeze({ sourceCharacters: 200000, messages: 3000, chunkCharacters: 1400, groupCharacters: 10000 });
export class UserError extends Error {}
export const digest = text => createHash('sha256').update(text).digest('hex');
export const newId = () => randomUUID();
export function requireId(id) {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new UserError('Invalid collection identity.');
    return id;
}
export function requireText(text, label, maximum = LIMITS.sourceCharacters) {
    if (typeof text !== 'string' || !text.trim() || text.length > maximum) throw new UserError(`${label} must contain 1–${maximum} characters.`);
    return text;
}
export function requireBudget(tokens) {
    if (!Number.isInteger(tokens) || tokens < 100 || tokens > 4000) throw new UserError('Each retrieval allowance must be 100–4000 tokens.');
    return tokens;
}
export function requireDimensions(dimensions) {
    if (!SUPPORTED_DIMENSIONS.includes(dimensions)) throw new UserError('Choose a supported embedding dimension.');
    return dimensions;
}
export function initialState() {
    return { schema: 1, revision: 0, model: 'voyage-context-4', games: [], scopes: [] };
}
export function readStateShape(state) {
    if (state?.schema !== 1 || !Number.isInteger(state.revision) || !MODELS.includes(state.model) || !Array.isArray(state.games) || !Array.isArray(state.scopes)) {
        throw new UserError('Unrecognized retrieval store. Preserve it and restore a compatible version.');
    }
    return state;
}
export function gameById(state, id) {
    const game = state.games.find(game => game.id === requireId(id));
    if (!game) throw new UserError('Game reference collection not found.');
    return game;
}
export function scopeById(state, id, gameId, chatKey) {
    const scope = state.scopes.find(scope => scope.id === requireId(id));
    if (!scope || scope.gameId !== gameId || scope.chatKey !== chatKey) throw new UserError('This memory belongs to a different game or playthrough. Link the current chat first.');
    gameById(state, gameId);
    return scope;
}
export function splitPassage(text) {
    const characters = Array.from(text);
    const chunks = [];
    for (let offset = 0; offset < characters.length; offset += LIMITS.chunkCharacters) {
        chunks.push(characters.slice(offset, offset + LIMITS.chunkCharacters).join(''));
    }
    return chunks;
}
// Each group is a contiguous window from ONE source. Windows never cross files or playthroughs.
export function contextualGroups(passages) {
    const groups = [];
    let group = [];
    let groupLength = 0;
    for (const passage of passages) {
        for (const [part, text] of splitPassage(passage.text).entries()) {
            if (group.length && groupLength + text.length > LIMITS.groupCharacters) {
                groups.push(group); group = []; groupLength = 0;
            }
            group.push({ ...passage, text, part });
            groupLength += text.length;
        }
    }
    if (group.length) groups.push(group);
    return groups;
}
export const RAW_MEMORY_INDEX_VERSION = 2;
const RAW_MEMORY_SOURCE_SPAN = 256;

// Anchor boundaries to absolute message ordinals. Splitting an overfull range
// cannot move a neighboring range when a sliding window drops its oldest rows.
function rawMemoryBuckets(passages) {
    const buckets = [];
    function split(rows, start, width) {
        if (!rows.length) return;
        if (rows.length === 1 || rows.reduce((n, row) => n + row.text.length, 0) <= LIMITS.groupCharacters) {
            // Individual oversized messages still use the normal Unicode-safe splitter.
            buckets.push({ sourceBucket: start + '/' + width, passages: rows });
            return;
        }
        const half = width / 2;
        const middle = start + half;
        const pivot = rows.findIndex(row => row.sourceIndex >= middle);
        split(pivot < 0 ? rows : rows.slice(0, pivot), start, half);
        if (pivot >= 0) split(rows.slice(pivot), middle, half);
    }
    let previous = -1;
    const roots = new Map();
    for (const passage of passages) {
        if (!Number.isSafeInteger(passage.sourceIndex) || passage.sourceIndex <= previous) {
            throw new UserError('Raw memory requires increasing absolute message positions.');
        }
        previous = passage.sourceIndex;
        const start = previous - previous % RAW_MEMORY_SOURCE_SPAN;
        if (!roots.has(start)) roots.set(start, []);
        roots.get(start).push(passage);
    }
    for (const [start, rows] of roots) split(rows, start, RAW_MEMORY_SOURCE_SPAN);
    return buckets;
}

function reusableVector(vector, dimensions = DIMENSIONS) {
    return Array.isArray(vector) && vector.length === dimensions
        && vector.every(component => typeof component === 'number' && Number.isFinite(component))
        && vector.some(component => component !== 0);
}

export function rawMemoryGroupKeys(passages, model, cacheIdentity, dimensions = DIMENSIONS) {
    requireDimensions(dimensions);
    return rawMemoryBuckets(passages).flatMap(bucket => {
        const stablePassages = bucket.passages.map(({ text, speaker, role, sourceIndex }) => ({ text, speaker, role, sourceIndex }));
        const bucketIdentity = JSON.stringify([cacheIdentity, RAW_MEMORY_INDEX_VERSION, bucket.sourceBucket]);
        return contextualGroups(stablePassages).map(chunks =>
            digest(JSON.stringify({ model, dimensions, chunks, cacheIdentity: bucketIdentity })));
    });
}

export async function embedRawMemoryPassages(passages, priorGroups, embed, model, cacheIdentity, reusePriorGroups = true, {
    onProgress, onBeforeEmbed, dimensions = DIMENSIONS, concurrency = 1, newestFirst = false, signal, deadlineSignal,
    earlyDeadlineMs = null, returnPartialOnDeadline = false,
} = {}) {
    requireDimensions(dimensions);
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new UserError('Raw-memory concurrency must be from 1 to 8.');
    const plans = [];
    let requestedChunks = 0;
    for (const bucket of rawMemoryBuckets(passages)) {
        const stablePassages = bucket.passages.map(({ text, speaker, role, sourceIndex }) => ({ text, speaker, role, sourceIndex }));
        const bucketIdentity = JSON.stringify([cacheIdentity, RAW_MEMORY_INDEX_VERSION, bucket.sourceBucket]);
        const expectedGroups = contextualGroups(stablePassages).map(chunks => ({
            chunks,
            hash: digest(JSON.stringify({ model, dimensions, chunks, cacheIdentity: bucketIdentity })),
        }));
        const candidates = new Map();
        if (reusePriorGroups) {
            for (const group of Array.isArray(priorGroups) ? priorGroups : []) {
                if (group?.rawIndexVersion !== RAW_MEMORY_INDEX_VERSION || group.sourceBucket !== bucket.sourceBucket
                    || !Array.isArray(group.chunks)) continue;
                const expected = expectedGroups.find(item => item.hash === group.hash);
                if (!expected || group.chunks.length !== expected.chunks.length) continue;
                const valid = group.chunks.every((chunk, index) => reusableVector(chunk?.vector, dimensions)
                    && chunk.text === expected.chunks[index].text
                    && chunk.sourceIndex === expected.chunks[index].sourceIndex
                    && chunk.part === expected.chunks[index].part
                    && chunk.speaker === expected.chunks[index].speaker
                    && chunk.role === expected.chunks[index].role);
                if (valid) candidates.set(group.hash, group);
            }
        }
        const missingGroups = expectedGroups.filter(group => !candidates.has(group.hash));
        requestedChunks += missingGroups.reduce((count, group) => count + group.chunks.length, 0);
        const currentBySourceIndex = new Map(bucket.passages.map(passage => [passage.sourceIndex, passage]));
        plans.push({ bucket, bucketIdentity, expectedGroups, candidates, missingGroups, currentBySourceIndex });
    }

    const completed = new Map();
    for (const plan of plans) {
        for (const group of plan.expectedGroups) {
            const cached = plan.candidates.get(group.hash);
            if (cached) completed.set(group.hash, cached);
        }
    }
    const earlyDeadlineSignal = completed.size && Number.isSafeInteger(earlyDeadlineMs) && earlyDeadlineMs > 0
        ? AbortSignal.timeout(earlyDeadlineMs) : undefined;
    const effectiveDeadlineSignal = deadlineSignal && earlyDeadlineSignal
        ? AbortSignal.any([deadlineSignal, earlyDeadlineSignal]) : deadlineSignal ?? earlyDeadlineSignal;
    let requestedGroups = 0;
    const expectedGroupCount = plans.reduce((count, plan) => count + plan.expectedGroups.length, 0);
    const rawGroup = (group, plan) => ({
        ...group,
        rawIndexVersion: RAW_MEMORY_INDEX_VERSION,
        sourceBucket: plan.bucket.sourceBucket,
        chunks: group.chunks.map(chunk => ({
            ...plan.currentBySourceIndex.get(chunk.sourceIndex),
            text: chunk.text,
            part: chunk.part,
            vector: chunk.vector,
        })),
    });
    const work = plans.flatMap(plan => plan.expectedGroups
        .filter(group => !plan.candidates.has(group.hash))
        .map(group => ({ plan, group })));
    if (newestFirst) work.sort((left, right) => {
        const latest = item => Math.max(...item.group.chunks.map(chunk => chunk.sourceIndex));
        return latest(right) - latest(left);
    });
    let nextWork = 0;
    const failures = [];
    const worker = async () => {
        while (!failures.length) {
            signal?.throwIfAborted();
            if (effectiveDeadlineSignal?.aborted) return;
            const task = work[nextWork++];
            if (!task) return;
            const { plan, group } = task;
            try {
                await onBeforeEmbed?.({ group: rawGroup(group, plan), completedGroups: completed.size,
                    expectedGroups: expectedGroupCount, requestedGroups, requestedChunks });
                signal?.throwIfAborted();
                if (effectiveDeadlineSignal?.aborted) return;
                const workSignal = signal && effectiveDeadlineSignal ? AbortSignal.any([signal, effectiveDeadlineSignal]) : signal ?? effectiveDeadlineSignal;
                const vectors = await embed(group.chunks.map(chunk => chunk.text), 'document', model, { signal: workSignal });
                signal?.throwIfAborted();
                if (effectiveDeadlineSignal?.aborted) return;
                if (!Array.isArray(vectors) || vectors.length !== group.chunks.length) throw new UserError('Embedding count mismatch.');
                const embedded = { hash: group.hash, chunks: group.chunks.map((chunk, index) => ({ ...chunk, vector: vectors[index] })) };
                plan.candidates.set(group.hash, embedded);
                completed.set(group.hash, embedded);
                requestedGroups++;
                if (onProgress) await onProgress({
                    group: rawGroup(embedded, plan),
                    completedGroups: completed.size,
                    expectedGroups: expectedGroupCount,
                    requestedGroups,
                    requestedChunks,
                });
            } catch (error) {
                const expectedDeadlineAbort = effectiveDeadlineSignal?.aborted
                    && (error === effectiveDeadlineSignal.reason || error?.name === 'AbortError' || error?.faultCode === 'timeout');
                if (!expectedDeadlineAbort) failures.push(error);
                return;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(work.length, 1)) }, worker));
    signal?.throwIfAborted();
    if (failures.length) throw failures[0];
    const groups = [];
    for (const plan of plans) {
        for (const group of plan.expectedGroups) {
            const current = completed.get(group.hash);
            if (current) groups.push(rawGroup(current, plan));
        }
    }
    const shape = value => JSON.stringify((Array.isArray(value) ? value : []).map(group => [
        group?.hash,
        group?.rawIndexVersion,
        group?.sourceBucket,
        ...(Array.isArray(group?.chunks) ? group.chunks.map(({ text, sourceIndex, selectedIndex, messageIndex, speaker, role, part }) =>
            [text, sourceIndex, selectedIndex, messageIndex, speaker, role, part]) : []),
    ]));
    const changed = requestedGroups > 0 || shape(priorGroups) !== shape(groups);
    const complete = groups.length === expectedGroupCount;
    if (!complete && !(returnPartialOnDeadline && effectiveDeadlineSignal?.aborted)) {
        throw effectiveDeadlineSignal?.reason ?? new UserError('Raw-memory indexing did not complete.');
    }
    return { groups, requestedGroups, requestedChunks, reusedGroups: groups.length - requestedGroups, changed,
        complete, deadlineReached: !complete && effectiveDeadlineSignal?.aborted === true,
        earlyDeadlineReached: !complete && earlyDeadlineSignal?.aborted === true };
}
export function normalizeMessages(messages) {
    if (!Array.isArray(messages) || messages.length > LIMITS.messages) throw new UserError('Chat exceeds this connector’s initial message limit.');
    let totalCharacters = 0;
    return messages.map((message, index) => {
        if (!['user', 'assistant'].includes(message?.role)) throw new UserError('Unexpected chat-message role.');
        const text = requireText(message.text, 'Message');
        const speaker = requireText(message.speaker || message.role, 'Speaker', 200);
        totalCharacters += text.length + speaker.length;
        if (totalCharacters > LIMITS.sourceCharacters) throw new UserError('Chat exceeds the initial 200,000-character indexing limit. No partial memory was substituted.');
        const sourceIndex = message.sourceIndex ?? index;
        if (!Number.isInteger(sourceIndex) || sourceIndex < 0) throw new UserError('Invalid source message position.');
        return { text: `${speaker} (${message.role}): ${text}`, messageIndex: index, sourceIndex, speaker, role: message.role };
    });
}
export function validateEmbeddingResponse(response, count, dimensions = DIMENSIONS) {
    const document = response?.data;
    if (!Array.isArray(document) || document.length !== 1 || document[0]?.index !== 0 || !Array.isArray(document[0].data) || document[0].data.length !== count) {
        throw new UserError('Voyage returned an unexpected document/chunk count. The existing index was preserved.');
    }
    const vectors = new Array(count);
    for (const chunk of document[0].data) {
        if (!Number.isInteger(chunk.index) || chunk.index < 0 || chunk.index >= count || vectors[chunk.index]) throw new UserError('Voyage returned duplicate or invalid chunk indexes.');
        if (!Array.isArray(chunk.embedding) || chunk.embedding.length !== dimensions || chunk.embedding.some(component => typeof component !== 'number' || !Number.isFinite(component))) {
            throw new UserError('Voyage returned an invalid vector or changed dimensions.');
        }
        if (!chunk.embedding.some(component => component !== 0)) throw new UserError('Voyage returned an empty vector.');
        vectors[chunk.index] = chunk.embedding;
    }
    return vectors;
}
export function cosineSimilarity(left, right) {
    let product = 0, leftLength = 0, rightLength = 0;
    for (let index = 0; index < left.length; index++) {
        product += left[index] * right[index]; leftLength += left[index] ** 2; rightLength += right[index] ** 2;
    }
    return product / Math.sqrt(leftLength * rightLength);
}
export async function embedPassages(passages, priorGroups, embed, model, cacheIdentity = '') {
    const previous = new Map((priorGroups || []).map(group => [group.hash, group]));
    const indexedGroups = [];
    let requestedGroups = 0;
    for (const chunks of contextualGroups(passages)) {
        const hash = digest(JSON.stringify({ model, dimensions: DIMENSIONS, chunks, ...(cacheIdentity ? { cacheIdentity } : {}) }));
        const cached = previous.get(hash);
        if (cached) { indexedGroups.push(cached); continue; }
        const vectors = await embed(chunks.map(chunk => chunk.text), 'document', model);
        if (vectors.length !== chunks.length) throw new UserError('Embedding count mismatch.');
        indexedGroups.push({ hash, chunks: chunks.map((chunk, index) => ({ ...chunk, vector: vectors[index] })) });
        requestedGroups++;
    }
    return { groups: indexedGroups, requestedGroups };
}
export function referenceCandidates(state, scope) {
    // Allowed collection IDs come from saved scope configuration, never from model output or a query.
    return scope.referenceGameIds.flatMap(id => gameById(state, id).documents.filter(document => !document.archived).flatMap(document => {
        if (document.embeddingModel && document.embeddingModel !== state.model) throw new UserError('Reference index needs rebuilding for the current embedding model.');
        return document.groups.flatMap(group => group.chunks.map(chunk => ({ ...chunk, kind: 'reference', source: `${document.title} · revision ${document.revision}`, sourceId: document.id })));
    }));
}
export function memoryCandidates(scope, messageCount) {
    return scope.memory.groups.flatMap(group => group.chunks)
        .filter(chunk => scope.memory.window?.version === 1
            ? chunk.selectedIndex >= scope.memory.window.startSelectedIndex
                && chunk.selectedIndex < scope.memory.window.endSelectedIndexExclusive
                && chunk.sourceIndex >= scope.memory.window.firstSourceIndex && chunk.sourceIndex <= scope.memory.window.lastSourceIndex
            : chunk.messageIndex < Math.max(0, messageCount - 3))
        .map(chunk => ({ ...chunk, kind: 'memory', source: `Chat message ${(chunk.sourceIndex ?? chunk.messageIndex) + 1} · ${chunk.speaker}`, sourceId: `${scope.id}:${chunk.sourceIndex ?? chunk.messageIndex}` }));
}
export function rankCandidates(candidates, queryVector, preferred = () => false) {
    // Apply explicit preferences only to relevant passages, before deduplication and the shortlist.
    // Untouched passages retain similarity order, with more recent evidence winning ties.
    const position = candidate => candidate.coverage?.end ?? candidate.sourceIndex ?? candidate.messageIndex ?? -1;
    const ranked = candidates.map(candidate => ({ ...candidate, score: cosineSimilarity(candidate.vector, queryVector) }))
        .filter(candidate => Number.isFinite(candidate.score) && candidate.score >= 0.2)
        .sort((left, right) => Number(preferred(right)) - Number(preferred(left))
            || right.score - left.score || position(right) - position(left));
    const seen = new Set();
    return ranked.filter(candidate => {
        // Collapse only byte-identical passages within the same retrieval layer.
        // Keep differing claims and raw/chapter/reference ownership distinct.
        const identity = JSON.stringify([candidate.kind, candidate.text]);
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
    })
        .slice(0, 12)
        .map(({ vector, ...candidate }) => candidate);
}
