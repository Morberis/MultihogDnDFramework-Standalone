import { readStateComponent, commitCampaignValues } from '../extensions/multihog/src/state/sqlite-state-store.js';

export function buildCharacterEconomyAnchorSection(economyAnchor) {
    const clean = String(economyAnchor || '').trim().slice(0, 1600);
    if (!clean) return '';
    return `\n\n--- ECONOMY ANCHOR (AUTHORITATIVE PRICING) ---\n${clean}\nPRICING RULE: Override generic D&D or module example prices (ignore sample values like "~350 GP"). Derive every item worth, starting cash amount, and gear price directly from the Benchmarks above: ordinary gear stays near the working-gear benchmark, +1/fine/enchanted gear scales modestly above it (not 20–50×), and starting pocket money matches a realistic fraction of the character's daily/weekly wage rather than a windfall.`;
}

export async function ensureCampaignEconomyAnchor({
    chatId,
    genre = '',
    premise = '',
    extraInstructions = '',
    connectionSettings = null,
    signal,
    read = readStateComponent,
    commit = commitCampaignValues,
    generate,
    refreshMain,
    refreshViews,
    syncView,
} = {}) {
    if (!chatId) return '';
    const existingCfg = read('campaign-config', { chatId, fields: ['economyAnchor'] });
    const existing = String(existingCfg?.value?.economyAnchor || '').trim();
    if (existing) return existing;

    const resolvedConnections = connectionSettings || await import('../extensions/multihog/character-creation-connection.js')
        .then(m => m.getCharacterCreationConnectionSettings());
    const generateFn = generate || await import('./adventure-wizard-client.js')
        .then(m => m.generateAdventureEconomyAnchor);

    let anchor = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            anchor = String(await generateFn({
                genre,
                premise,
                extraInstructions,
                connectionSettings: resolvedConnections,
                signal,
            }) || '').trim();
            break;
        } catch (error) {
            if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'CHAT_CHANGED' || attempt >= 1) {
                throw error;
            }
        }
    }
    if (!anchor) return '';

    const cfg = read('campaign-config', { chatId, fields: ['economyAnchor'] });
    await commit(
        { economyAnchor: anchor },
        { component: 'campaign-config', chatId: cfg.scopeId || chatId, expectedRevision: cfg.revision },
    );
    const refreshMainFn = refreshMain || await import('./main-prompt-runtime.js').then(m => m.refreshManagedMain);
    await refreshMainFn?.();
    if (refreshViews) {
        refreshViews();
    } else if (typeof document !== 'undefined') {
        const viewsMod = await import('./prompt-configuration-views.js');
        viewsMod.refreshPromptConfigurationViews(document);
    }
    if (syncView) {
        syncView();
    } else if (typeof document !== 'undefined') {
        const editorMod = await import('./economy-anchor-editor.js');
        editorMod.syncEconomyAnchorView();
    }
    return anchor;
}
