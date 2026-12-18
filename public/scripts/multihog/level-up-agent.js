import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal, createSqliteChatMessageAppend } from '../chat-state-client.js';
import { resolveNativeUtilityProfile } from '../native-generation-profile.js';
import { runUtilityGeneration } from './utility-generation-client.js';
import {
    readStateComponent,
    commitCampaignValues,
    flushStateSaves,
} from '../extensions/multihog/src/state/sqlite-state-store.js';
import { computeDelta } from '../extensions/multihog/memo-processor.js';
import { applyLevelUpMemoSections } from './level-up-contract.js';
import {
    setLevelUpWorkingState,
    clearLevelUpWorkingState,
    trackInFlightLevelUp,
    untrackInFlightLevelUp,
    isLevelUpAgentActive,
} from './level-up-working-state.js';

export { isLevelUpAgentActive };

let chatRenderBridge = null;

/** Register the host chat renderer/notifier so background Level-Up runs render directly into chat. */
export function registerLevelUpChatBridge(bridge) {
    chatRenderBridge = bridge || null;
    return () => {
        if (chatRenderBridge === bridge) chatRenderBridge = null;
    };
}

/**
 * Resolve the dedicated Level-Up connection profile, falling back cleanly to the
 * default/utility connection whenever no dedicated profile is configured or available.
 */
export async function resolveLevelUpProfile({
    read = readStateComponent,
    resolveProfile = resolveNativeUtilityProfile,
    headers,
} = {}) {
    const global = read('global-config', {
        fields: [
            'levelUpConnectionSource',
            'levelUpConnectionProfileId',
            'levelUpCompletionPresetId',
            'levelUpMaxTokens',
        ],
    });
    const settings = global.value || {};
    const source = String(settings.levelUpConnectionSource || 'default');
    const profileId = String(settings.levelUpConnectionProfileId || '').trim();
    const presetId = String(settings.levelUpCompletionPresetId || '').trim();
    const maxTokens = Number(settings.levelUpMaxTokens) > 0 ? Number(settings.levelUpMaxTokens) : 0;

    if (source === 'profile' && profileId) {
        try {
            return await resolveProfile({
                headers,
                profileKey: 'level-up',
                settings: {
                    connectionSource: 'profile',
                    connectionProfileId: profileId,
                    completionPresetId: presetId,
                    ...(maxTokens ? { maxTokens } : {}),
                },
            });
        } catch (error) {
            console.warn('[Multihog] Dedicated Level-Up profile unavailable; falling back to default connection:', error);
        }
    }

    try {
        return await resolveProfile({
            headers,
            profileKey: 'level-up',
            settings: {
                connectionSource: 'default',
                connectionProfileId: '',
                completionPresetId: source === 'default' ? presetId : '',
                ...(maxTokens ? { maxTokens } : {}),
            },
        });
    } catch (error) {
        if (!presetId) throw error;
        return await resolveProfile({
            headers,
            profileKey: 'level-up',
            settings: {
                connectionSource: 'default',
                connectionProfileId: '',
                completionPresetId: '',
                ...(maxTokens ? { maxTokens } : {}),
            },
        });
    }
}

async function defaultAppendMessage(message, { headers, identity, signal, onMessageCommitted } = {}) {
    const fullMessage = {
        ...structuredClone(message),
        message_id: message.message_id || generateUuid(),
        send_date: message.send_date ?? Date.now(),
    };
    const commit = createSqliteChatMessageAppend({
        message: fullMessage,
        headers,
        identity: identity(),
        signal: signal(),
    });
    const result = await commit.commit();
    if (!result.detached) {
        (onMessageCommitted || chatRenderBridge?.onMessageCommitted)?.(fullMessage);
    }
    return { ...result, message: fullMessage };
}

/**
 * Phase 1: Run the accepted actor's next queued level.
 * Choice level-ups persist `pendingLevelUp` on the campaign tracker and pause normal narration.
 */
export async function runLevelUpAgent({
    chatId,
    trigger,
    read = readStateComponent,
    commit = commitCampaignValues,
    flush = flushStateSaves,
    identity = getChatIdentity,
    signal = getChatViewSignal,
    resolveProfile = resolveNativeUtilityProfile,
    runUtility = runUtilityGeneration,
    appendMessage = defaultAppendMessage,
    getHeaders = () => chatRenderBridge?.getHeaders?.() || {},
    onMessageCommitted,
    onTrackerUpdated,
} = {}) {
    if (!chatId || !trigger || !Number.isInteger(trigger.newLevel)) return null;
    const dedupeKey = `${chatId}:${trigger.newLevel}`;
    if (!trackInFlightLevelUp(dedupeKey)) return { skipped: 'in-flight' };

    try {
        await flush();
        if (trigger.actorId && !trigger.variantId) return { skipped: 'stale' };
        const currentIdentity = identity();
        if (currentIdentity.state !== 'loaded' || currentIdentity.chatId !== chatId) {
            return { skipped: 'chat-unloaded' };
        }
        const tracker = read('tracker', {
            chatId,
            fields: ['currentMemo', 'progressionQueue', 'lastProcessedLevel', 'pendingLevelUp'],
        });
        if (trigger.actorId && JSON.stringify(tracker.value.progressionQueue?.[0]) !== JSON.stringify(trigger)) return { skipped: 'stale' };
        if (!trigger.actorId && Number.isInteger(tracker.value?.lastProcessedLevel)
            && tracker.value.lastProcessedLevel >= trigger.newLevel) {
            clearLevelUpWorkingState(chatId);
            chatRenderBridge?.onBannerStateChanged?.();
            return { skipped: 'already-processed' };
        }
        if (Number.isInteger(tracker.value?.pendingLevelUp?.targetLevel)
            && tracker.value.pendingLevelUp.targetLevel >= trigger.newLevel) {
            clearLevelUpWorkingState(chatId);
            chatRenderBridge?.onBannerStateChanged?.();
            return { skipped: 'already-pending' };
        }

        setLevelUpWorkingState({
            chatId,
            previousLevel: trigger.previousLevel,
            targetLevel: trigger.newLevel,
            phase: 'working',
        });
        chatRenderBridge?.onBannerStateChanged?.();

        const headers = getHeaders();
        const profile = await resolveLevelUpProfile({ read, resolveProfile, headers });
        const global = read('global-config', { fields: [] });
        const campaign = read('campaign-config', { chatId, fields: [] });
        const viewSignal = signal();
        if (viewSignal.aborted || identity().chatId !== chatId) return { skipped: 'chat-changed' };

        const run = await runUtility({
            callerId: 'level-up-agent',
            purpose: 'Level-Up Agent',
            scope: 'campaign',
            chatId,
            expectedChatRevision: currentIdentity.revision,
            expectedGlobalRevision: global.revision,
            expectedCampaignRevision: campaign.revision,
            expectedTrackerRevision: tracker.revision,
            profileId: profile.id,
            expectedProfileRevision: profile.revision,
            intent: {
                kind: 'level-up',
                previousLevel: trigger.previousLevel,
                newLevel: trigger.newLevel,
                currentXp: trigger.currentXp,
                xpThreshold: trigger.xpThreshold,
                rolledXp: trigger.rolledXp,
                nextThreshold: trigger.nextThreshold,
            },
            headers,
            signal: viewSignal,
        });

        const result = run?.output?.levelUp;
        if (!result) throw new Error('Level-Up Agent returned no structured progression output.');
        if (viewSignal.aborted || identity().chatId !== chatId) return { skipped: 'chat-changed' };

        const latestTracker = read('tracker', { chatId, fields: ['currentMemo', 'progressionQueue', 'lastProcessedLevel', 'pendingLevelUp'] });
        if (latestTracker.revision !== tracker.revision || identity().revision !== currentIdentity.revision) throw new Error('The campaign changed during advancement.');
        const priorMemo = String(latestTracker.value?.currentMemo || '');

        if (!result.requiresChoice) {
            const nextMemo = applyLevelUpMemoSections(priorMemo, result.updatedMemoSections, {
                newLevel: trigger.newLevel, actor: trigger.actorId ? trigger : null,
                rolledXp: trigger.currentXp,
            });
            const lastDelta = computeDelta(priorMemo, nextMemo);
            await commit({
                currentMemo: nextMemo,
                lastDelta,
                ...(trigger.actorId ? { progressionQueue: tracker.value.progressionQueue.slice(1) } : { lastProcessedLevel: trigger.newLevel }),
                pendingLevelUp: null,
            }, {
                chatId,
                component: 'tracker',
                expectedRevision: latestTracker.revision,
                mutationId: generateUuid(),
            });
            if (viewSignal.aborted || identity().chatId !== chatId) return { skipped: 'chat-changed' };
            await appendMessage({
                name: 'Level-Up Agent',
                is_user: false,
                is_system: true,
                mes: result.summaryMarkdown,
                extra: {
                    type: 'level_up',
                    multihogLevelUp: true,
                    levelUpPhase: 'resolved',
                    targetLevel: trigger.newLevel,
                },
            }, { headers, identity, signal, onMessageCommitted });
            clearLevelUpWorkingState(chatId);
            untrackInFlightLevelUp(dedupeKey);
            chatRenderBridge?.onBannerStateChanged?.();
            onTrackerUpdated?.();
            chatRenderBridge?.onTrackerUpdated?.();
            return { status: 'resolved', targetLevel: trigger.newLevel, result };
        }

        const pendingLevelUp = {
            ...(trigger.actorId ? { actor: trigger } : {}),
            previousLevel: trigger.previousLevel,
            targetLevel: trigger.newLevel,
            currentXp: trigger.currentXp,
            xpThreshold: trigger.xpThreshold,
            rolledXp: trigger.rolledXp,
            nextThreshold: trigger.nextThreshold,
            precomputedGains: {
                ...(result.precomputedGains || {}),
                updatedBlocks: result.updatedMemoSections || {},
            },
            choicePrompt: result.choicePrompt || '',
            requiresChoiceReason: result.requiresChoiceReason || 'Player build choice required.',
            createdAt: Date.now(),
        };
        await commit({ pendingLevelUp }, {
            chatId,
            component: 'tracker',
            expectedRevision: latestTracker.revision,
            mutationId: generateUuid(),
        });
        if (viewSignal.aborted || identity().chatId !== chatId) return { skipped: 'chat-changed' };
        await appendMessage({
            name: 'Level-Up Agent',
            is_user: false,
            is_system: true,
            mes: [result.summaryMarkdown, result.choicePrompt && !result.summaryMarkdown.includes(result.choicePrompt)
                ? result.choicePrompt : ''].filter(Boolean).join('\n\n'),
            extra: {
                type: 'level_up',
                multihogLevelUp: true,
                levelUpPhase: 'proposal',
                targetLevel: trigger.newLevel,
            },
        }, { headers, identity, signal, onMessageCommitted });
        clearLevelUpWorkingState(chatId);
        untrackInFlightLevelUp(dedupeKey);
        chatRenderBridge?.onBannerStateChanged?.();
        onTrackerUpdated?.();
        chatRenderBridge?.onTrackerUpdated?.();
        return { status: 'pending', targetLevel: trigger.newLevel, pendingLevelUp, result };
    } finally {
        untrackInFlightLevelUp(dedupeKey);
        clearLevelUpWorkingState(chatId);
        chatRenderBridge?.onBannerStateChanged?.();
    }
}

/**
 * Phase 2: If `pendingLevelUp` is active on the current chat, intercept the user's
 * next message before it reaches the Narrator and route it to the Level-Up Agent.
 */
export async function resolvePendingLevelUp({
    chatId,
    playerMessage,
    playerName = 'Player',
    read = readStateComponent,
    commit = commitCampaignValues,
    flush = flushStateSaves,
    identity = getChatIdentity,
    signal = getChatViewSignal,
    resolveProfile = resolveNativeUtilityProfile,
    runUtility = runUtilityGeneration,
    appendMessage = defaultAppendMessage,
    getHeaders = () => chatRenderBridge?.getHeaders?.() || {},
    onPlayerMessageCommitted,
    onAgentMessageCommitted,
    onTrackerUpdated,
} = {}) {
    await flush();
    const currentIdentity = identity();
    const activeChatId = chatId || currentIdentity.chatId;
    if (!activeChatId || currentIdentity.state !== 'loaded') return { intercepted: false };

    const tracker = read('tracker', {
        chatId: activeChatId,
        fields: ['currentMemo', 'progressionQueue', 'pendingLevelUp', 'lastProcessedLevel'],
    });
    const pending = tracker.value?.pendingLevelUp;
    if (!pending || !Number.isInteger(pending.targetLevel)) return { intercepted: false };

    const text = String(playerMessage || '').trim();
    if (!text) return { intercepted: false };

    const headers = getHeaders();
    const viewSignal = signal();
    const resolvingKey = `${activeChatId}:resolve:${pending.targetLevel}`;
    if (!trackInFlightLevelUp(resolvingKey)) return { intercepted: true };
    setLevelUpWorkingState({
        chatId: activeChatId,
        previousLevel: pending.previousLevel,
        targetLevel: pending.targetLevel,
        phase: 'resolving',
    });
    chatRenderBridge?.onBannerStateChanged?.();

    try {
        await appendMessage({
            name: playerName || 'Player',
            is_user: true,
            is_system: false,
            mes: text,
            extra: {
                multihogLevelUp: true,
                levelUpPhase: 'choice',
                targetLevel: pending.targetLevel,
            },
        }, { headers, identity, signal, onMessageCommitted: onPlayerMessageCommitted });

        if (viewSignal.aborted || identity().chatId !== activeChatId) {
            return { intercepted: true, detached: true };
        }

        const profile = await resolveLevelUpProfile({ read, resolveProfile, headers });
        const freshIdentity = identity();
        const global = read('global-config', { fields: [] });
        const campaign = read('campaign-config', { chatId: activeChatId, fields: [] });
        const freshTracker = read('tracker', { chatId: activeChatId, fields: ['currentMemo', 'progressionQueue', 'pendingLevelUp'] });

        if (freshTracker.revision !== tracker.revision) throw new Error('Review the updated memo before resolving the choice.');
        const run = await runUtility({
            callerId: 'level-up-agent',
            purpose: 'Level-Up Agent',
            scope: 'campaign',
            chatId: activeChatId,
            expectedChatRevision: freshIdentity.revision,
            expectedGlobalRevision: global.revision,
            expectedCampaignRevision: campaign.revision,
            expectedTrackerRevision: freshTracker.revision,
            profileId: profile.id,
            expectedProfileRevision: profile.revision,
            intent: {
                kind: 'level-up-resolve',
                playerMessage: text,
            },
            headers,
            signal: viewSignal,
        });

        const result = run?.output?.levelUpResolve;
        if (!result) throw new Error('Level-Up Agent returned no resolution output.');
        if (viewSignal.aborted || identity().chatId !== activeChatId) {
            return { intercepted: true, detached: true };
        }

        if (result.resolved) {
            const latestTracker = read('tracker', { chatId: activeChatId, fields: ['currentMemo', 'progressionQueue'] });
            if (latestTracker.revision !== freshTracker.revision || identity().revision !== freshIdentity.revision) throw new Error('The campaign changed during advancement.');
            const priorMemo = String(latestTracker.value?.currentMemo || '');
            const nextMemo = applyLevelUpMemoSections(priorMemo, result.updatedMemoSections, {
                newLevel: pending.targetLevel, actor: pending.actor,
                rolledXp: pending.currentXp ?? pending.rolledXp,
            });
            const lastDelta = computeDelta(priorMemo, nextMemo);
            await commit({
                currentMemo: nextMemo,
                lastDelta,
                ...(pending.actor ? { progressionQueue: latestTracker.value.progressionQueue.slice(1) } : { lastProcessedLevel: pending.targetLevel }),
                pendingLevelUp: null,
            }, {
                chatId: activeChatId,
                component: 'tracker',
                expectedRevision: latestTracker.revision,
                mutationId: generateUuid(),
            });
            if (viewSignal.aborted || identity().chatId !== activeChatId) return { intercepted: true, detached: true };
            await appendMessage({
                name: 'Level-Up Agent',
                is_user: false,
                is_system: true,
                mes: result.replyMarkdown,
                extra: {
                    type: 'level_up',
                    multihogLevelUp: true,
                    levelUpPhase: 'resolved',
                    targetLevel: pending.targetLevel,
                },
            }, { headers, identity, signal, onMessageCommitted: onAgentMessageCommitted });
            clearLevelUpWorkingState(activeChatId);
            untrackInFlightLevelUp(resolvingKey);
            chatRenderBridge?.onBannerStateChanged?.();
            onTrackerUpdated?.();
            chatRenderBridge?.onTrackerUpdated?.();
            return { intercepted: true, resolved: true, targetLevel: pending.targetLevel, result };
        }

        await appendMessage({
            name: 'Level-Up Agent',
            is_user: false,
            is_system: true,
            mes: result.replyMarkdown,
            extra: {
                type: 'level_up',
                multihogLevelUp: true,
                levelUpPhase: 'clarify',
                targetLevel: pending.targetLevel,
            },
        }, { headers, identity, signal, onMessageCommitted: onAgentMessageCommitted });
        clearLevelUpWorkingState(activeChatId);
        untrackInFlightLevelUp(resolvingKey);
        chatRenderBridge?.onBannerStateChanged?.();
        return { intercepted: true, resolved: false, targetLevel: pending.targetLevel, result };
    } finally {
        untrackInFlightLevelUp(resolvingKey);
        clearLevelUpWorkingState(activeChatId);
        chatRenderBridge?.onBannerStateChanged?.();
    }
}

/** Escape hatch: clear a pending level-up and mark its target level processed. */
export async function dismissPendingLevelUp({
    chatId,
    read = readStateComponent,
    commit = commitCampaignValues,
    identity = getChatIdentity,
    onTrackerUpdated,
} = {}) {
    const activeChatId = chatId || identity().chatId;
    if (!activeChatId) return false;
    const tracker = read('tracker', { chatId: activeChatId, fields: ['pendingLevelUp', 'lastProcessedLevel'] });
    const pending = tracker.value?.pendingLevelUp;
    if (!pending) return false;
    const nextProcessed = Math.max(
        Number(tracker.value?.lastProcessedLevel || 0),
        Number(pending.targetLevel || 0),
    ) || null;
    await commit({
        pendingLevelUp: null,
        ...(!pending.actor && nextProcessed ? { lastProcessedLevel: nextProcessed } : {}),
    }, {
        chatId: activeChatId,
        component: 'tracker',
        expectedRevision: tracker.revision,
        mutationId: generateUuid(),
    });
    onTrackerUpdated?.();
    chatRenderBridge?.onTrackerUpdated?.();
    return true;
}
