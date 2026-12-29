import { createHash } from 'node:crypto';
import { VoyageApiError } from './voyage/api.mjs';
import { UserError } from './voyage/core.mjs';
import { isVoyageProviderFaultCode } from './voyage/status.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_HOST_ROWS = 100000;
const MAX_MEMORY_MESSAGES = 3000;
const MAX_SOURCE_CHARACTERS = 200000;
const VOYAGE_CHUNK_CHARACTERS = 1400;
const MAX_QUERY_CHARACTERS = 6000;
const MAX_MEMORIES = 12;
const DEFAULT_TIMEOUT_MS = 1500;

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUuid(value) {
    return typeof value === 'string' && UUID.test(value);
}

function isAbortSignal(value) {
    return value === undefined || (isRecord(value)
        && typeof value.aborted === 'boolean'
        && typeof value.addEventListener === 'function'
        && typeof value.removeEventListener === 'function');
}

function isRevision(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

function digest(value) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function fallback(reason, { binding = null, turn = null, faultCode } = {}) {
    return { status: 'fallback', reason, ...(isVoyageProviderFaultCode(faultCode) ? { faultCode } : {}), binding, turn, contributions: [] };
}

function disabled() {
    return { status: 'disabled', binding: null, turn: null, contributions: [] };
}

function empty(reason, binding, turn) {
    return { status: 'empty', reason, binding, turn, contributions: [] };
}

function formatPassage(source) {
    return `${source.speaker} (${source.role}): ${source.text}`;
}

function expectedChunk(text, part) {
    if (!Number.isSafeInteger(part) || part < 0) return null;
    const characters = Array.from(text);
    const start = part * VOYAGE_CHUNK_CHARACTERS;
    if (start >= characters.length) return null;
    return characters.slice(start, start + VOYAGE_CHUNK_CHARACTERS).join('');
}

function sameBinding(actual, expected) {
    return isRecord(actual)
        && actual.chatId === expected.chatId
        && actual.scenarioId === expected.scenarioId
        && actual.gameId === expected.gameId
        && actual.scopeId === expected.scopeId
        && actual.audienceId === expected.audienceId;
}

function sameTurn(actual, expected) {
    return isRecord(actual)
        && actual.runId === expected.runId
        && actual.chatRevision === expected.chatRevision
        && actual.currentInputMessageId === expected.currentInputMessageId;
}

function validInput(input) {
    if (!isRecord(input)
        || typeof input.userRoot !== 'string'
        || input.userRoot.trim().length === 0
        || input.userRoot.length > 2048
        || !isUuid(input.chatId)
        || !isRevision(input.chatRevision)
        || !isUuid(input.runId)
        || !isRecord(input.currentInput)
        || !isUuid(input.currentInput.messageId)
        || typeof input.currentInput.text !== 'string'
        || input.currentInput.text.trim().length === 0
        || input.currentInput.text.length > MAX_QUERY_CHARACTERS
        || !Array.isArray(input.sourceRows)
        || input.sourceRows.length > MAX_HOST_ROWS
        || !Number.isSafeInteger(input.memoryBudget) || input.memoryBudget < 100 || input.memoryBudget > 4000
        || typeof input.fitsWithin !== 'function'
        || !isAbortSignal(input.signal)) {
        return null;
    }

    return {
        userRoot: input.userRoot,
        chatId: input.chatId,
        chatRevision: input.chatRevision,
        runId: input.runId,
        currentInput: { messageId: input.currentInput.messageId, text: input.currentInput.text },
        sourceRows: input.sourceRows,
        memoryBudget: input.memoryBudget,
        fitsWithin: input.fitsWithin,
        signal: input.signal,
    };
}

function validScope(scope, chatId) {
    return isRecord(scope)
        && scope.enabled === true
        && scope.chatId === chatId
        && isUuid(scope.gameId)
        && isUuid(scope.scopeId)
        && typeof scope.scenarioId === 'string'
        && scope.scenarioId.trim().length > 0
        && scope.scenarioId.length <= 200
        && scope.audienceId === 'narrator';
}

/**
 * Read the canonical native chat projection, then expose one optional, bounded
 * Voyage contribution for the narrator. `resolveScope` owns explicit opt-in
 * lookup. `retrieve` owns the Voyage operation and must honor AbortSignal by
 * ensuring an aborted request cannot commit a late cache/state write.
 */
export function createVoyageRecallService({ resolveScope, retrieve, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (typeof resolveScope !== 'function' || typeof retrieve !== 'function') {
        throw new TypeError('Voyage recall requires scope and retrieval callbacks.');
    }
    if (timeoutMs !== null && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000)) {
        throw new TypeError('Voyage recall timeout must be 1–30000 milliseconds.');
    }

    async function provideNarratorRecall(rawInput) {
        const input = validInput(rawInput);
        if (!input) return fallback('invalid-input');
        if (input.signal?.aborted) return fallback('cancelled');

        let scope;
        try {
            scope = await resolveScope({ userRoot: input.userRoot, chatId: input.chatId, signal: input.signal });
        } catch {
            return fallback('scope-unavailable');
        }
        if (input.signal?.aborted) return fallback('cancelled');
        if (scope?.enabled === false) return disabled();
        if (!validScope(scope, input.chatId)) return fallback('scope-mismatch');

        const binding = {
            chatId: input.chatId,
            scenarioId: scope.scenarioId,
            gameId: scope.gameId,
            scopeId: scope.scopeId,
            audienceId: 'narrator',
        };
        const turn = {
            runId: input.runId,
            chatRevision: input.chatRevision,
            currentInputMessageId: input.currentInput.messageId,
        };

        const projected = projectRows(input.sourceRows, input.currentInput);
        if (!projected.ok) return fallback(projected.reason, { binding, turn });
        const messages = projected.messages;
        const currentMessage = messages.find(message => message.messageId === input.currentInput.messageId);
        if (!currentMessage
            || currentMessage.role !== 'user'
            || currentMessage.text !== input.currentInput.text
            || !currentMessage.audienceVisible) {
            return fallback('current-input-mismatch', { binding, turn });
        }

        const olderMessages = messages.slice(0, Math.max(0, messages.length - 3));
        const sources = olderMessages.filter(message => message.messageId !== input.currentInput.messageId);
        if (sources.length === 0) return empty('insufficient-history', binding, turn);

        const sourceDigest = digest({
            binding,
            turn,
            messages: messages.map(({ messageId, ordinal, revision, occurrenceId, variantId, role, speaker, text }) => ({
                messageId, ordinal, revision, occurrenceId, variantId, role, speaker, text,
            })),
        });
        const sourceByIndex = new Map(sources.map(source => [source.ordinal, source]));
        const retrievalMessages = messages.map(source => ({
            role: source.role,
            speaker: source.speaker,
            sourceIndex: source.ordinal,
            text: source.text,
        }));
        const retrievalSources = sources.map(source => ({
            sourceIndex: source.ordinal,
            messageId: source.messageId,
            revision: source.revision,
            occurrenceId: source.occurrenceId,
            variantId: source.variantId,
            formattedText: source.formattedText,
        }));

        const controller = new AbortController();
        let timedOut = false;
        let callerCancelled = false;
        const onCallerAbort = () => {
            callerCancelled = true;
            controller.abort(input.signal.reason);
        };
        if (input.signal) input.signal.addEventListener('abort', onCallerAbort, { once: true });
        const timer = timeoutMs === null ? null : setTimeout(() => {
            timedOut = true;
            controller.abort(new Error('Voyage recall deadline exceeded.'));
        }, timeoutMs);

        let result;
        try {
            if (input.signal?.aborted) onCallerAbort();
            result = await Promise.race([
                Promise.resolve().then(() => retrieve({
                    userRoot: input.userRoot,
                    binding,
                    turn,
                    sourceDigest,
                    query: input.currentInput.text,
                    messages: retrievalMessages,
                    sources: retrievalSources,
                    signal: controller.signal,
                })),
                new Promise((_, reject) => {
                    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
                }),
            ]);
        } catch (error) {
            if (callerCancelled || input.signal?.aborted) return fallback('cancelled', { binding, turn });
            if (timedOut) return fallback('timeout', { binding, turn });
            const trusted = error instanceof VoyageApiError || error instanceof UserError;
            const faultCode = trusted && isVoyageProviderFaultCode(error.faultCode) ? error.faultCode : undefined;
            return fallback('retrieval-failed', { binding, turn, faultCode });
        } finally {
            if (timer) clearTimeout(timer);
            if (input.signal) input.signal.removeEventListener('abort', onCallerAbort);
        }

        if (callerCancelled || input.signal?.aborted) return fallback('cancelled', { binding, turn });
        if (timedOut || controller.signal.aborted) return fallback('timeout', { binding, turn });
        if (!isRecord(result) || !sameBinding(result.binding, binding)) {
            return fallback('scope-mismatch', { binding, turn });
        }
        if (!sameTurn(result.turn, turn)) return fallback('turn-mismatch', { binding, turn });
        if (result.sourceDigest !== sourceDigest) return fallback('source-mismatch', { binding, turn });

        const accepted = [];
        const seenChunks = new Set();
        const candidates = Array.isArray(result.memories) ? result.memories.slice(0, MAX_MEMORIES) : [];
        for (const candidate of candidates) {
            if (!isRecord(candidate)
                || candidate.kind !== 'memory'
                || !Number.isSafeInteger(candidate.sourceIndex)
                || !Number.isSafeInteger(candidate.part)
                || !Number.isFinite(candidate.score)
                || candidate.score < 0.2
                || candidate.score > 1) continue;
            const source = sourceByIndex.get(candidate.sourceIndex);
            if (!source || candidate.sourceId !== `${scope.scopeId}:${candidate.sourceIndex}`
                || candidate.text !== expectedChunk(source.formattedText, candidate.part)) continue;
            const chunkIdentity = `${candidate.sourceIndex}:${candidate.part}`;
            if (seenChunks.has(chunkIdentity)) continue;
            seenChunks.add(chunkIdentity);
            accepted.push({ candidate, source });
        }
        if (accepted.length === 0) return empty('no-matching-memories', binding, turn);

        let content = '';
        const provenance = [];
        for (const { candidate, source } of accepted) {
            const continuation = candidate.part > 0 ? `${source.speaker} (${source.role}, continued): ` : '';
            const passage = continuation + candidate.text;
            const combined = content ? `${content}\n${passage}` : passage;
            let fits = false;
            try { fits = input.fitsWithin(combined, input.memoryBudget) === true; } catch { fits = false; }
            if (!fits) continue;
            content = combined;
            provenance.push({
                sourceId: candidate.sourceId,
                messageId: source.messageId,
                ordinal: source.ordinal,
                revision: source.revision,
                occurrenceId: source.occurrenceId,
                variantId: source.variantId,
                part: candidate.part,
                score: candidate.score,
                audienceId: 'narrator',
            });
        }
        if (content.length === 0) return empty('no-matching-memories', binding, turn);
        return {
            status: 'ready',
            binding,
            turn,
            contributions: [{ kind: 'voyage-recall', content, sources: provenance }],
        };
    }

    return Object.freeze({ provideNarratorRecall });
}

function projectRows(sourceRows, currentInput) {
    const eligible = [];
    const seenMessages = new Set();
    const seenOccurrences = new Set();
    let currentInputCount = 0;

    for (const row of sourceRows) {
        if (!isRecord(row)) return { ok: false, reason: 'invalid-history' };
        // Exclude before touching text. This ensures unselected swipes and
        // non-narrator material are never read or passed to Voyage.
        if (row.selected !== true || row.committed !== true) continue;
        if (!Array.isArray(row.audienceIds)) return { ok: false, reason: 'invalid-history' };
        if (!row.audienceIds.includes('narrator')) continue;

        const messageId = row.messageId;
        if (messageId === currentInput.messageId) currentInputCount++;
        if (!isUuid(messageId)
            || !Number.isSafeInteger(row.ordinal)
            || row.ordinal < 0
            || !isRevision(row.revision)
            || !isUuid(row.occurrenceId)
            || (row.variantId !== null && !isUuid(row.variantId))
            || !['user', 'assistant'].includes(row.role)
            || seenMessages.has(messageId)
            || seenOccurrences.has(row.occurrenceId)) {
            return { ok: false, reason: 'invalid-history' };
        }
        seenMessages.add(messageId);
        seenOccurrences.add(row.occurrenceId);
        eligible.push({
            messageId,
            ordinal: row.ordinal,
            revision: row.revision,
            occurrenceId: row.occurrenceId,
            variantId: row.variantId,
            role: row.role,
            sourceRow: row,
            audienceVisible: true,
        });
    }

    if (currentInputCount !== 1) return { ok: false, reason: 'current-input-mismatch' };
    eligible.sort((left, right) => left.ordinal - right.ordinal);
    const ordinals = new Set();
    for (let index = 0; index < eligible.length; index++) {
        const source = eligible[index];
        if (ordinals.has(source.ordinal)) return { ok: false, reason: 'invalid-history' };
        ordinals.add(source.ordinal);
        if (index > 0 && eligible[index - 1].ordinal >= source.ordinal) return { ok: false, reason: 'invalid-history' };
        if (source.messageId === currentInput.messageId
            && (source.role !== 'user' || index !== eligible.length - 1)) {
            return { ok: false, reason: 'current-input-mismatch' };
        }
    }

    // Voyage indexes at most 3,000 whole messages before its deliberately
    // excluded latest-three window. Keep that exact tail plus the latest three
    // so long campaigns remain eligible without reading old private text.
    const retained = eligible.slice(-(MAX_MEMORY_MESSAGES + 3));
    const prepared = [];
    for (const descriptor of retained) {
        const row = descriptor.sourceRow;
        if (typeof row.speaker !== 'string'
            || row.speaker.trim().length === 0
            || row.speaker.length > 200
            || typeof row.text !== 'string'
            || row.text.trim().length === 0
            || row.text.length > MAX_SOURCE_CHARACTERS) {
            return { ok: false, reason: 'invalid-history' };
        }
        const source = {
            messageId: descriptor.messageId,
            ordinal: descriptor.ordinal,
            revision: descriptor.revision,
            occurrenceId: descriptor.occurrenceId,
            variantId: descriptor.variantId,
            role: descriptor.role,
            speaker: row.speaker,
            text: row.text,
            audienceVisible: true,
        };
        source.formattedText = formatPassage(source);
        prepared.push(source);
    }

    const recent = prepared.slice(-3);
    let indexedCharacters = 0;
    const olderWindow = [];
    const older = prepared.slice(0, Math.max(0, prepared.length - 3));
    for (let index = older.length - 1; index >= 0 && olderWindow.length < MAX_MEMORY_MESSAGES; index--) {
        const source = older[index];
        if (indexedCharacters + source.formattedText.length > MAX_SOURCE_CHARACTERS) {
            if (olderWindow.length === 0) return { ok: false, reason: 'message-too-large' };
            break;
        }
        indexedCharacters += source.formattedText.length;
        olderWindow.unshift(source);
    }
    return { ok: true, messages: [...olderWindow, ...recent] };
}
