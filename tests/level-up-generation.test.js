import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { executeStateTrackerJob } from '../src/multihog/state-tracker-executor.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { MULTIHOG_COMPONENTS } from '../public/scripts/multihog/schema-registry.js';
import { composeNarratorMessages } from '../public/scripts/multihog/prompt-snapshot.js';

describe('server-owned Level-Up Agent pipeline', () => {
    let directories;
    let app;
    let chats;
    let lore;
    let multihog;
    let chat;
    let profile;

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-levelup-'));
        directories = {
            root,
            chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'),
            worlds: path.join(root, 'worlds'),
        };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(root);
        chat = chats.createChat({
            kind: 'character',
            ownerKey: 'sera',
            name: 'Level-Up Campaign',
            messages: [
                { message_id: 'm1', name: 'Player', is_user: true, mes: 'I swing my warhammer at the goblin chief.' },
                { message_id: 'm2', name: 'Narrator', is_user: false, mes: 'The goblin chief falls!' },
                {
                    message_id: 'm3',
                    name: 'Level-Up Agent',
                    is_user: false,
                    is_system: true,
                    mes: '⬆ LEVEL UP — Now Level 3.',
                    extra: { type: 'level_up', multihogLevelUp: true },
                },
            ],
            mutationId: 'create-chat',
        });
        profile = multihog.saveGenerationProfile({
            name: 'Heavy Reasoning',
            provider: 'openrouter',
            config: { model: 'test/reasoning-model' },
            secretRefs: { apiKey: 'api_key_openrouter' },
            expectedRevision: 0,
            mutationId: 'create-profile',
        });
    });

    afterEach(() => {
        multihog?.close();
        chats?.close();
        lore?.close();
        app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    async function finalizeTrackerTurn(memoBefore, trackerOutput) {
        const trackerBefore = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        if (memoBefore !== undefined) {
            multihog.commitComponent({
                scope: 'campaign',
                scopeId: chat.chatId,
                component: MULTIHOG_COMPONENTS.TRACKER,
                expectedRevision: trackerBefore.revision,
                mutationId: `seed-${Date.now()}-${Math.random()}`,
                operations: [{ type: 'set', path: 'currentMemo', value: memoBefore }],
            });
        }
        const refreshedChat = chats.getChat(chat.chatId);
        const queued = chats.queueGeneration({
            chatId: chat.chatId,
            expectedRevision: refreshedChat.revision,
            loadToken: refreshedChat.loadToken,
            mutationId: `turn-${Date.now()}-${Math.random()}`,
            userMessage: { name: 'Player', is_user: true, mes: 'Finish the fight.' },
            profileId: profile.id,
        });
        const pre = multihog.claimNextJob();
        multihog.completeJob({ jobId: pre.id, leaseToken: pre.leaseToken });
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({
            runId: queued.runId,
            jobId: narrator.id,
            leaseToken: narrator.leaseToken,
            mutationId: `fin-${Date.now()}-${Math.random()}`,
            payload: { name: 'Narrator', is_user: false, mes: 'Battle ends.' },
        });
        for (const kind of ['map-and-relationships', 'keyword-activation']) {
            const job = multihog.claimNextJob({ kinds: [kind] });
            multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken });
        }
        const trackerJob = multihog.claimNextJob({ kinds: ['state-tracker'] });
        const result = await executeStateTrackerJob({
            repository: multihog,
            chats,
            lore,
            job: trackerJob,
            directories,
            readSecret: () => 'sk-test-secret',
            provider: {
                async *dispatch() {
                    yield { type: 'delta', text: trackerOutput };
                    yield { type: 'done' };
                },
            },
        });
        while (true) {
            const remaining = multihog.claimNextJob();
            if (!remaining) break;
            multihog.completeJob({ jobId: remaining.id, leaseToken: remaining.leaseToken, output: { skipped: 'test' } });
        }
        return result;
    }

    test('commits normalized opening XP for the player and party', () => {
        const tracker = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        multihog.commitComponent({
            scope: 'campaign',
            scopeId: chat.chatId,
            component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: tracker.revision,
            mutationId: 'seed-opening-xp',
            operations: [{
                type: 'set',
                path: 'currentMemo',
                value: '[XP]Level: 4 | XP: 0/300[/XP]\n[PARTY]Lyra: 21/21 HP\nLevel: 4 | XP: 500/300[/PARTY]',
            }],
        });
        const saved = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        expect(saved.value.currentMemo).toContain('[XP]\nLevel: 4 | XP: 2,700/6,500\n[/XP]');
        expect(saved.value.currentMemo).toContain('Lyra: 21/21 HP\nLevel: 4 | XP: 2,700/6,500');
    });

    test('State Tracker deterministically detects [XP] threshold crossings and level increases without double-firing', async () => {
        const result = await finalizeTrackerTurn(
            '[XP]\nLevel: 2 | XP: 700/900\n[/XP]\n\n[CHARACTER]\nAlden (Fighter): 20/20 HP\n[/CHARACTER]',
            '[XP]\nLevel: 2 | XP: 1,050/900\n[/XP]',
        );
        const trackerJob = result.jobs.find(j => j.kind === 'state-tracker');
        expect(trackerJob.output.levelUp).toBe(true);
        expect(trackerJob.output.levelUpTrigger).toMatchObject({
            previousLevel: 2,
            newLevel: 3,
            rolledXp: 1050,
            nextThreshold: 2700,
        });

        // Mark Level 3 as processed and verify subsequent save does not re-trigger
        const tracker = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        multihog.commitComponent({
            scope: 'campaign',
            scopeId: chat.chatId,
            component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: tracker.revision,
            mutationId: 'mark-processed-3',
            operations: [
                { type: 'set', path: 'lastProcessedLevel', value: 3 },
                { type: 'set', path: 'currentMemo', value: '[XP]\nLevel: 3 | XP: 150/2,700\n[/XP]' },
            ],
        });
        const secondResult = await finalizeTrackerTurn(
            undefined,
            '[XP]\nLevel: 3 | XP: 400/2,700\n[/XP]',
        );
        const secondTracker = secondResult.jobs.find(j => j.kind === 'state-tracker');
        expect(secondTracker.output.levelUp).toBe(false);
        expect(secondTracker.output.levelUpTrigger).toBeNull();
    });

    test('queues isolated level-up & level-up-resolve runs with reference docs and excludes unrelated lore', async () => {
        lore.commitEntries({
            scopeId: chat.chatId,
            mutationId: 'seed-lore',
            operations: [{
                op: 'create',
                book: 'Campaign Lore',
                category: 'Location',
                label: 'Secret Vault',
                keys: ['Vault'],
                content: 'UNRELATED_LORE_SECRET_CONTENT',
            }],
        });

        const global = multihog.commitComponent({
            scope: 'global',
            scopeId: 'current',
            component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
            expectedRevision: 0,
            mutationId: 'seed-global-docs',
            operations: [{
                type: 'set',
                path: 'levelUpReferenceDocs',
                value: [{ id: 'g1', title: 'Global Feat Rules', content: 'GLOBAL_LEVEL_UP_RULE_TEXT', enabled: true, updatedAt: 1 }],
            }],
        });
        const campaign = multihog.commitComponent({
            scope: 'campaign',
            scopeId: chat.chatId,
            component: MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG,
            expectedRevision: 0,
            mutationId: 'seed-campaign-docs',
            operations: [{
                type: 'set',
                path: 'campaignLevelUpReferenceDocs',
                value: [{ id: 'c1', title: 'Fighter Trajectory', content: 'CAMPAIGN_LEVEL_UP_RULE_TEXT', enabled: true, updatedAt: 2 }],
            }],
        });
        const tracker = multihog.commitComponent({
            scope: 'campaign',
            scopeId: chat.chatId,
            component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: 0,
            mutationId: 'seed-tracker-for-lvl',
            operations: [{
                type: 'set',
                path: 'currentMemo',
                value: '[XP]\nLevel: 3 | XP: 2,800/2,700\n[/XP]\n\n[CHARACTER]\nAlden (Fighter): 27/27 HP\n[/CHARACTER]\n\n[PARTY]\nLyra (Cleric): 21/21 HP\n[/PARTY]',
            }],
        });

        const currentChat = chats.getChat(chat.chatId);
        // Phase 2 must fail closed when no pendingLevelUp exists
        expect(() => multihog.queueUtilityRun({
            callerId: 'level-up-agent',
            purpose: 'Level-Up Agent',
            scope: 'campaign',
            chatId: chat.chatId,
            expectedChatRevision: currentChat.revision,
            expectedGlobalRevision: global.revision,
            expectedCampaignRevision: campaign.revision,
            expectedTrackerRevision: tracker.revision,
            profileId: profile.id,
            expectedProfileRevision: profile.revision,
            intent: { kind: 'level-up-resolve', playerMessage: 'Option C: Toughness' },
            mutationId: 'resolve-without-pending',
        })).toThrow(expect.objectContaining({ code: 'PENDING_LEVEL_UP_REQUIRED' }));

        // Phase 1 builds isolated prompt with reference docs & no unrelated lore
        const queued = multihog.queueUtilityRun({
            callerId: 'level-up-agent',
            purpose: 'Level-Up Agent',
            scope: 'campaign',
            chatId: chat.chatId,
            expectedChatRevision: currentChat.revision,
            expectedGlobalRevision: global.revision,
            expectedCampaignRevision: campaign.revision,
            expectedTrackerRevision: tracker.revision,
            profileId: profile.id,
            expectedProfileRevision: profile.revision,
            intent: {
                kind: 'level-up',
                previousLevel: 3,
                newLevel: 4,
                currentXp: 2800,
                xpThreshold: 2700,
                rolledXp: 100,
                nextThreshold: 6500,
            },
            mutationId: 'queue-phase1',
        });

        const frozen = multihog.getUtilityRun(queued.runId);
        const promptBlob = frozen.messages.map(m => m.content).join('\n');
        expect(promptBlob).toContain('GLOBAL_LEVEL_UP_RULE_TEXT');
        expect(promptBlob).toContain('CAMPAIGN_LEVEL_UP_RULE_TEXT');
        expect(promptBlob).toContain('Alden (Fighter)');
        expect(promptBlob).toContain('Lyra (Cleric)');
        expect(promptBlob).not.toContain('UNRELATED_LORE_SECRET_CONTENT');
        expect(promptBlob).not.toContain('⬆ LEVEL UP — Now Level 3.');

        const provider = {
            async *dispatch() {
                yield {
                    type: 'delta',
                    text: JSON.stringify({
                        requiresChoice: true,
                        requiresChoiceReason: 'Level 4 ASI/Feat',
                        precomputedGains: {
                            hpGainSummary: '+7 Max HP',
                            newFeatures: ['ASI/Feat'],
                            babAndAprSummary: 'BAB +4',
                            skillPointsSummary: '+2 Skill Pts',
                            partySyncDeltas: ['Lyra: +5 HP | +1 Level 2 spell slot'],
                        },
                        choicePrompt: 'Option A / B / C',
                        summaryMarkdown: '⬆ LEVEL UP — Now Level 4.\n→ Awaiting your choice before the story continues.',
                        updatedMemoSections: { XP: '', CHARACTER: '', PARTY: '', ABILITIES: '', SPELLS: '' },
                    }),
                };
                yield { type: 'done' };
            },
        };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider, readSecret: () => 'sk-test-secret' });
        await coordinator.waitForIdle();
        const completed = multihog.getUtilityRun(queued.runId);
        expect(completed.status).toBe('succeeded');
        expect(completed.output.levelUp).toMatchObject({ requiresChoice: true, targetLevel: 4 });
    });

    test('defers image jobs while Level-Up Agent is queued, active, or pending handoff, and includes <choices><button> emoji guidance', async () => {
        const result = await finalizeTrackerTurn(
            '[XP]\nLevel: 2 | XP: 700/900\n[/XP]\n\n[CHARACTER]\nAlden (Fighter): 20/20 HP\n[/CHARACTER]',
            '[XP]\nLevel: 2 | XP: 1,050/900\n[/XP]',
        );
        expect(multihog.getGenerationRun(result.id).status).toBe('finalized');

        // Immediately after State Tracker succeeds with a level-up trigger (and before
        // client calls /api/multihog/utility/start), image jobs must be deferred.
        expect(multihog.hasPendingLevelUpWork()).toBe(true);

        const refreshedChat = chats.getChat(chat.chatId);
        const queuedImage = multihog.images.queue({
            chatId: chat.chatId,
            expectedChatRevision: refreshedChat.revision,
            expectedVisualRevision: 0,
            target: null,
            prompt: 'Scene art illustration',
            model: 'flux',
            allowFallback: false,
            mutationId: 'defer-image-until-levelup',
        });

        const coordinator = new GenerationCoordinator(multihog, {
            chats,
            directories,
            readSecret: () => 'sk-test-secret',
            imageFetch: async () => {
                throw new Error('Image fetch should not execute before Level-Up completes');
            },
        });
        coordinator.runOnce();
        expect(coordinator.imageInFlight.size).toBe(0);
        expect(multihog.images.get(queuedImage.jobId).status).toBe('queued');

        // Queue a Level-Up utility run (choice level 4) and verify prompt requires <choices><button> + emojis.
        const global = multihog.getComponent('global', 'current', MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
        const campaign = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG);
        const tracker = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        const levelUpRun = multihog.queueUtilityRun({
            callerId: 'level-up-agent',
            purpose: 'Level-Up Agent',
            scope: 'campaign',
            chatId: chat.chatId,
            expectedChatRevision: refreshedChat.revision,
            expectedGlobalRevision: global.revision,
            expectedCampaignRevision: campaign.revision,
            expectedTrackerRevision: tracker.revision,
            profileId: profile.id,
            expectedProfileRevision: profile.revision,
            intent: {
                kind: 'level-up',
                previousLevel: 3,
                newLevel: 4,
                currentXp: 2800,
                xpThreshold: 2700,
                rolledXp: 100,
                nextThreshold: 6500,
            },
            mutationId: 'queue-levelup-before-image',
        });

        const runRecord = multihog.getUtilityRun(levelUpRun.runId);
        expect(runRecord.messages[0].content).toContain('<choices>');
        expect(runRecord.messages[0].content).toContain('<button>');
        expect(runRecord.messages[0].content).toContain('emoji');

        // Claiming utility runs prioritizes level-up-agent, and image claiming remains deferred while running.
        const claimedUtility = multihog.claimNextUtilityRun();
        expect(claimedUtility.id).toBe(levelUpRun.runId);
        expect(multihog.hasPendingLevelUpWork()).toBe(true);
        coordinator.runOnce();
        expect(coordinator.imageInFlight.size).toBe(0);

        // Once the Level-Up Agent run completes and tracker commits pendingLevelUp/lastProcessedLevel,
        // image work is immediately unblocked and claimable.
        multihog.completeUtilityRun({
            runId: levelUpRun.runId,
            leaseToken: claimedUtility.leaseToken,
            output: {
                levelUp: {
                    targetLevel: 4,
                    requiresChoice: false,
                    requiresChoiceReason: '',
                    precomputedGains: { hpGainSummary: '+7 Max HP', newFeatures: [], babAndAprSummary: 'BAB +4', skillPointsSummary: '+2', partySyncDeltas: [] },
                    choicePrompt: '',
                    summaryMarkdown: '⬆ LEVEL UP — Now Level 4.',
                    updatedMemoSections: { XP: 'Level: 4 | XP: 100/6,500', CHARACTER: '', PARTY: '', ABILITIES: '', SPELLS: '' },
                },
            },
        });
        multihog.commitComponent({
            scope: 'campaign',
            scopeId: chat.chatId,
            component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: tracker.revision,
            mutationId: 'commit-processed-4',
            operations: [{ type: 'set', path: 'lastProcessedLevel', value: 4 }],
        });

        expect(multihog.hasPendingLevelUpWork()).toBe(false);
        const claimedImage = multihog.images.claim();
        expect(claimedImage?.id).toBe(queuedImage.jobId);
    });

    test('excludes multihogLevelUp messages from Narrator prompt snapshot messages', () => {
        const composed = composeNarratorMessages({
            narrator: { main: 'Main prompt' },
            chat: {
                messages: [
                    { id: 'm1', payload: { is_user: true, mes: 'Attack!' } },
                    { id: 'm2', payload: { is_user: false, mes: 'Hit!' } },
                    { id: 'm3', payload: { is_user: false, is_system: true, mes: '⬆ LEVEL UP — Now Level 3.', extra: { multihogLevelUp: true } } },
                ],
            },
            lore: { entries: [] },
        });
        const joined = composed.map(m => m.content).join('\n');
        expect(joined).toContain('Attack!');
        expect(joined).toContain('Hit!');
        expect(joined).not.toContain('⬆ LEVEL UP — Now Level 3.');
    });
});
