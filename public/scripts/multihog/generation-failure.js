const HANDLED_FAILURES = new WeakSet();

/** Mark an error whose user-facing generation failure UI has already been handled. */
export function markServerGenerationFailureHandled(error) {
    if (error && typeof error === 'object') HANDLED_FAILURES.add(error);
    return error;
}

/** Return true when the core generation path already handled user notification for this error. */
export function isServerGenerationFailureHandled(error) {
    return Boolean(error && typeof error === 'object' && HANDLED_FAILURES.has(error));
}
