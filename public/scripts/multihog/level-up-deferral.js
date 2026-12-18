import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';

// Deferral is UI state (per-chat opaque keys only). Eligibility is always checked against the SQLite queue.
const STORAGE_KEY = 'rpg_tracker_deferred_level_ups';
const MAX_CHATS = 100;
const deferredByChat = new Map();
let storageLoaded = false;

function loadDeferredFromStorage() {
    if (storageLoaded) return;
    storageLoaded = true;
    try {
        if (typeof globalThis.localStorage === 'undefined') return;
        const raw = globalThis.localStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return;
        for (const [chatId, list] of Object.entries(parsed)) {
            if (!Array.isArray(list) || !list.length) continue;
            deferredByChat.set(chatId, new Set(list.filter(entry => typeof entry === 'string')));
        }
        while (deferredByChat.size > MAX_CHATS) {
            deferredByChat.delete(deferredByChat.keys().next().value);
        }
    } catch { /* ignore unavailable or malformed UI storage */ }
}

function saveDeferredToStorage() {
    try {
        if (typeof globalThis.localStorage === 'undefined') return;
        const out = {};
        for (const [chatId, keys] of deferredByChat.entries()) {
            if (keys.size) out[chatId] = [...keys];
        }
        if (Object.keys(out).length) {
            globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
        } else {
            globalThis.localStorage.removeItem(STORAGE_KEY);
        }
    } catch { /* ignore storage quota or availability errors */ }
}

function key(item) {
    return JSON.stringify([item.actorId, item.newLevel, item.messageId, item.variantId, item.trackerRunId, Boolean(item.reverse)]);
}

export function deferLevelUps(chatId, items) {
    loadDeferredFromStorage();
    const keys = deferredByChat.get(chatId) || new Set();
    for (const item of items) keys.add(key(item));
    deferredByChat.delete(chatId);
    deferredByChat.set(chatId, keys);
    if (deferredByChat.size > MAX_CHATS) deferredByChat.delete(deferredByChat.keys().next().value);
    saveDeferredToStorage();
}

export function isLevelUpDeferred(chatId, item) {
    loadDeferredFromStorage();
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
    loadDeferredFromStorage();
    const keys = deferredByChat.get(chatId);
    if (!keys?.size) return [];
    const { progressionQueue, pendingLevelUp } = readStateComponent('tracker', {
        chatId, fields: ['progressionQueue', 'pendingLevelUp'],
    }).value;
    const queuedKeys = new Set((progressionQueue || []).map(key));
    let changed = false;
    for (const deferred of keys) {
        if (!queuedKeys.has(deferred)) {
            keys.delete(deferred);
            changed = true;
        }
    }
    if (!keys.size) {
        deferredByChat.delete(chatId);
        changed = true;
    }
    if (changed) saveDeferredToStorage();
    return nextQueuedLevelUps(progressionQueue).filter(item =>
        keys.has(key(item)) && pendingLevelUp?.actor?.actorId !== item.actorId);
}
