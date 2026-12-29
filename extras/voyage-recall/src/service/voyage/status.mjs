const RESULTS = Object.freeze({
    'recall-added': ['success', 'Voyage returned matching memories for this turn.'],
    'no-matches': ['empty', 'No matching Voyage memories were found for this turn.'],
    'insufficient-history': ['empty', 'Voyage recall needs more earlier chat history.'],
    'disabled': ['skipped', 'Voyage recall is disabled in settings.'],
    'chat-not-eligible': ['skipped', 'This chat is not linked to a registered Voyage opening.'],
    'world-unavailable': ['skipped', 'Voyage recall was skipped because the registered world changed.'],
    'settings-changed': ['skipped', 'Voyage settings changed during recall. Try again on the next turn.'],
    'cancelled': ['skipped', 'Voyage recall was cancelled for this turn.'],
    'context-unavailable': ['skipped', 'Voyage recall was skipped because the current chat context was unavailable.'],
    'missing-credentials': ['failed', 'Save a Voyage API key in settings to enable recall.'],
    'invalid-settings': ['failed', 'Check Voyage retrieval settings and choose a supported model.'],
    'scope-unavailable': ['failed', 'Voyage could not open this save’s recall data. Check the local cache, settings and file access.'],
    'settings-unavailable': ['failed', 'Voyage retrieval settings could not be read. Check the local settings file.'],
    'registered-world-unavailable': ['failed', 'The registered Voyage world could not be checked. Retry after the service is available.'],
    unauthorized: ['failed', 'Voyage rejected the saved API key. Check the key in Voyage settings.'],
    forbidden: ['failed', 'Voyage account access is not allowed for this model. Check account access.'],
    'rate-limited': ['failed', 'Voyage quota or rate limit was reached. Check usage and retry later.'],
    'bad-request': ['failed', 'Voyage rejected the request. Check the selected model and retrieval settings.'],
    'service-error': ['failed', 'Voyage is temporarily unavailable. Try again later.'],
    'http-error': ['failed', 'Voyage could not complete the request. Check settings and retry.'],
    timeout: ['failed', 'Voyage request timed out. Check network access and retry.'],
    transport: ['failed', 'Voyage could not be reached. Check network access and retry.'],
    'invalid-response': ['failed', 'Voyage returned invalid output. Check model compatibility and retry.'],
    configuration: ['failed', 'Save a valid Voyage API key and check retrieval settings.'],
    aborted: ['skipped', 'Voyage recall was cancelled for this turn.'],
    'recall-failed': ['failed', 'Voyage recall could not complete. Check settings and network access, then retry.'],
});

const VOYAGE_PROVIDER_FAULT_CODES = new Set([
    'unauthorized', 'forbidden', 'rate-limited', 'bad-request', 'service-error',
    'http-error', 'timeout', 'transport', 'invalid-response', 'configuration', 'aborted',
]);

export function isVoyageProviderFaultCode(code) {
    return typeof code === 'string' && VOYAGE_PROVIDER_FAULT_CODES.has(code);
}

export function reportVoyageStatus(onResult, code) {
    if (typeof onResult !== 'function') return;
    const safeCode = Object.hasOwn(RESULTS, code) ? code : 'recall-failed';
    const [status, message] = RESULTS[safeCode];
    const result = Object.freeze({ status, code: safeCode, message });
    try {
        const pending = onResult(result);
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {
        // Optional status reporting never affects the caller operation.
    }
}

export function recallStatusCode(result) {
    if (result?.status === 'ready') return 'recall-added';
    if (result?.status === 'empty') {
        return result.reason === 'insufficient-history' ? 'insufficient-history' : 'no-matches';
    }
    if (result?.status === 'disabled') return 'disabled';
    if (result?.reason === 'cancelled') return 'cancelled';
    if (result?.reason === 'timeout') return 'timeout';
    if (result?.reason === 'retrieval-failed') {
        return isVoyageProviderFaultCode(result.faultCode) ? result.faultCode : 'recall-failed';
    }
    if (result?.reason === 'scope-unavailable') return 'scope-unavailable';
    if (['scope-mismatch', 'turn-mismatch', 'source-mismatch', 'current-input-mismatch'].includes(result?.reason)) {
        return 'context-unavailable';
    }
    if (['invalid-input', 'invalid-history', 'message-too-large'].includes(result?.reason)) return 'context-unavailable';
    return 'recall-failed';
}
