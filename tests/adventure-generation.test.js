import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { executeUtilityGeneration } from '../src/multihog/utility-generation-executor.js';
import { composeNarratorMessages } from '../public/scripts/multihog/prompt-snapshot.js';
import { DEFAULT_ADVENTURE_ENTITY_SYSTEM_PROMPT } from '../public/scripts/extensions/multihog/adventure-wizard-prompts.js';

function textProvider(responseText, onDispatch = () => {}) {
    return {
        async *dispatch(input) {
            onDispatch(input);
            yield { type: 'delta', text: typeof responseText === 'function' ? responseText(input) : responseText };
            yield { type: 'done', finishReason: 'stop' };
        },
    };
}

describe('Create Adventure server-side generation and atomic SQLite commits', () => {
    let directories, app, chats, lore, state, chat, profile;

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adventure-gen-'));
        directories = {
            root,
            chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'),
            worlds: path.join(root, 'worlds'),
        };
        for (const dir of Object.values(directories)) fs.mkdirSync(dir, { recursive: true });
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, directories.worlds);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        state = new MultihogRepository(directories.root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Wizard Campaign', mutationId: 'create-chat', messages: [] });
        profile = state.saveGenerationProfile({
            name: 'World Profile',
            provider: 'openai',
            config: { model: 'gpt-world-test' },
            secretRefs: { apiKey: 'api_key_openai' },
            mutationId: 'create-profile',
            expectedRevision: 0,
        });
    });

    afterEach(() => {
        state?.close();
        chats?.close();
        lore?.close();
        app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    function revisions() {
        return {
            expectedChatRevision: chats.getChat(chat.chatId).revision,
            expectedGlobalRevision: state.getComponent('global', 'current', 'global-config').revision,
            expectedCampaignRevision: state.getComponent('campaign', chat.chatId, 'campaign-config').revision,
            expectedTrackerRevision: state.getComponent('campaign', chat.chatId, 'tracker').revision,
        };
    }

    async function runUtility(callerId, purpose, intent, provider, includeTracker = false) {
        const rev = revisions();
        const queued = state.queueUtilityRun({
            callerId,
            purpose,
            scope: 'campaign',
            chatId: chat.chatId,
            expectedChatRevision: rev.expectedChatRevision,
            expectedGlobalRevision: rev.expectedGlobalRevision,
            expectedCampaignRevision: rev.expectedCampaignRevision,
            ...(includeTracker ? { expectedTrackerRevision: rev.expectedTrackerRevision } : {}),
            profileId: profile.id,
            expectedProfileRevision: profile.revision,
            intent,
            mutationId: crypto.randomUUID(),
        });
        const claimed = state.claimNextUtilityRun();
        expect(claimed.id).toBe(queued.runId);
        return executeUtilityGeneration({
            repository: state,
            run: claimed,
            provider,
            directories,
            readSecret: () => 'test-key',
            chats,
        });
    }

    test('generates LOC/FAC/NPC with hierarchy, validates counts/duplicates, and commits without pinning or skeletons', async () => {
        const seenPrompts = [];
        const locRun = await runUtility('adventure-wizard-entities', 'Adventure World Entities', {
            kind: 'adventure-entities',
            category: 'LOC',
            count: 2,
            genre: 'fantasy',
            premise: 'A frontier kingdom in a succession crisis.',
        }, textProvider(JSON.stringify({
            entities: [
                { category: 'LOC', label: 'Blackwater', keys: ['Blackwater', 'mining town'], fields: { Overview: 'A timber-and-slate mining town.' } },
                { category: 'LOC', label: 'Old Shaft', parentId: '$batch:0', keys: ['Old Shaft', 'Blackwater'], fields: { Overview: 'A flooded iron mine beneath Blackwater.' } },
            ],
        }), input => seenPrompts.push(input)), true);

        expect(locRun.status).toBe('succeeded');
        expect(locRun.output.batch.entities).toHaveLength(2);
        expect(locRun.output.batch.missingCount).toBe(0);
        expect(seenPrompts[0].messages[0].content).toContain(DEFAULT_ADVENTURE_ENTITY_SYSTEM_PROMPT.slice(0, 60));

        const scopeBefore = lore.getScopeState(chat.chatId);
        const commitId = crypto.randomUUID();
        const committed = state.commitAdventureEntities({
            chatId: chat.chatId,
            scopeId: chat.chatId,
            expectedScopeRevision: scopeBefore.revision,
            expectedBookRevisions: {},
            mutationId: commitId,
            entities: locRun.output.batch.entities,
        }, lore);

        expect(committed.ok).toBe(true);
        expect(committed.created).toHaveLength(2);
        expect(committed.created[1].path).toBe('Blackwater :: Old Shaft');

        // Exact retry with same mutationId is idempotent.
        const replay = state.commitAdventureEntities({
            chatId: chat.chatId,
            scopeId: chat.chatId,
            expectedScopeRevision: scopeBefore.revision,
            expectedBookRevisions: {},
            mutationId: commitId,
            entities: locRun.output.batch.entities,
        }, lore);
        expect(replay.created).toEqual(committed.created);

        // Revision conflict fails closed with 409.
        expect(() => state.commitAdventureEntities({
            chatId: chat.chatId,
            scopeId: chat.chatId,
            expectedScopeRevision: scopeBefore.revision,
            expectedBookRevisions: {},
            mutationId: crypto.randomUUID(),
            entities: [{ category: 'FAC', label: 'Late Faction', keys: ['Late Faction'], fields: { Overview: 'Stale.' } }],
        }, lore)).toThrow(/scope changed/i);

        // Generated entries are ordinary campaign lore (no skeleton, not pinned, not auto-activated).
        const catalog = lore.catalog({ scopeId: chat.chatId });
        expect(catalog).toHaveLength(2);
        expect(catalog.every(e => !e.isSkeleton)).toBe(true);
        const scopeAfter = lore.getScopeState(chat.chatId);
        expect(scopeAfter.value.activeRouterKeys || []).toEqual([]);
        expect(scopeAfter.value.pinnedRouterKeys || []).toEqual([]);

        // Duplicate name in a subsequent batch is rejected and reported as missingCount.
        const dupRun = await runUtility('adventure-wizard-entities', 'Adventure World Entities', {
            kind: 'adventure-entities',
            category: 'LOC',
            count: 2,
            genre: 'fantasy',
        }, textProvider(JSON.stringify({
            entities: [
                { category: 'LOC', label: 'Blackwater', keys: ['Blackwater'], fields: { Overview: 'Duplicate!' } },
                { category: 'LOC', label: 'Old Kingsroad', keys: ['Kingsroad'], fields: { Overview: 'Rutted frontier trade road.' } },
            ],
        })), true);
        expect(dupRun.status).toBe('succeeded');
        expect(dupRun.output.batch.entities).toHaveLength(1);
        expect(dupRun.output.batch.entities[0].label).toBe('Old Kingsroad');
        expect(dupRun.output.batch.missingCount).toBe(1);
    });

    test('world integration updates generated entries while strictly protecting imported entries', async () => {
        // Seed an imported entry first
        lore.replaceBook('Imported Lore', {
            entries: {
                0: {
                    uid: 0,
                    comment: 'Crown Charter',
                    key: ['Crown Charter'],
                    content: 'Imported royal decree — sacred canon.',
                    extensions: { rpgCategory: 'WI' },
                },
            },
        }, { scopeId: chat.chatId });
        const importedEntry = lore.catalog({ scopeId: chat.chatId })[0];

        // Commit two generated entries
        const scope0 = lore.getScopeState(chat.chatId);
        const bookRevs0 = Object.fromEntries(lore.listScopeBooks(chat.chatId).map(b => [b, lore.getBookRevision(b)]));
        const committed = state.commitAdventureEntities({
            chatId: chat.chatId,
            scopeId: chat.chatId,
            expectedScopeRevision: scope0.revision,
            expectedBookRevisions: bookRevs0,
            mutationId: crypto.randomUUID(),
            entities: [
                { category: 'FAC', label: 'Iron Brotherhood', keys: ['Iron Brotherhood'], fields: { Overview: 'Frontier mercenary company.' } },
                { category: 'NPC', label: 'Captain Voss', keys: ['Voss', 'Captain Voss'], fields: { Personality: 'Calculating.', Background: 'Veteran officer.' } },
            ],
        }, lore);
        const generatedIds = committed.created.map(c => c.id);

        // Attempt by model to modify imported entry fails with ADVENTURE_PROTECTED_IMPORT_VIOLATION.
        const badIntegration = await runUtility('adventure-wizard-integration', 'Adventure World Integration', {
            kind: 'adventure-integration',
            genre: 'fantasy',
            generatedEntryIds: generatedIds,
        }, textProvider(JSON.stringify({
            updates: [
                { id: importedEntry.id, content: 'Rewritten imported text!' },
            ],
        })));
        expect(badIntegration.status).toBe('failed');
        expect(badIntegration.error.code).toBe('ADVENTURE_PROTECTED_IMPORT_VIOLATION');

        // Direct commit attempt targeting imported entry also fails closed.
        const scope1 = lore.getScopeState(chat.chatId);
        expect(() => state.commitAdventureIntegration({
            chatId: chat.chatId,
            scopeId: chat.chatId,
            expectedScopeRevision: scope1.revision,
            expectedBookRevisions: {},
            allowedEntryIds: generatedIds,
            updates: [{ id: importedEntry.id, content: 'Tampered' }],
            mutationId: crypto.randomUUID(),
        }, lore)).toThrow(/protected or disallowed/i);

        // Valid integration updates generated entries referencing imported canon without altering import.
        const goodIntegration = await runUtility('adventure-wizard-integration', 'Adventure World Integration', {
            kind: 'adventure-integration',
            genre: 'fantasy',
            generatedEntryIds: generatedIds,
        }, textProvider(JSON.stringify({
            updates: [
                {
                    id: generatedIds[1],
                    fields: { Personality: 'Calculating and secretive.', Background: 'Officer in the Iron Brotherhood hired under the Crown Charter.' },
                    content: 'Secretly diverting ore shipments along the frontier.',
                },
            ],
        })));
        expect(goodIntegration.status).toBe('succeeded');

        const bookRevs1 = Object.fromEntries(lore.listScopeBooks(chat.chatId).map(b => [b, lore.getBookRevision(b)]));
        const applied = state.commitAdventureIntegration({
            chatId: chat.chatId,
            scopeId: chat.chatId,
            expectedScopeRevision: scope1.revision,
            expectedBookRevisions: bookRevs1,
            allowedEntryIds: generatedIds,
            updates: goodIntegration.output.integration.updates,
            mutationId: crypto.randomUUID(),
        }, lore);
        expect(applied.ok).toBe(true);
        expect(applied.updatedIds).toEqual([generatedIds[1]]);

        // Imported entry remains untouched.
        const importedAfter = lore.readEntries([importedEntry.id])[0];
        expect(importedAfter.entry.content).toBe('Imported royal decree — sacred canon.');
        expect(importedAfter.revision).toBe(1);

        // Generated entry now has the connected prose.
        const vossAfter = lore.readEntries([generatedIds[1]])[0];
        expect(vossAfter.entry.content).toContain('Secretly diverting ore shipments');
        expect(vossAfter.fields.find(f => f.key === 'Background')?.value).toContain('Iron Brotherhood');
    });

    test('scenario generation validates catalog references and returns empty references when catalog is empty', async () => {
        // Empty catalog: hallucinated references are stripped to []
        const emptyRun = await runUtility('adventure-wizard-scenario', 'Adventure Initial Scenario', {
            kind: 'adventure-scenario',
            genre: 'scifi',
            premise: 'A derelict orbital ring at the edge of charted space.',
        }, textProvider(JSON.stringify({
            title: 'Cold Orbit',
            scenario: 'Docking bay four hums on reserve power as salvage beacons blink outside.',
            startingLocationId: 'LOC:999',
            referenceIds: ['LOC:999', 'NPC:42'],
        })));
        expect(emptyRun.status).toBe('succeeded');
        expect(emptyRun.output.scenario.referenceIds).toEqual([]);
        expect(emptyRun.output.scenario.startingLocationId).toBeNull();
        expect(chats.getChat(chat.chatId).metadata?.multihogScenario).toBeUndefined();

        // Populate catalog and verify only real IDs survive validation
        const scope = lore.getScopeState(chat.chatId);
        const committed = state.commitAdventureEntities({
            chatId: chat.chatId,
            scopeId: chat.chatId,
            expectedScopeRevision: scope.revision,
            expectedBookRevisions: {},
            mutationId: crypto.randomUUID(),
            entities: [
                { category: 'LOC', label: 'Relay Four', keys: ['Relay Four'], fields: { Overview: 'Ring docking hub.' } },
                { category: 'NPC', label: 'Juno Kestrel', keys: ['Juno'], fields: { Personality: 'Wary.' } },
            ],
        }, lore);
        const [loc, npc] = committed.created;

        const populatedRun = await runUtility('adventure-wizard-scenario', 'Adventure Initial Scenario', {
            kind: 'adventure-scenario',
            genre: 'scifi',
            startingCircumstances: 'A quarantine klaxon just shut off.',
        }, textProvider(JSON.stringify({
            title: 'Quarantine Lifted',
            scenario: 'At Relay Four, Juno Kestrel watches the airlock seals disengage.',
            startingLocationId: loc.id,
            referenceIds: [loc.id, npc.id, 'FAC:999'],
        })));
        expect(populatedRun.status).toBe('succeeded');
        expect(populatedRun.output.scenario.startingLocationId).toBe(loc.id);
        expect(populatedRun.output.scenario.referenceIds).toEqual([loc.id, npc.id]);
        expect(populatedRun.output.scenario.references.map(r => r.label)).toEqual(['Relay Four', 'Juno Kestrel']);
    });

    test('persona-biography accepts separate bounded worldContext and uses custom editable prompts', async () => {
        // Customize entity prompt in global-config and verify it is used
        const globalRev = state.getComponent('global', 'current', 'global-config').revision;
        state.commitComponent({
            scope: 'global',
            scopeId: 'current',
            component: 'global-config',
            expectedRevision: globalRev,
            mutationId: crypto.randomUUID(),
            operations: [{ type: 'set', path: 'adventureWizardEntitySystemPrompt', value: 'CUSTOM ENTITY PROMPT SENTINEL' }],
        });

        let capturedEntitySystem = '';
        await runUtility('adventure-wizard-entities', 'Adventure World Entities', {
            kind: 'adventure-entities',
            category: 'FAC',
            count: 1,
            genre: 'horror',
        }, textProvider(JSON.stringify({
            entities: [{ category: 'FAC', label: 'Lantern Wardens', keys: ['Lantern Wardens'], fields: { Overview: 'Night watch.' } }],
        }), input => { capturedEntitySystem = input.messages[0].content; }), true);
        expect(capturedEntitySystem).toContain('CUSTOM ENTITY PROMPT SENTINEL');

        // Persona biography accepts separate worldContext
        let capturedBioUser = '';
        const bioRun = await runUtility('character-creator-persona-bio', 'Character Biography', {
            kind: 'persona-biography',
            name: 'Mira',
            wordCount: 150,
            hints: 'Player preference: cautious tracker.',
            worldContext: 'Starting in Blackwater where ore shipments have vanished.',
        }, textProvider(
            'Species:\nHuman\n\nBody:\nLean and weathered.\n\nWorn Equipment:\nWool cloak and lantern.\n\nPersonality:\nQuietly observant.\n\nBackground:\nGrew up near Blackwater watching ore convoys.\n\nHabits & Behaviors:\nChecks locks twice.\n\nStrengths:\nSharp eyes.\n\nFlaws:\nSlow to trust.',
            input => { capturedBioUser = input.messages[1].content; },
        ), true);
        expect(bioRun.status).toBe('succeeded');
        expect(capturedBioUser).toContain('WORLD & SCENARIO CONTEXT');
        expect(capturedBioUser).toContain('Blackwater');
    });

    test('opening narrator instruction applies once on reply turn and does not leak to subsequent turns', () => {
        const openingMessages = composeNarratorMessages({
            mode: 'reply',
            targetMessageId: null,
            instruction: 'ONE-TIME WIZARD OPENING SCENARIO: Dusk over Blackwater.',
            chat: { messages: [] },
            components: {},
        });
        expect(openingMessages.some(m => m.content.includes('ONE-TIME WIZARD OPENING SCENARIO'))).toBe(true);

        const nextTurnMessages = composeNarratorMessages({
            mode: 'append',
            chat: {
                messages: [
                    { payload: { is_user: false, mes: 'Dusk settles over Blackwater.' } },
                    { payload: { is_user: true, mes: 'I walk to the tavern.' } },
                ],
            },
            components: {},
        });
        expect(nextTurnMessages.some(m => m.content.includes('ONE-TIME WIZARD OPENING SCENARIO'))).toBe(false);
    });
});
