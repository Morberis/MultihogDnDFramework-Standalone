/* global MANAGE_PATH, CONNECTOR_NAME */
import { createRoot } from 'react-dom/client';

import { eventSource, event_types } from '/scripts/events.js';
import { getChatIdentity } from '/scripts/chat-state-client.js';
import { getRequestHeaders } from '/script.js';

// Never await indexing in a native event handler. The plugin re-reads the
// selected branch and settings itself, including for a newly installed save.
function observeActiveSave() {
    const types = new Set([event_types.CHAT_CHANGED, event_types.CHAT_LOADED, event_types.MESSAGE_RECEIVED,
        event_types.MESSAGE_SWIPED, event_types.MESSAGE_EDITED, event_types.MESSAGE_DELETED, event_types.GENERATION_ENDED].filter(Boolean));
    const controller = new AbortController();
    let queued = false;
    function notify() {
        if (queued) return;
        queued = true;
        queueMicrotask(async () => {
            queued = false;
            if (controller.signal.aborted) return;
            try {
                const current = getChatIdentity();
                if (current?.state !== 'loaded' || !current.chatId) return;
                await fetch(MANAGE_PATH.replace(/\/manage$/, '/v1/warm'), {
                    method: 'POST', cache: 'no-store', credentials: 'same-origin',
                    headers: getRequestHeaders(), signal: controller.signal,
                    body: JSON.stringify({ chatId: current.chatId }),
                });
            } catch {
                // A missed background opportunity leaves foreground recall available.
            }
        });
    }
    // The settings workspace runs in a separate tab. The marker contains
    // neither credentials nor a save identifier. Re-read native identity here.
    function settingsSaved(event) {
        if (event.key === 'voyage-recall:settings-saved' && event.newValue === '1') notify();
    }
    window.addEventListener('storage', settingsSaved);
    for (const type of types) eventSource.on(type, notify);
    notify();
    return () => {
        controller.abort();
        window.removeEventListener('storage', settingsSaved);
        for (const type of types) eventSource.removeListener(type, notify);
    };
}

const mounts = [];
let unbind;
export function init() {
    dispose();
    unbind = observeActiveSave();
    for (const id of ['extensions_settings', 'extensionsMenu']) {
        const surface = document.getElementById(id);
        if (!surface) continue;
        const slot = document.createElement('div');
        slot.className = 'connector-action';
        surface.append(slot);
        const root = createRoot(slot);
        root.render(<a href={MANAGE_PATH} target="_blank" rel="noopener noreferrer" className={id === 'extensionsMenu' ? 'list-group-item flex-container flexGap5' : 'menu_button'}>
            {CONNECTOR_NAME} settings
        </a>);
        mounts.push({ slot, root });
    }
}
export function dispose() {
    unbind?.();
    unbind = undefined;
    for (const { slot, root } of mounts.splice(0)) { root.unmount();slot.remove(); }
}
