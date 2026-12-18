const workingStates = new Map();
const inFlightKeys = new Set();

/** Record transient UI working state while the Level-Up Agent is preparing or resolving a level-up. */
export function setLevelUpWorkingState({ chatId, previousLevel = null, targetLevel = null, phase = 'working', abort = null } = {}) {
    if (!chatId) return null;
    const abortFn = typeof abort === 'function' ? abort : null;
    const entry = {
        chatId,
        previousLevel: Number.isInteger(previousLevel) ? previousLevel : null,
        targetLevel: Number.isInteger(targetLevel) ? targetLevel : null,
        phase: phase === 'resolving' ? 'resolving' : 'working',
        abort: abortFn,
        canStop: Boolean(abortFn),
    };
    workingStates.set(chatId, entry);
    return entry;
}

/** Report whether the active Level-Up Agent pass for `chatId` can be stopped mid-output. */
export function canAbortLevelUpAgent(chatId) {
    if (!chatId) return false;
    return typeof workingStates.get(chatId)?.abort === 'function';
}

/** Abort the active Level-Up Agent pass for `chatId`, returning true when an abort was triggered. */
export function abortLevelUpAgent(chatId) {
    if (!chatId) return false;
    const entry = workingStates.get(chatId);
    if (typeof entry?.abort !== 'function') return false;
    entry.abort();
    return true;
}

/** Clear transient Level-Up working state for one chat, or all chats when omitted. */
export function clearLevelUpWorkingState(chatId = null) {
    if (!chatId) {
        workingStates.clear();
        return;
    }
    workingStates.delete(chatId);
}

/** Read transient Level-Up working state for a chat. */
export function getLevelUpWorkingState(chatId) {
    if (!chatId) return null;
    return workingStates.get(chatId) || null;
}

/** Report whether transient Level-Up working state is active for a chat. */
export function isLevelUpWorking(chatId) {
    if (!chatId) return false;
    return workingStates.has(chatId);
}

export function trackInFlightLevelUp(key) {
    if (!key || inFlightKeys.has(key)) return false;
    inFlightKeys.add(key);
    return true;
}

export function untrackInFlightLevelUp(key) {
    if (key) inFlightKeys.delete(key);
}

/** Report whether a Level-Up Agent pass or working banner is currently active for `chatId`. */
export function isLevelUpAgentActive(chatId) {
    if (!chatId) return false;
    if (workingStates.has(chatId)) return true;
    const prefix = `${chatId}:`;
    for (const key of inFlightKeys) {
        if (key.startsWith(prefix)) return true;
    }
    return false;
}
