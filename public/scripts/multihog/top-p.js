/**
 * Shared outbound `top_p` normalization and serialization rules.
 *
 * - Default/unset (`undefined`, `null`, empty string), invalid, negative, or `>= 1` values are omitted.
 * - Whenever reasoning effort or reasoning/thinking mode is active, `top_p` is unconditionally omitted.
 * - Only an explicit finite value in `[0, 1)` is emitted when reasoning is inactive.
 */

const INACTIVE_REASONING_EFFORTS = new Set(['', 'none', 'auto', 'disabled', 'off', 'false']);
const ACTIVE_THINKING_TYPES = new Set(['enabled', 'adaptive']);

function isActiveReasoningEffort(value) {
    const normalized = String(value ?? '').trim().toLowerCase();
    return !INACTIVE_REASONING_EFFORTS.has(normalized);
}

/**
 * Determine whether reasoning/thinking mode is active for an outbound request.
 * @param {{ reasoningEffort?: unknown, reasoning?: unknown, thinking?: unknown }} [context]
 * @returns {boolean}
 */
export function isReasoningActive({ reasoningEffort, reasoning, thinking } = {}) {
    if (isActiveReasoningEffort(reasoningEffort)) {
        return true;
    }
    if (reasoning && typeof reasoning === 'object' && isActiveReasoningEffort(reasoning.effort)) {
        return true;
    }
    if (thinking && typeof thinking === 'object') {
        const type = String(thinking.type ?? '').trim().toLowerCase();
        if (ACTIVE_THINKING_TYPES.has(type)) {
            return true;
        }
    }
    return false;
}

/**
 * Normalize a configured `top_p` value.
 * Returns `undefined` when unset, empty, invalid, `< 0`, or `>= 1` (including `1` / `1.0`).
 * @param {unknown} value
 * @returns {number | undefined}
 */
export function normalizeTopP(value) {
    if (value == null) return undefined;
    if (typeof value === 'string' && value.trim() === '') return undefined;
    if (typeof value === 'boolean') return undefined;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0 || numeric >= 1) {
        return undefined;
    }
    return numeric;
}

/**
 * Resolve the outbound `top_p` value for a request, stripping it whenever reasoning is active.
 * @param {unknown} value
 * @param {{ reasoningEffort?: unknown, reasoning?: unknown, thinking?: unknown }} [reasoningContext]
 * @returns {number | undefined}
 */
export function resolveOutboundTopP(value, reasoningContext = {}) {
    if (isReasoningActive(reasoningContext)) {
        return undefined;
    }
    return normalizeTopP(value);
}

/**
 * Enforce the outbound `top_p` serialization rule on a mutable request body object.
 * Deletes `body[key]` whenever unset, invalid, `>= 1`, or when reasoning/thinking is active.
 * @param {Record<string, any>} body
 * @param {{ key?: string, reasoningEffort?: unknown, reasoning?: unknown, thinking?: unknown }} [options]
 * @returns {Record<string, any>}
 */
export function sanitizeOutboundTopP(body, { key = 'top_p', reasoningEffort, reasoning, thinking } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return body;
    }
    const resolved = resolveOutboundTopP(body[key], {
        reasoningEffort: reasoningEffort ?? body.reasoning_effort,
        reasoning: reasoning ?? body.reasoning,
        thinking: thinking ?? body.thinking,
    });
    if (resolved === undefined) {
        delete body[key];
    } else {
        body[key] = resolved;
    }
    return body;
}
