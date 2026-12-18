import { hideBenchTagTiming } from '../../public/scripts/multihog/bench-contract.js';
import { getConfigValue } from '../util.js';
import { measurePromptText } from './prompt-accounting.js';

const RECALL_TIMEOUT_MS = 2_000;
const MAX_TRANSCRIPT_BYTES = 1024 * 1024;
const MAX_RECALL_BYTES = 256 * 1024;
const DEFAULT_RECALL_TOKENS = 1024;
let warnedInvalidBudget = false;

function recallTokenBudget() {
    const value = getConfigValue('narratorRecallMaxTokens', DEFAULT_RECALL_TOKENS);
    const tokens = typeof value === 'string' && /^\d+$/u.test(value.trim()) ? Number(value) : value;
    if (Number.isSafeInteger(tokens) && tokens > 0) return tokens;
    if (!warnedInvalidBudget) {
        console.warn('[Multihog] narratorRecallMaxTokens must be a positive safe integer. Using ' + DEFAULT_RECALL_TOKENS + '.');
        warnedInvalidBudget = true;
    }
    return DEFAULT_RECALL_TOKENS;
}

// cl100k_base can take quadratic time on long, uninterrupted runs. Estimate the
// work of one 8 KiB run across all runs. Digits split every 1-3 characters.
function exceedsTokenizationBudget(content) {
    let remaining = (8 * 1024) ** 2;
    for (const [run] of content.matchAll(/\p{L}+|\p{White_Space}+|[^\p{L}\p{N}\p{White_Space}]+/gu)) {
        remaining -= Buffer.byteLength(run) ** 2;
        if (remaining < 0) return true;
    }
    return false;
}

// Count the section exactly as sent, including the heading and every quotation marker.
function formatRecallIfFits(text, maxTokens) {
    if (typeof text !== 'string' || text.length > MAX_RECALL_BYTES || Buffer.byteLength(text) > MAX_RECALL_BYTES) return null;
    const trimmed = text.trim();
    if (!trimmed) return null;
    const quoted = trimmed.replace(/\r\n|[\r\n\u2028\u2029]/gu, '\n> ');
    const content = '## Relevant earlier events (historical context only)\n> ' + quoted;
    if (Buffer.byteLength(content) > MAX_RECALL_BYTES || exceedsTokenizationBudget(content)) return null;
    return measurePromptText(content).textTokens <= maxTokens ? content : null;
}

function transcriptRow(row) {
    const message = JSON.parse(row.payload_json);
    if (!message) return null;
    const extra = message.extra || {};
    if (message.is_system || message.is_hidden || message.is_private || message.private
        || extra.is_hidden || extra.is_private || extra.private || extra.streaming
        || extra.is_tool_intermediary || extra.tool_invocations || extra.multihogLevelUp
        || extra.summary || extra.is_summary || extra.summary_data
        || typeof message.is_user !== 'boolean' || typeof message.mes !== 'string' || !message.mes.trim()) return null;
    const role = message.is_user ? 'user' : 'assistant';
    return {
        messageId: row.message_id, variantId: row.variant_id, ordinal: row.ordinal, revision: row.revision,
        role, speaker: typeof message.name === 'string' && message.name.trim() ? message.name : role,
        text: message.is_user ? message.mes : hideBenchTagTiming(message.mes),
    };
}

// Project only the selected message text. Never pass the raw payload, alternate swipes or generation profile.
function readTranscript(database, chatId, userMessageId) {
    const rows = database.prepare(`SELECT m.message_id, m.ordinal, m.revision, m.payload_json, s.variant_id
        FROM chat_messages m LEFT JOIN multihog_variant_selection s ON s.message_id = m.message_id
        WHERE m.chat_id = ? ORDER BY m.ordinal DESC LIMIT 3000`);
    const history = [];
    let currentInput;
    let remaining = MAX_TRANSCRIPT_BYTES;
    for (const row of rows.iterate(chatId)) {
        const message = transcriptRow(row);
        if (!currentInput && (row.message_id !== userMessageId || message?.role !== 'user')) return null;
        if (!message) continue;
        remaining -= Buffer.byteLength(message.text) + Buffer.byteLength(message.speaker);
        if (remaining < 0) break;
        if (currentInput) history.push(message);
        else currentInput = message;
    }
    return currentInput ? { currentInput, history: history.reverse() } : null;
}

async function recallText(provider, input, signal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(RECALL_TIMEOUT_MS)]);
    let onAbort;
    try {
        const cancelled = new Promise(resolve => {
            onAbort = () => resolve(null);
            deadline.addEventListener('abort', onAbort, { once: true });
        });
        const maxTokens = recallTokenBudget();
        const fits = candidate => formatRecallIfFits(candidate, maxTokens) !== null;
        const text = await Promise.race([provider({ ...input, signal: deadline, maxTokens, fits }), cancelled]);
        return deadline.aborted ? null : formatRecallIfFits(text, maxTokens);
    } catch {
        // An optional plugin failure must not fail the turn or log private text.
        return null;
    } finally {
        deadline.removeEventListener('abort', onAbort);
    }
}

/** Return a cancellable snapshot job only for an ordinary Send to a single Narrator. */
export function prepareNarratorRecall(repository, job, getProvider) {
    let provider;
    try { provider = getProvider?.(); } catch { return null; }
    if (typeof provider !== 'function') return null;
    const turn = repository.database.prepare(`SELECT r.user_message_id, c.revision, o.external_key,
        json_extract(c.metadata_json, '$.multihogScenario.id') AS scenario_id
        FROM multihog_generation_runs r JOIN chats c ON c.id = r.chat_id
        JOIN chat_owners o ON o.id = c.owner_id
        WHERE r.id = ? AND c.id = ? AND c.deleted_at IS NULL AND c.revision = ?
        AND o.kind = 'character' AND json_extract(r.prompt_snapshot_json, '$.mode') = 'append'`)
        .get(job.runId, job.chatId, job.inputRevisions.chat);
    if (!turn?.user_message_id) return null;
    const transcript = readTranscript(repository.database, job.chatId, turn.user_message_id);
    if (!transcript) return null;
    const binding = { chatId: job.chatId, runId: job.runId, chatRevision: turn.revision, ownerKey: turn.external_key };
    return async ({ signal }) => {
        const content = await recallText(provider, {
            ...binding, userRoot: repository.userRoot, scenarioId: typeof turn.scenario_id === 'string' ? turn.scenario_id : null, ...transcript,
        }, signal);
        signal.throwIfAborted();
        repository.completePromptSnapshotJob({
            jobId: job.id, leaseToken: job.leaseToken,
            recall: content ? { ...binding, userMessageId: turn.user_message_id, content } : null,
        });
    };
}
