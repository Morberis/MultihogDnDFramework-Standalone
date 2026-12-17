/**
 * Pure parser and safe shallow-merge helper for user-supplied Extra Request Parameters (JSON).
 * Shared across browser settings validation and server LLM request dispatch.
 */
export const RESERVED_REQUEST_PARAM_KEYS = Object.freeze([
    'messages',
    'prompt',
    'model',
    'stream',
    'tools',
    'tool_choice',
    'functions',
    'function_call',
]);

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Parse and validate an Extra Request Parameters JSON string.
 * @param {string | null | undefined} raw Raw JSON string from settings/profile.
 * @param {object} [options]
 * @param {boolean} [options.protectResponseFormat=false] Strip `response_format` when active call uses structured output.
 * @param {string[]} [options.additionalReservedKeys=[]] Extra structural keys to strip for specific API formats.
 * @returns {{ valid: boolean, value: Record<string, unknown>, strippedKeys: string[], error: string | null }}
 */
export function parseExtraRequestParams(raw, { protectResponseFormat = false, additionalReservedKeys = [] } = {}) {
    if (raw == null || (typeof raw === 'string' && raw.trim() === '')) {
        return { valid: true, value: {}, strippedKeys: [], error: null };
    }
    if (typeof raw !== 'string') {
        return {
            valid: false,
            value: {},
            strippedKeys: [],
            error: 'Extra Request Parameters must be a JSON string.',
        };
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        return {
            valid: false,
            value: {},
            strippedKeys: [],
            error: `Invalid JSON: ${err.message}`,
        };
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return {
            valid: false,
            value: {},
            strippedKeys: [],
            error: 'Must be a JSON object (e.g., {"smoothing_factor": 0.25}).',
        };
    }

    const reserved = new Set(RESERVED_REQUEST_PARAM_KEYS);
    if (protectResponseFormat) {
        reserved.add('response_format');
    }
    for (const key of additionalReservedKeys) {
        if (typeof key === 'string' && key) {
            reserved.add(key);
        }
    }

    const value = {};
    const strippedKeys = [];
    for (const [key, entryValue] of Object.entries(parsed)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key) || reserved.has(key)) {
            strippedKeys.push(key);
            continue;
        }
        value[key] = entryValue;
    }

    return { valid: true, value, strippedKeys, error: null };
}

/**
 * Safely shallow-merge sanitized extra request parameters onto an outgoing LLM request body.
 * Never throws; logs a concise warning and skips merging if invalid JSON reaches request assembly.
 * @param {Record<string, unknown>} baseBody Engine-assembled request body.
 * @param {string | null | undefined} rawExtra Raw Extra Request Parameters JSON string.
 * @param {object} [options]
 * @param {boolean} [options.protectResponseFormat] Override structured-output protection (defaults to guarding when `baseBody.response_format` is set).
 * @param {string[]} [options.additionalReservedKeys=[]] Extra structural keys to strip.
 * @param {Function} [options.warn=console.warn] Logger for runtime invalid-JSON fail-safe.
 * @returns {Record<string, unknown>}
 */
export function mergeExtraRequestParams(baseBody, rawExtra, { protectResponseFormat, additionalReservedKeys = [], warn = console.warn } = {}) {
    const base = baseBody && typeof baseBody === 'object' && !Array.isArray(baseBody) ? { ...baseBody } : {};
    const shouldProtectResponseFormat = protectResponseFormat ?? Boolean(base.response_format);
    const parsed = parseExtraRequestParams(rawExtra, {
        protectResponseFormat: shouldProtectResponseFormat,
        additionalReservedKeys,
    });

    if (!parsed.valid) {
        warn?.('[Extra Request Params] Ignoring invalid JSON:', parsed.error);
        return base;
    }
    if (Object.keys(parsed.value).length === 0) {
        return base;
    }
    return { ...base, ...parsed.value };
}
