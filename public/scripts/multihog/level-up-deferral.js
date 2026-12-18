import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';

// Deferral is UI state. Eligibility is always checked against the SQLite queue.
const deferredByChat = new Map();

function key(item) {
    return JSON.stringify([item.actorId, item.newLevel, item.messageId, item.variantId, item.trackerRunId, Boolean(item.reverse)]);
}

export function deferLevelUps(chatId, items) {
    const keys = deferredByChat.get(chatId) || new Set();
    for (const item of items) keys.add(key(item));
    deferredByChat.delete(chatId);
    deferredByChat.set(chatId, keys);
    if (deferredByChat.size > 100) deferredByChat.delete(deferredByChat.keys().next().value);
}

export function isLevelUpDeferred(chatId, item) {
    return deferredByChat.get(chatId)?.has(key(item)) === true;
}

export function nextQueuedLevelUps(queue = []) {
    const seen = new Set();
    return queue.filter(item => {
        if (seen.has(item.actorId)) return false;
        seen.add(item.actorId);
        return true;
    });
}

export function readDeferredLevelUps(chatId) {
    const keys = deferredByChat.get(chatId);
    if (!keys?.size) return [];
    const { progressionQueue, pendingLevelUp } = readStateComponent('tracker', {
        chatId, fields: ['progressionQueue', 'pendingLevelUp'],
    }).value;
    const queuedKeys = new Set((progressionQueue || []).map(key));
    for (const deferred of keys) {
        if (!queuedKeys.has(deferred)) keys.delete(deferred);
    }
    if (!keys.size) deferredByChat.delete(chatId);
    return nextQueuedLevelUps(progressionQueue).filter(item =>
        keys.has(key(item)) && pendingLevelUp?.actor?.actorId !== item.actorId);
}
