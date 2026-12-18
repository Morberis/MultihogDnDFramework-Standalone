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

    async function finalizeTrackerTurn(memoBefore, trackerOutput, narration = 'Battle ends.', targetMessageId) {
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
            ...(targetMessageId ? { mode: 'swipe', targetMessageId } : { userMessage: { name: 'Player', is_user: true, mes: 'Finish the fight.' } }),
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
            payload: { name: 'Narrator', is_user: false, mes: narration },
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

    test('preserves hand-edited opening XP for the player and party', () => {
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
        expect(saved.value.currentMemo).toContain('[XP]Level: 4 | XP: 0/300[/XP]');
        expect(saved.value.currentMemo).toContain('Lyra: 21/21 HP\nLevel: 4 | XP: 500/300');
    });

    test('only final Narrator awards queue levels and the tracker cannot duplicate them', async () => {
        const result = await finalizeTrackerTurn(
            '[XP]Level: 1 | XP: 0/300[/XP]\n[CHARACTER]Alden: 20/20 HP[/CHARACTER]\n[PARTY]Lyra: 10/10 HP\nLevel: 1 | XP: 0/300[/PARTY]',
            '[XP]Level: 9 | XP: 48000/64000[/XP]',
            'First [XP:PARTY:300|Door] then [XP:PARTY:600|Vault]',
        );
        expect(result.jobs.find(j => j.kind === 'state-tracker').output.levelUp).toBe(false);
        const { value } = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        expect(value.currentMemo.match(/XP: 900/g)).toHaveLength(2);
        expect(value.progressionQueue.map(item => item.newLevel)).toEqual([2, 3, 2, 3]);
        expect(new Set(value.progressionQueue.map(item => item.actorId)).size).toBe(2);
    });

    test.each([
        ['a persona macro in the sheet', '{{user}}'],
        ['a literal name with a class in the sheet', 'Kieran Coppervein'],
    ])('credits an individual player award with %s', async (_case, heading) => {
        const current = chats.getChat(chat.chatId);
        chats.commitChat({
            chatId: chat.chatId, expectedRevision: current.revision, loadToken: current.loadToken, mutationId: 'set-persona',
            operations: [{ type: 'metadata.patch', patch: { persona_name: 'Kieran Coppervein' } }],
        });
        const narration = '[XP:Kieran Coppervein:50|Examined the ford-soldier\'s corpse]';
        await finalizeTrackerTurn(
            `[CHARACTER]${heading} (Necromancer): 32/32 HP[/CHARACTER]\n[XP]Total: 6,500 / 14,000 XP (Level 5)[/XP]`,
            'NO_CHANGES_DETECTED',
            narration,
        );
        const tracker = multihog.getComponent('campaign', chat.chatId, 'tracker').value;
        expect(tracker.currentMemo).toContain('[XP]Total: 6550 / 14,000 XP (Level 5)[/XP]');
        expect(tracker.currentMemo).toContain(`[CHARACTER]${heading} (Necromancer): 32/32 HP[/CHARACTER]`);
        expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe(narration);
    });

    test('credits a named companion by bare name and queues only that companion', async () => {
        await finalizeTrackerTurn(
            '[CHARACTER]Alden: 20/20 HP[/CHARACTER]\n[XP]Level: 3 | XP: 900/2700[/XP]\n'
                + '[PARTY]Elara (Ranger): 26/45 HP\nLevel: 3 | XP: 2650/2700\nKael (Fighter): 40/40 HP\nLevel: 3 | XP: 900/2700[/PARTY]',
            '[PARTY]Elara (Ranger): 25/45 HP\nLevel: 3 | XP: 2800/2700\nKael (Fighter): 40/40 HP\nLevel: 3 | XP: 900/2700[/PARTY]',
            '[XP:Elara:50|Found the vault]',
        );
        const { value } = multihog.getComponent('campaign', chat.chatId, 'tracker');
        expect(value.currentMemo).toContain('Elara (Ranger): 25/45 HP\nLevel: 3 | XP: 2700/2700');
        expect(value.currentMemo).toContain('Kael (Fighter): 40/40 HP\nLevel: 3 | XP: 900/2700');
        expect(value.progressionQueue).toMatchObject([{ label: 'Elara (Ranger)', newLevel: 4, currentXp: 2700 }]);
    });

    test('swiping away and returning restores XP and original dice after reopening', async () => {
        const chatId = chat.chatId;
        multihog.commitComponent({ scope: 'campaign', scopeId: chatId, component: 'campaign-config',
            expectedRevision: 0, mutationId: 'roll-hp', operations: [{ type: 'set', path: 'progressionSettings', value: { hpMode: 'higher' } }] });
        await finalizeTrackerTurn('[XP]Level: 1 | XP: 0/300[/XP]\n[CHARACTER]Iris: 8/8 HP\nArchetype: Martial[/CHARACTER]',
            'NO_CHANGES_DETECTED', '[XP:PARTY:300|Door]');
        const read = () => multihog.getComponent('campaign', chatId, 'tracker').value;
        const earned = read().progressionQueue[0];
        expect(earned.advice.rolls).toHaveLength(2);
        await finalizeTrackerTurn(undefined, 'NO_CHANGES_DETECTED', 'The door remains locked.', earned.messageId);
        expect(read().currentMemo).toContain('XP: 0/300');
        expect(read().progressionQueue?.length || 0).toBe(0);
        multihog.close();
        multihog = new MultihogRepository(directories.root);
        const current = chats.getChat(chatId);
        chats.selectMessageVariant({ chatId, messageId: earned.messageId, variantId: earned.variantId,
            loadToken: current.loadToken, expectedRevision: current.revision, mutationId: 'restore-award' });
        expect(read().progressionQueue).toEqual([earned]);
        expect(read().currentMemo).toContain('XP: 300/300');
    });

    test('edits retain rolls, reverse only lost awards and reject stale advancement', async () => {
        await finalizeTrackerTurn('[XP]Level: 1 | XP: 0/300[/XP]\n[CHARACTER]Iris: 8/8 HP\nArchetype: Martial\nSongcraft **night**[/CHARACTER]',
            'NO_CHANGES_DETECTED', '[XP:PARTY:900|Discovery]');
        const chatId = chat.chatId;
        const tracker = () => multihog.getComponent('campaign', chatId, 'tracker');
        const edit = (mes, mutationId) => {
            const current = chats.getChat(chatId);
            const message = current.messages.at(-1);
            const request = { chatId, expectedRevision: current.revision, loadToken: current.loadToken, mutationId,
                operations: [{ type: 'message.replace', messageId: message.message_id, payload: { ...message, mes } }] };
            chats.commitChat(request);
            chats.commitChat(request);
        };
        const before = tracker();
        edit('Reworded. [XP:PARTY:900|Discovery]', 'edit-wording');
        const after = tracker();
        expect(after.value.progressionQueue[0].advice).toEqual(before.value.progressionQueue[0].advice);
        expect(after.value.currentMemo).toContain('XP: 900');
        const resolve = row => multihog.commitComponent({ scope: 'campaign', scopeId: chatId, component: 'tracker',
            expectedRevision: row.revision, mutationId: 'accept-' + row.revision, operations: [
                { type: 'set', path: 'currentMemo', value: row.value.currentMemo.replace('Level: 1', 'Level: 2') },
                { type: 'set', path: 'progressionQueue', value: row.value.progressionQueue.slice(1) },
            ] });
        expect(() => resolve(before)).toThrow();
        resolve(after);
        edit('A smaller discovery [XP:PARTY:300|Discovery]', 'edit-less');
        expect(tracker().value.progressionQueue).toHaveLength(0);
        edit('No discovery.', 'edit-none');
        expect(tracker().value.currentMemo).toContain('Songcraft **night**');
        expect(tracker().value.progressionQueue).toMatchObject([{ newLevel: 2, reverse: true }]);
    });

    test('unsupported chats cannot enable progression with metadata patches or memo writes', async () => {
        multihog.database.prepare('UPDATE chats SET metadata_json = ? WHERE id = ?').run('{}', chat.chatId);
        const current = chats.getChat(chat.chatId);
        chats.commitChat({ chatId: chat.chatId, expectedRevision: current.revision, mutationId: 'old-patch',
            loadToken: current.loadToken, operations: [{ type: 'metadata.patch', patch: { multihogProgression: { version: 1 } } }] });
        expect(() => multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'campaign-config',
            expectedRevision: 0, mutationId: 'old-config', operations: [{ type: 'set', path: 'progressionSettings', value: {} }] }))
            .toThrow('Start a new campaign');
        await finalizeTrackerTurn('[CHARACTER]Iris: 8/8 HP[/CHARACTER]\n[XP]Level: 1 | XP: 0/300[/XP]',
            'NO_CHANGES_DETECTED', '[XP:PARTY:300|Door]');
        const { value } = multihog.getComponent('campaign', chat.chatId, 'tracker');
        expect(value.currentMemo).toContain('XP: 0/300');
        expect(value.progressionQueue).toBeUndefined();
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
                path: 'progressionLibrary',
                value: [{ id: 'g1', title: 'Global Feat Rules', content: 'GLOBAL_LEVEL_UP_RULE_TEXT' },
                    { id: 'c1', title: 'Fighter Trajectory', content: 'CAMPAIGN_LEVEL_UP_RULE_TEXT' }],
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
                path: 'progressionSettings',
                value: { shared: ['g1', 'c1'] },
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

        expect(multihog.hasPendingLevelUpWork()).toBe(false);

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

        coordinator.runOnce();
        expect(coordinator.imageInFlight.size).toBe(0);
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
