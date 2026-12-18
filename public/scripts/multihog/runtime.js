let initialization;

function installStylesheet() {
    if (document.querySelector('link[data-first-party-multihog]')) return;
    for (const file of ['style.css', 'light-theme.css']) {
        const stylesheet = document.createElement('link');
        stylesheet.rel = 'stylesheet';
        stylesheet.href = `/scripts/extensions/multihog/${file}`;
        stylesheet.dataset.firstPartyMultihog = 'true';
        document.head.appendChild(stylesheet);
    }
}

/** Initialize Multihog explicitly as a first-party application subsystem. */
export function initFirstPartyMultihog() {
    if (initialization) return initialization;
    initialization = (async () => {
        installStylesheet();
        const module = await import('../extensions/multihog/index.js');
        await module.multihogReady;
    })();
    return initialization;
}

/** Forward server-owned turn progress to the Multihog panels once the subsystem is loaded. */
export function syncFirstPartyServerRun(run) {
    if (!initialization) return;
    void initialization
        .then(() => import('./generation-progress-view.js'))
        .then(({ syncServerGenerationProgress }) => syncServerGenerationProgress(run))
        .catch(error => console.warn('[Multihog] Server turn progress could not be applied:', error));
}

/** Captured routing and combat inputs, never the compatibility settings object. */
export async function readFirstPartyGenerationConfiguration() {
    await initFirstPartyMultihog();
    const { readGenerationConfiguration } = await import('./generation-configuration.js');
    return readGenerationConfiguration();
}

export async function readFirstPartyAgentConnection(kind) {
    await initFirstPartyMultihog();
    const { readAgentConnection } = await import('./generation-configuration.js');
    return readAgentConnection(kind);
}

/** Adopt campaign and lore revisions committed by a transactional swipe selection. */
export async function refreshFirstPartyCampaign(chatId) {
    await initFirstPartyMultihog();
    const module = await import('../extensions/multihog/index.js');
    return module.refreshCommittedCampaign(chatId);
}

/** Commit pending first-party edits before a server-owned turn snapshots profiles. */
export async function flushFirstPartyMultihogState() {
    await initFirstPartyMultihog();
    const store = await import('../extensions/multihog/src/state/sqlite-state-store.js');
    await store.flushStateSaves();
}

/** Core navigation is a UI lifecycle, separate from durable content events. */
export async function notifyFirstPartyChatOpened(identity) {
    if (!initialization) return;
    await initialization;
    const module = await import('../extensions/multihog/index.js');
    await module.openCommittedChat(Object.freeze({ chatId: identity.chatId, name: identity.name,
        revision: identity.revision, state: identity.state }));
}

/**
 * Phase 2 interception: when a pending level-up choice awaits on the current chat,
 * route the user's message directly to the Level-Up Agent instead of the Narrator.
 */
export async function maybeInterceptPendingLevelUp(options = {}) {
    await initFirstPartyMultihog();
    const { readStateComponent } = await import('../extensions/multihog/src/state/sqlite-state-store.js');
    const { getChatIdentity } = await import('../chat-state-client.js');
    const current = getChatIdentity();
    const chatId = options.chatId || current.chatId;
    if (!chatId || current.state !== 'loaded') return { intercepted: false };
    const tracker = readStateComponent('tracker', { chatId, fields: ['pendingLevelUp', 'progressionQueue'] });
    if (!tracker?.value?.pendingLevelUp) {
        const { runLevelUpAgent } = await import('./level-up-agent.js');
        let trigger = tracker?.value?.progressionQueue?.[0];
        while (trigger) {
            const result = await runLevelUpAgent({ chatId, trigger, onMessageCommitted: options.onAgentMessageCommitted });
            if (result?.status !== 'resolved' || getChatIdentity().chatId !== chatId) return { intercepted: true };
            trigger = readStateComponent('tracker', { chatId, fields: ['progressionQueue'] }).value?.progressionQueue?.[0];
        }
        return { intercepted: false };
    }
    const { resolvePendingLevelUp } = await import('./level-up-agent.js');
    return resolvePendingLevelUp({
        chatId,
        playerMessage: options.text,
        playerName: options.playerName,
        getHeaders: () => options.headers || {},
        onPlayerMessageCommitted: options.onPlayerMessageCommitted,
        onAgentMessageCommitted: options.onAgentMessageCommitted,
        onTrackerUpdated: options.onTrackerUpdated,
    });
}
