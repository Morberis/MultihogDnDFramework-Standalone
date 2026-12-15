export const TOOL_REASONING_MODES = Object.freeze({
    DISABLED: 'disabled',
    SINCE_LAST_USER: 'since_last_user',
    ACTIVE_CHAIN: 'active_chain',
});

export const MAX_CHAT_REASONING_DETAILS_ITEMS = 64;
export const MAX_CHAT_REASONING_DETAILS_BYTES = 512 * 1024;
export const MAX_CHAT_REASONING_TEXT_BYTES = 256 * 1024;

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

export function normalizeToolReasoningMode(value) {
    const mode = String(value || '').trim().toLowerCase();
    if (mode === TOOL_REASONING_MODES.ACTIVE_CHAIN) return TOOL_REASONING_MODES.ACTIVE_CHAIN;
    if (mode === TOOL_REASONING_MODES.SINCE_LAST_USER) return TOOL_REASONING_MODES.SINCE_LAST_USER;
    return TOOL_REASONING_MODES.DISABLED;
}

/**
 * Resolves the effective Interleaved Thinking mode for a Chat Completions request.
 * Interleaved thinking requires reasoning to not be excluded. DeepSeek defaults to
 * active_chain unless explicitly disabled or reasoning is excluded, because DeepSeek
 * thinking mode requires reasoning_content across an active tool-call chain.
 */
export function resolveEffectiveToolReasoningMode({ provider = '', config = {} } = {}) {
    const normalizedProvider = String(provider || '').trim().toLowerCase();
    const sourceConfig = asObject(config) || {};
    const rawMode = sourceConfig.toolReasoningMode ?? sourceConfig.tool_reasoning_mode;
    const hasExplicitMode = rawMode !== undefined && rawMode !== null && String(rawMode).trim() !== '';
    const reasoningExcluded = sourceConfig.reasoning?.exclude === true || sourceConfig.includeReasoning === false;

    if (hasExplicitMode) {
        const explicitMode = normalizeToolReasoningMode(rawMode);
        if (explicitMode === TOOL_REASONING_MODES.DISABLED || reasoningExcluded) {
            return TOOL_REASONING_MODES.DISABLED;
        }
        return explicitMode;
    }

    if (normalizedProvider === 'deepseek' && !reasoningExcluded) {
        return TOOL_REASONING_MODES.ACTIVE_CHAIN;
    }

    return TOOL_REASONING_MODES.DISABLED;
}

export function shouldCaptureChatReasoningContinuity({ provider = '', config = {}, reasoningDetails = [] } = {}) {
    if (Array.isArray(reasoningDetails) && reasoningDetails.length > 0) {
        return true;
    }
    const normalizedProvider = String(provider || '').trim().toLowerCase();
    if (normalizedProvider === 'openrouter' || normalizedProvider === 'deepseek') {
        return true;
    }
    return resolveEffectiveToolReasoningMode({ provider: normalizedProvider, config }) !== TOOL_REASONING_MODES.DISABLED;
}

function findMatchingDetailTarget(list, item, type) {
    const hasIndex = item.index !== undefined && item.index !== null;
    const hasId = item.id !== undefined && item.id !== null && item.id !== '';
    for (let i = list.length - 1; i >= 0; i--) {
        const candidate = list[i];
        if (type && candidate.type !== type) continue;
        if (hasIndex && hasId) {
            if (candidate.index === item.index && (candidate.id == null || candidate.id === '' || candidate.id === item.id)) {
                return candidate;
            }
            continue;
        }
        if (hasIndex) {
            if (candidate.index === item.index) return candidate;
            continue;
        }
        if (hasId) {
            if (candidate.id === item.id) return candidate;
            continue;
        }
        if (i === list.length - 1 && candidate.index == null && (candidate.id == null || candidate.id === '')) {
            return candidate;
        }
        break;
    }
    return null;
}

function mergeDetailIntoTarget(target, raw) {
    if (typeof raw.text === 'string') {
        target.text = (typeof target.text === 'string' ? target.text : '') + raw.text;
    }
    if (typeof raw.summary === 'string') {
        target.summary = (typeof target.summary === 'string' ? target.summary : '') + raw.summary;
    }
    if (typeof raw.signature === 'string' && raw.signature.length > 0) {
        if (!target.signature) {
            target.signature = raw.signature;
        } else if (target.signature !== raw.signature) {
            target.signature += raw.signature;
        }
    }
    if (raw.id !== undefined && raw.id !== null && (target.id === undefined || target.id === null)) {
        target.id = raw.id;
    }
    if (raw.format !== undefined && raw.format !== null && (target.format === undefined || target.format === null)) {
        target.format = raw.format;
    }
    for (const [key, value] of Object.entries(raw)) {
        if (key === 'type' || key === 'text' || key === 'summary' || key === 'signature'
            || key === 'id' || key === 'format' || key === 'index') {
            continue;
        }
        if (value !== undefined && target[key] === undefined) {
            target[key] = structuredClone(value);
        }
    }
}

/**
 * Accumulates OpenRouter-style `reasoning_details` deltas cleanly while preserving
 * block types, encrypted/signed payloads, unknown metadata, and original ordering.
 */
export function collectReasoningDetails(existing, incoming) {
    const result = Array.isArray(existing) ? existing.map(item => structuredClone(item)) : [];
    if (!Array.isArray(incoming) || !incoming.length) {
        return result;
    }

    for (const raw of incoming) {
        const item = asObject(raw);
        if (!item) continue;
        const type = typeof item.type === 'string' && item.type.trim() ? item.type.trim() : '';

        if (type === 'reasoning.encrypted') {
            const isExactDuplicate = result.some(candidate =>
                candidate.type === 'reasoning.encrypted'
                && candidate.id === item.id
                && candidate.index === item.index
                && candidate.data === item.data,
            );
            if (isExactDuplicate) continue;

            const emptyTarget = item.id != null && item.id !== ''
                ? result.find(candidate =>
                    candidate.type === 'reasoning.encrypted'
                    && candidate.id === item.id
                    && candidate.index === item.index
                    && !candidate.data)
                : null;
            if (emptyTarget) {
                if (typeof item.data === 'string' && item.data) emptyTarget.data = item.data;
                mergeDetailIntoTarget(emptyTarget, item);
            } else {
                result.push(structuredClone(item));
            }
            continue;
        }

        const target = findMatchingDetailTarget(result, item, type);
        if (target) {
            mergeDetailIntoTarget(target, item);
        } else if (type) {
            result.push(structuredClone(item));
        }
    }

    return result;
}

/**
 * Validates and bounds `reasoning_details` without mutating or truncating accepted
 * blocks (which would corrupt cryptographic signatures or encrypted payloads).
 */
export function sanitizeReasoningDetails(items) {
    if (!Array.isArray(items) || !items.length) return [];
    const result = [];
    let totalBytes = 2; // "[]"
    for (const raw of items) {
        const item = asObject(raw);
        if (!item || typeof item.type !== 'string' || !item.type.trim()) continue;
        const clone = structuredClone(item);
        const itemBytes = Buffer.byteLength(JSON.stringify(clone), 'utf8') + (result.length ? 1 : 0);
        if (result.length >= MAX_CHAT_REASONING_DETAILS_ITEMS || totalBytes + itemBytes > MAX_CHAT_REASONING_DETAILS_BYTES) {
            break;
        }
        totalBytes += itemBytes;
        result.push(clone);
    }
    return result;
}

/**
 * Extracts visible plaintext reasoning from `reasoning_details` only.
 * Never returns encrypted payloads (`reasoning.encrypted` / `data`) or signatures.
 */
export function extractVisibleReasoningFromDetails(items) {
    if (!Array.isArray(items) || !items.length) return '';
    let out = '';
    for (const raw of items) {
        const item = asObject(raw);
        if (!item) continue;
        if (item.type === 'reasoning.text' && typeof item.text === 'string' && item.text.length > 0) {
            out += item.text;
        } else if (item.type === 'reasoning.summary' && typeof item.summary === 'string' && item.summary.length > 0) {
            out += item.summary;
        }
    }
    return out;
}

export function buildChatReasoningContinuity({
    provider = '',
    model = '',
    reasoningDetails = [],
    reasoning = '',
    reasoningField = undefined,
} = {}) {
    const sanitizedDetails = sanitizeReasoningDetails(reasoningDetails);
    const text = typeof reasoning === 'string' && reasoning.length > 0 ? reasoning : '';
    const boundedText = text && Buffer.byteLength(text, 'utf8') <= MAX_CHAT_REASONING_TEXT_BYTES ? text : '';
    if (!sanitizedDetails.length && !boundedText) {
        return null;
    }
    return {
        format: 'chat_completions',
        provider: String(provider || '').trim().toLowerCase(),
        model: String(model || '').trim(),
        ...(sanitizedDetails.length ? { reasoningDetails: sanitizedDetails } : {}),
        ...(boundedText ? { reasoning: boundedText } : {}),
        ...(reasoningField === 'reasoning_content' || reasoningField === 'reasoning' ? { reasoningField } : {}),
    };
}

/**
 * Identifies indices of assistant messages eligible for reasoning replay under `mode`:
 * - `disabled`: none.
 * - `active_chain`: only assistant `tool_calls` turns inside the trailing unresolved tool loop.
 * - `since_last_user`: assistant turns occurring strictly after the last `user` message.
 */
export function findEligibleReasoningMessageIndices(messages, mode) {
    const eligible = new Set();
    if (!Array.isArray(messages) || !messages.length || mode === TOOL_REASONING_MODES.DISABLED) {
        return eligible;
    }

    if (mode === TOOL_REASONING_MODES.ACTIVE_CHAIN) {
        let tail = messages.length - 1;
        while (tail >= 0 && (messages[tail]?.role === 'system' || messages[tail]?.role === 'developer')) {
            tail--;
        }
        if (tail < 0 || messages[tail]?.role !== 'tool') {
            return eligible;
        }
        for (let i = tail; i >= 0; i--) {
            const msg = messages[i];
            if (msg?.role === 'tool') continue;
            if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
                eligible.add(i);
                continue;
            }
            break;
        }
        return eligible;
    }

    if (mode === TOOL_REASONING_MODES.SINCE_LAST_USER) {
        let lastUserIdx = -1;
        for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i]?.role === 'user') {
                lastUserIdx = i;
                break;
            }
        }
        for (let i = lastUserIdx + 1; i < messages.length; i++) {
            if (messages[i]?.role === 'assistant') {
                eligible.add(i);
            }
        }
        return eligible;
    }

    return eligible;
}

function isMatchingChatContinuity(continuity, provider, model) {
    if (!continuity || typeof continuity !== 'object') return false;
    if (continuity.format !== 'chat_completions') return false;
    if (!provider || !model) return false;
    return continuity.provider === provider && continuity.model === model;
}

/**
 * Prepares Chat Completions messages for wire transmission:
 * - Always strips internal `providerContinuity`.
 * - Enforces Interleaved Thinking mode (`disabled` / `active_chain` / `since_last_user`).
 * - Enforces provider/model isolation on captured reasoning continuity.
 * - Serializes provider-appropriate wire fields (`reasoning_details` / `reasoning` on OpenRouter,
 *   `reasoning_content` on DeepSeek / vLLM) and never stamps empty `"reasoning_content": ""` on
 *   OpenRouter or completed historical turns.
 */
export function prepareChatCompletionMessages(messages, { provider = '', model = '', config = {} } = {}) {
    if (!Array.isArray(messages)) return messages;
    const normalizedProvider = String(provider || '').trim().toLowerCase();
    const normalizedModel = String(model || '').trim();
    const mode = resolveEffectiveToolReasoningMode({ provider: normalizedProvider, config });
    const eligible = findEligibleReasoningMessageIndices(messages, mode);
    const requiresDeepSeekPlaceholder = normalizedProvider === 'deepseek'
        && (Boolean(config?.includeReasoning)
            || config?.reasoning?.exclude === false
            || /reasoner/i.test(normalizedModel));

    return messages.map((rawMessage, index) => {
        if (!rawMessage || typeof rawMessage !== 'object') return rawMessage;
        const msg = { ...rawMessage };
        const hasContinuity = Object.hasOwn(msg, 'providerContinuity') && msg.providerContinuity != null;
        const continuity = hasContinuity ? msg.providerContinuity : null;
        delete msg.providerContinuity;

        if (msg.role !== 'assistant') {
            return msg;
        }

        const existingDetails = Array.isArray(msg.reasoning_details) && msg.reasoning_details.length > 0
            ? msg.reasoning_details
            : null;
        const existingReasoning = typeof msg.reasoning === 'string' && msg.reasoning.length > 0
            ? msg.reasoning
            : '';
        const existingReasoningContent = typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0
            ? msg.reasoning_content
            : '';

        delete msg.reasoning_details;
        delete msg.reasoning;
        delete msg.reasoning_content;

        if (!eligible.has(index)) {
            return msg;
        }

        const continuityMatches = hasContinuity
            ? isMatchingChatContinuity(continuity, normalizedProvider, normalizedModel)
            : false;

        if (normalizedProvider === 'openrouter') {
            const details = hasContinuity
                ? (continuityMatches ? sanitizeReasoningDetails(continuity.reasoningDetails) : [])
                : sanitizeReasoningDetails(existingDetails);
            const plain = hasContinuity
                ? (continuityMatches && typeof continuity.reasoning === 'string' ? continuity.reasoning : '')
                : (existingReasoning || existingReasoningContent);

            if (details.length > 0) {
                msg.reasoning_details = details;
            } else if (plain) {
                msg.reasoning = plain;
            }
            return msg;
        }

        if (normalizedProvider === 'deepseek') {
            const plain = hasContinuity
                ? (continuityMatches && typeof continuity.reasoning === 'string' ? continuity.reasoning : '')
                : (existingReasoningContent || existingReasoning);
            if (plain) {
                msg.reasoning_content = plain;
            } else if (requiresDeepSeekPlaceholder && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
                msg.reasoning_content = '';
            }
            return msg;
        }

        const details = hasContinuity
            ? (continuityMatches ? sanitizeReasoningDetails(continuity.reasoningDetails) : [])
            : sanitizeReasoningDetails(existingDetails);
        const plain = hasContinuity
            ? (continuityMatches && typeof continuity.reasoning === 'string' ? continuity.reasoning : '')
            : (existingReasoningContent || existingReasoning);
        const preferredField = hasContinuity
            ? (continuity?.reasoningField || 'reasoning_content')
            : (existingReasoningContent ? 'reasoning_content' : (existingReasoning ? 'reasoning' : 'reasoning_content'));

        if (details.length > 0) {
            msg.reasoning_details = details;
        } else if (plain) {
            msg[preferredField] = plain;
        }
        return msg;
    });
}

/**
 * Redacts encrypted payloads and signatures inside `reasoning_details` for diagnostic logs.
 */
export function redactReasoningDetailsForTrace(details) {
    if (!Array.isArray(details)) return details;
    return details.map(item => {
        const obj = asObject(item);
        if (!obj) return item;
        const copy = { ...obj };
        if (typeof copy.data === 'string' && copy.data.length > 0) {
            copy.data = '[encrypted reasoning omitted]';
        }
        if (typeof copy.signature === 'string' && copy.signature.length > 0) {
            copy.signature = '[reasoning signature omitted]';
        }
        return copy;
    });
}

export function redactChatMessagesForTrace(messages) {
    if (!Array.isArray(messages)) return messages;
    return messages.map(message => {
        if (!message || typeof message !== 'object') return message;
        let copy = null;
        const ensureCopy = () => {
            if (!copy) copy = { ...message };
            return copy;
        };
        if (Object.hasOwn(message, 'providerContinuity')) {
            delete ensureCopy().providerContinuity;
        }
        if (Array.isArray(message.reasoning_details)) {
            ensureCopy().reasoning_details = redactReasoningDetailsForTrace(message.reasoning_details);
        }
        if (typeof message.signature === 'string' && message.signature.length > 0) {
            ensureCopy().signature = '[reasoning signature omitted]';
        }
        if (Array.isArray(message.content)) {
            ensureCopy().content = message.content.map(part => {
                if (part?.type === 'input_audio') {
                    return { type: part.type, input_audio: { format: part.input_audio?.format, data: '[inline audio omitted]' } };
                }
                const key = part?.type;
                if (['image_url', 'video_url'].includes(key) && String(part[key]?.url).startsWith('data:')) {
                    return { ...part, [key]: { ...part[key], url: '[inline media omitted]' } };
                }
                return part;
            });
        }
        return copy || message;
    });
}
