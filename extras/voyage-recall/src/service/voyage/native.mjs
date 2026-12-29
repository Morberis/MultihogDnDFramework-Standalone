import { createVoyageRecallService } from '../voyage-recall.js';
import { operate } from './service.mjs';
import { loadState, saveState, serialized } from './storage.mjs';
import { createVoyageEmbedder } from './voyage.mjs';
import { recallStatusCode, reportVoyageStatus } from './status.mjs';

export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const MAX_HOST_HISTORY_ROWS = 3000;
const CHOICES_BLOCK_RE = /<choices\b[^>]*>[\s\S]*?<\/choices\s*>/giu;
const ESCAPED_CHOICES_BLOCK_RE = /&lt;\s*choices\b[^&]*&gt;[\s\S]*?&lt;\s*\/\s*choices\s*&gt;/giu;
const CYOA_CHOICES_DIV_RE = /<div\b[^>]*\brt-cyoa-choices\b[^>]*>[\s\S]*?<\/div\s*>/giu;
const BUTTON_BLOCK_RE = /<button\b[^>]*>[\s\S]*?<\/button\s*>/giu;
const ESCAPED_BUTTON_BLOCK_RE = /&lt;\s*button\b[^&]*&gt;[\s\S]*?&lt;\s*\/\s*button\s*&gt;/giu;

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasAbortSignal(value) {
    return isRecord(value)
        && typeof value.aborted === 'boolean'
        && typeof value.addEventListener === 'function'
        && typeof value.removeEventListener === 'function';
}

// Mirror the host's present-now CYOA choice projection for this standalone plugin.
// These are UI controls, not story text; preserve the original history rows and IDs.
export function stripAssistantChoiceMarkup(value) {
    return value
        .replace(CHOICES_BLOCK_RE, '')
        .replace(ESCAPED_CHOICES_BLOCK_RE, '')
        .replace(CYOA_CHOICES_DIV_RE, '')
        .replace(BUTTON_BLOCK_RE, '')
        .replace(ESCAPED_BUTTON_BLOCK_RE, '')
        .replace(/\n{3,}/gu, '\n\n')
        .trim();
}

export function stripStandaloneChoiceMenus(text) {
    if (!text) return text;
    const lines = text.split(/(?<=\n)/u);
    let fence = null;
    let changed = false;
    const kept = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        const opening = /^(`{3,}|~{3,})/u.exec(trimmed)?.[1];
        if (fence) {
            const closing = /^(`+|~+)$/u.exec(trimmed)?.[1];
            if (closing && closing[0] === fence.char && closing.length >= fence.length) fence = null;
            kept.push(line);
            continue;
        }
        if (opening) {
            fence = { char: opening[0], length: opening.length };
            kept.push(line);
            continue;
        }
        if (!/^(?:<|&lt;)(?:choices\b|button\b|div\b[^>]*\brt-cyoa-choices\b)/iu.test(trimmed)) {
            kept.push(line);
            continue;
        }
        const tag = /^(?:<|&lt;)(choices|button|div)\b/iu.exec(trimmed)?.[1];
        if (!tag) {
            kept.push(line);
            continue;
        }
        const end = new RegExp('(?:<|&lt;)/' + tag + '\\s*(?:>|&gt;)\\s*$', 'iu');
        let last = i;
        while (last < lines.length && !end.test(lines[last])) last++;
        if (last === lines.length) {
            kept.push(...lines.slice(i));
            break;
        }
        const candidate = lines.slice(i, last + 1).join('');
        const starts = new RegExp('(?:<|&lt;)' + tag + '\\b', 'giu');
        const nested = tag.toLowerCase() !== 'button' && (candidate.match(starts) || []).length !== 1;
        const numberedButton = tag.toLowerCase() === 'button' && /(?:>|&gt;)\s*\d+[.)]\s*\S/iu.test(trimmed);
        const normalized = candidate.replaceAll('&lt;', '<').replaceAll('&gt;', '>').trim();
        const body = normalized.replace(/^<[^>]+>/u, '').replace(/<\/[^>]+>$/u, '').trim();
        const buttons = /^(?:<button\b[^>]*>[^<>]+<\/button>\s*)+$/iu.test(body);
        const numbered = body.split(/\r?\n/u).filter(line => line.trim()).every(line => /^\s*\d+[.)]\s+\S/u.test(line));
        const menuCandidate = tag.toLowerCase() === 'button' ? numberedButton : buttons || (body.length > 0 && numbered);
        if (nested || !menuCandidate || stripAssistantChoiceMarkup(candidate) !== '') kept.push(candidate);
        else changed = true;
        i = last;
    }
    return changed ? kept.join('').trimEnd() : text;
}

export function hostProjectionRows(input) {
    if (!hasAbortSignal(input?.signal) || typeof input.fitsWithin !== 'function') return null;
    if (!isRecord(input) || !Array.isArray(input.history)
        || input.history.length > MAX_HOST_HISTORY_ROWS || !isRecord(input.currentInput)) return null;
    const rows = [];
    const seen = new Set();
    let previousOrdinal = -1;
    for (const message of [...input.history, input.currentInput]) {
        if (!isRecord(message)) return null;
        const { messageId, ordinal, revision, variantId, role, speaker, text } = message;
        if (!UUID.test(messageId || '') || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal <= previousOrdinal
            || !Number.isSafeInteger(revision) || revision < 0
            || (variantId !== null && !UUID.test(variantId || ''))
            || !['user', 'assistant'].includes(role)
            || typeof speaker !== 'string' || !speaker.trim()
            || typeof text !== 'string'
            || seen.has(messageId)) return null;
        seen.add(messageId);
        previousOrdinal = ordinal;
        const projectedText = role === 'assistant' ? stripStandaloneChoiceMenus(text) : text;
        if (!projectedText.trim()) continue;
        rows.push({
            messageId,
            ordinal,
            revision,
            occurrenceId: messageId,
            variantId,
            role,
            speaker,
            text: projectedText,
            audienceIds: ['narrator'],
            selected: true,
            committed: true,
        });
    }
    const current = rows.at(-1);
    return current?.messageId === input.currentInput.messageId && current.role === 'user' ? rows : null;
}

async function ensureChatScope(directory, model, worldId, chatId, budget, signal) {
    return serialized(directory, async () => {
        signal.throwIfAborted();
        const state = await loadState(directory);
        const existing = state.scopes.find(scope => scope.id === chatId);
        if (existing) {
            if (existing.chatKey !== chatId || existing.gameId !== worldId || existing.memoryEnabled !== true) return false;
            if (state.model === model && existing.memoryBudget === budget) return true;
            state.model = model;
            existing.memoryBudget = budget;
        } else {
            if (state.scopes.length || state.games.length) return false;
            state.model = model;
            state.games.push({ id: worldId, name: 'Registered game', documents: [] });
            state.scopes.push({
                id: chatId, gameId: worldId, chatKey: chatId, name: 'Campaign recall',
                referenceGameIds: [], referencesEnabled: false, memoryEnabled: true,
                referenceBudget: budget, memoryBudget: budget,
                memory: { groups: [], snapshot: '', messageCount: 0 },
            });
        }
        signal.throwIfAborted();
        await saveState(directory, state);
        return true;
    });
}

// Both native integrations use the same verified projection, ranking and prompt budget.
// An opt-in can change while the host is waiting on the embedding service.
export async function recallChat(input, sourceRows, {
    directory, key, request, model, gameId, scenarioId, budget, isCurrent, rerank, onResult,
}) {
    const { chatId, userRoot } = input;
    const service = createVoyageRecallService({
        timeoutMs: null,
        async resolveScope({ userRoot: root, chatId: candidate, signal }) {
            if (root !== userRoot || candidate !== chatId || !await isCurrent()
                || !await ensureChatScope(directory, model, gameId, chatId, budget, signal)) return null;
            return { enabled: true, userRoot, chatId, scenarioId, gameId, scopeId: chatId, audienceId: 'narrator' };
        },
        async retrieve({ binding, turn, sourceDigest, query, messages, signal }) {
            const send = async (url, options) => {
                if (!await isCurrent()) throw new Error('Recall settings changed.');
                signal.throwIfAborted();
                return request(url, { ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal });
            };
            const embed = createVoyageEmbedder(key, send, { timeoutMs: null });
            const result = await operate(directory, 'retrieve', {
                gameId, scopeId: chatId, chatKey: chatId, query, messages,
            }, embed, { signal, expectedModel: model, isCurrent });
            const memories = rerank && result.memories.length > 1
                ? await rerank(query, result.memories, send, signal) : result.memories;
            return { binding, turn, sourceDigest, memories, revision: result.revision };
        },
    });
    const report = code => reportVoyageStatus(onResult, code);
    const abortCode = () => input.signal?.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled';
    try {
        const result = await service.provideNarratorRecall({ ...input, sourceRows, memoryBudget: budget });
        if (result.status !== 'ready') {
            report(input.signal?.aborted ? abortCode() : recallStatusCode(result));
            return null;
        }
        // Cancellation can arrive while user preferences and credentials are being reread.
        const current = !input.signal.aborted && await isCurrent();
        if (input.signal.aborted) {
            report(abortCode());
            return null;
        }
        if (!current) {
            report('settings-changed');
            return null;
        }
        const content = result.contributions?.[0]?.content;
        if (typeof content !== 'string') {
            report('recall-failed');
            return null;
        }
        report('recall-added');
        return content;
    } catch {
        report(input.signal.aborted ? abortCode() : 'recall-failed');
        return null;
    }
}
