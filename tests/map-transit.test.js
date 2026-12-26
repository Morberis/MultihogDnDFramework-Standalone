import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { applyGeography, projectWorld } from '../src/lorebooks/spatial-world.js';
import { formatCampaignTime } from '../src/multihog/campaign-time.js';

function makeMap(site, kind, areas, assets) {
    return JSON.stringify({ version: 3, site, kind, areas, assets });
}

describe('Slice 1 cross-map transit (Stronghold <-> Village)', () => {
    let root, directories, app, chats, lore, state, chat, profile;
    let regionId, strongholdId, villageId, routeId;

    function open() {
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        state = new MultihogRepository(root);
    }
    function close() {
        state?.close(); state = null;
        chats?.close(); chats = null;
        lore?.close(); lore = null;
        app?.close(); app = null;
    }
    function setField(component, key, value, mutationId = crypto.randomUUID()) {
        const scope = component === 'global-config' ? 'global' : 'campaign';
        const scopeId = scope === 'global' ? 'current' : chat.chatId;
        return state.commitComponent({
            scope, scopeId, component, mutationId,
            expectedRevision: state.getComponent(scope, scopeId, component).revision,
            operations: [{ type: 'set', path: key, value }],
        });
    }
    function setTime(minutes, mutationId = crypto.randomUUID()) {
        const label = formatCampaignTime(state.database, chat.chatId, minutes);
        setField('tracker', 'currentMemo', `[TIME]\nCurrent Time: ${label}\n[/TIME]`, mutationId);
        return label;
    }
    function runCoordinator(dispatchFn) {
        return new GenerationCoordinator(state, {
            chats, lore, directories,
            readSecret: () => 'fixture-secret',
            provider: { async *dispatch(req) { yield* dispatchFn(req); } },
        });
    }
    function queueSites(siteIds, mutationId = crypto.randomUUID()) {
        return chats.queueEvolutionTask({
            chatId: chat.chatId,
            expectedRevision: chat.revision,
            loadToken: chat.loadToken,
            profileId: profile.id,
            expectedProfileRevision: profile.revision,
            mutationId,
            options: { siteIds },
        });
    }

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'map-transit-'));
        directories = {
            root,
            chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'),
            worlds: path.join(root, 'worlds'),
        };
        for (const dir of Object.values(directories)) fs.mkdirSync(dir, { recursive: true });
        open();
        chat = chats.createChat({
            kind: 'character', ownerKey: 'fixture', name: 'Transit Test', mutationId: 'create-chat',
            messages: [{ is_user: false, mes: 'The road is quiet. (Location: Cindermouth March)' }],
        });
        profile = state.saveGenerationProfile({
            name: 'Evolution', provider: 'openai', config: { model: 'scripted-model' },
            secretRefs: { apiKey: 'api_key_openai' }, mutationId: 'profile', expectedRevision: 0,
        });
        setField('global-config', 'mapEvolutionEnabled', false);
        setField('scheduler', 'use24hTime', true);
        setTime(8 * 60, 'init-time');

        const strongholdMap = makeMap('Goblin Stronghold', 'DUNGEON', [
            { id: 'stronghold-gate', name: 'Stronghold Gate', knowledge: 'UNREVEALED', geometry: ['A timber palisade gate.'], connections: [{ to: 'caves', state: 'OPEN', detail: '' }] },
            { id: 'caves', name: 'Living Caves', knowledge: 'UNREVEALED', geometry: ['Smoky tunnels.'], connections: [{ to: 'stronghold-gate', state: 'OPEN', detail: '' }] },
        ], [
            { id: 'residents', kind: 'GROUP', name: 'Stronghold goblins', location: 'caves', state: 'IDLE', knowledge: 'UNREVEALED', count: 16, detail: 'Families staying home.' },
            { id: 'goblin-raiders', kind: 'GROUP', name: 'Goblin raiders', location: 'stronghold-gate', state: 'ACTIVE', knowledge: 'UNREVEALED', count: 8, detail: 'Low on provisions; know of the village granary.' },
            { id: 'marked-satchel', kind: 'OBJECT', name: 'Marked satchel', location: 'goblin-raiders', state: 'INTACT', knowledge: 'UNREVEALED', detail: 'Branded leather satchel.' },
        ]);
        const villageMap = makeMap('Millbrook Village', 'SETTLEMENT', [
            { id: 'north-gate-approach', name: 'North Gate Approach', knowledge: 'KNOWN', geometry: ['Open road outside the north gate.'], connections: [{ to: 'north-gate', state: 'OPEN', detail: '' }] },
            { id: 'north-gate', name: 'North Gate', knowledge: 'KNOWN', geometry: ['Timber gatehouse.'], connections: [{ to: 'north-gate-approach', state: 'OPEN', detail: '' }, { to: 'granary', state: 'OPEN', detail: '' }] },
            { id: 'granary', name: 'Granary', knowledge: 'KNOWN', geometry: ['Raised stone granary.'], connections: [{ to: 'north-gate', state: 'OPEN', detail: '' }] },
        ], [
            { id: 'village-militia', kind: 'GROUP', name: 'Village militia', location: 'north-gate', state: 'ALERT', knowledge: 'KNOWN', count: 6, detail: 'Watching the road.' },
            { id: 'grain-sack', kind: 'LOOT', name: 'Sack of winter grain', location: 'granary', state: 'AVAILABLE', knowledge: 'KNOWN', detail: 'Marked Millbrook seal.' },
        ]);

        const created = lore.commitEntries({
            scopeId: chat.chatId,
            mutationId: 'seed-world',
            expectedScopeRevision: lore.getScopeState(chat.chatId).revision,
            operations: [
                { op: 'create', book: 'Transit Atlas', category: 'LOC', label: 'Cindermouth March', keys: ['Cindermouth March'],
                    fields: { Overview: 'A bleak border march.' }, extensions: { locationTier: 'T1' } },
                { op: 'create', book: 'Transit Atlas', category: 'LOC', label: 'Goblin Stronghold', keys: ['Goblin Stronghold'],
                    parentId: '$created:0', fields: { Overview: 'A rough goblin burrow-fortress. [PRIVATE: secret escape shaft]' },
                    extensions: { locationTier: 'T2' } },
                { op: 'create', book: 'Transit Atlas', category: 'LOC', label: 'Millbrook Village', keys: ['Millbrook Village'],
                    parentId: '$created:0', fields: { Overview: 'A small farming village with a granary. [PRIVATE: hidden vault]' },
                    extensions: { locationTier: 'T2' } },
            ],
            geography: {
                territories: [{ id: '$created:0', radius: 30, unit: 'km', state: 'visited' }],
                sites: [
                    { id: '$created:1', placement: { relativeTo: '$created:0' }, state: 'hidden' },
                    { id: '$created:2', placement: { relativeTo: '$created:1', bearing: 'S', distance: 18, unit: 'km' }, state: 'visited' },
                ],
                routes: [{
                    from: '$created:1', to: '$created:2', name: 'The North Road',
                    distance: 18, unit: 'km', known: false, learned: 'Player rumor only.',
                    fromAreaId: 'stronghold-gate', toAreaId: 'north-gate-approach',
                }],
            },
            activateWorld: true,
            manualWorld: true,
        });
        regionId = created.created[0].id;
        strongholdId = created.created[1].id;
        villageId = created.created[2].id;
        lore.commitEntries({
            scopeId: chat.chatId,
            mutationId: 'seed-maps',
            operations: [
                { op: 'setMap', id: strongholdId, document: JSON.parse(strongholdMap), operationIds: [] },
                { op: 'setMap', id: villageId, document: JSON.parse(villageMap), operationIds: [] },
            ],
        });
        routeId = lore.getScopeState(chat.chatId).value.spatial.routes[0].id;
    });

    afterEach(() => {
        close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('projectWorld hides route entrance area IDs from player view while preserving them for GM', () => {
        const scope = lore.getScopeState(chat.chatId).value.spatial;
        const rows = [
            { id: regionId, label: 'Cindermouth March', parentId: null, tier: 'T1', hasMap: false },
            { id: strongholdId, label: 'Goblin Stronghold', parentId: regionId, tier: 'T2', hasMap: true },
            { id: villageId, label: 'Millbrook Village', parentId: regionId, tier: 'T2', hasMap: true },
        ];
        const gmView = projectWorld(scope, rows, true);
        expect(gmView.routes[0]).toMatchObject({ fromAreaId: 'stronghold-gate', toAreaId: 'north-gate-approach' });
        const knownScope = applyGeography(scope, {
            sites: [{ id: strongholdId, state: 'located' }],
            routes: [{ id: routeId, known: true }],
        }, rows, rows, true);
        const playerView = projectWorld(knownScope, rows, false);
        expect(playerView.routes).toHaveLength(1);
        expect(playerView.routes[0].fromAreaId).toBeUndefined();
        expect(playerView.routes[0].toAreaId).toBeUndefined();
    });

    test('full round-trip in short steps preserves single-owner custody, cargo, entity_id, and split knowledge', async () => {
        const departPrompts = [];
        queueSites([strongholdId], 'q-depart');
        await runCoordinator(async function* (req) {
            departPrompts.push(req);
            yield { type: 'delta', text: JSON.stringify({
                operation_id: 'evo-depart-raiders',
                operations: [{
                    op: 'DEPART_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders',
                    route_id: routeId, to_site: villageId, travel_minutes: 360,
                    cause: 'Provisions ran low.', purpose: 'Raid the village granary for grain.',
                    thread_status: 'transformed',
                }],
            }) };
        }).waitForIdle();

        // Check objective outgoing route prompt: no player-only rumor, no [PRIVATE], no live barricade leak.
        const userText = departPrompts[0].messages[1].content;
        expect(userText).toContain('## OUTGOING ROUTES');
        expect(userText).toContain(`route_id: ${routeId}`);
        expect(userText).toContain('A small farming village with a granary.');
        expect(userText).not.toContain('hidden vault');
        expect(userText).not.toContain('Player rumor only.');
        expect(userText).not.toContain('Village militia');

        // At 11:00 after reload: sole owner is mapEvolutionJourneys; 16 residents remain home.
        close(); open();
        setTime(11 * 60, 't-1100');
        let journeys = state.getComponent('campaign', chat.chatId, 'map').value.mapEvolutionJourneys;
        expect(journeys).toHaveLength(1);
        expect(journeys[0]).toMatchObject({ status: 'in_transit', fromSiteId: strongholdId, toSiteId: villageId, travelMinutes: 360 });
        expect(lore.getMap(strongholdId).document.assets.map(a => a.id)).toEqual(['residents']);
        expect(lore.getMap(villageId).document.assets.map(a => a.id)).toEqual(['village-militia', 'grain-sack']);
        const originalEntityId = journeys[0].entityId;

        // Detach guard refuses while in_transit.
        expect(() => state.commitEvolutionSandbox({
            chatId: chat.chatId, siteId: strongholdId,
            expectedBookRevision: lore.getBookRevision('Transit Atlas'),
            expectedRevisions: Object.fromEntries(['tracker', 'map', 'scheduler', 'campaign-config']
                .map(c => [c, state.getComponent('campaign', chat.chatId, c).revision])),
            command: { type: 'detach-map' }, mutationId: 'detach-blocked',
        }, lore)).toThrow(expect.objectContaining({ code: 'ACTIVE_TRANSIT_JOURNEY' }));

        // At 14:00 (exact arrival): lands deterministically with ZERO LLM calls.
        setTime(14 * 60, 't-1400');
        let llmCallsAt1400 = 0;
        queueSites([villageId], 'q-arrive-1400');
        await runCoordinator(async function* () {
            llmCallsAt1400++;
            yield { type: 'delta', text: '{"noop":true}' };
        }).waitForIdle();
        expect(llmCallsAt1400).toBe(0);
        const villageAt1400 = lore.getMap(villageId).document;
        const landedRaiders = villageAt1400.assets.find(a => a.entity_id === originalEntityId);
        expect(landedRaiders).toMatchObject({ id: 'goblin-raiders', location: 'north-gate-approach', count: 8, knowledge: 'UNREVEALED' });
        const landedSatchel = villageAt1400.assets.find(a => a.location === 'goblin-raiders');
        expect(landedSatchel.name).toBe('Marked satchel');
        journeys = state.getComponent('campaign', chat.chatId, 'map').value.mapEvolutionJourneys;
        expect(journeys[0].status).toBe('arrived');
        expect(journeys[0].payload).toBeNull();

        // Advance to 16:00: Village gets exactly 2 hours [14:00, 16:00], takes 2 losses, grabs grain-sack, returns.
        setTime(16 * 60, 't-1600');
        const villagePrompts = [];
        queueSites([villageId], 'q-village-1600');
        await runCoordinator(async function* (req) {
            villagePrompts.push(req);
            yield { type: 'delta', text: JSON.stringify({
                operation_id: 'evo-village-retreat',
                operations: [
                    { op: 'MOVE_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', to: 'north-gate',
                        cause: 'Rushed the open north gate.' },
                    { op: 'MOVE_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', to: 'granary',
                        cause: 'Pushed through to the granary.' },
                    { op: 'SET_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', count: 6,
                        detail: 'Two raiders fell at the north gate; withdrawing with stolen grain.', cause: 'Militia volley drove them back.' },
                    { op: 'MOVE_ASSET', evidence: 'EVOLVED', asset_id: 'grain-sack', to: 'goblin-raiders',
                        cause: 'Raiders seized the winter grain sack during the skirmish.' },
                    { op: 'MOVE_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', to: 'north-gate',
                        cause: 'Withdrawing toward the gate.' },
                    { op: 'MOVE_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', to: 'north-gate-approach',
                        cause: 'Retreating onto the road.' },
                    { op: 'DEPART_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders',
                        route_id: routeId, to_site: strongholdId, travel_minutes: 360,
                        cause: 'Withdrawing north after taking two losses.', purpose: 'Bring stolen grain home to the stronghold.',
                        thread_status: 'transformed' },
                ],
            }) };
        }).waitForIdle();
        expect(villagePrompts).toHaveLength(1);
        expect(villagePrompts[0].messages[1].content).toContain('2 hours');
        expect(villagePrompts[0].messages[1].content).toContain('[PRIVATE INTENT:');
        expect(lore.getMap(villageId).document.assets.map(a => a.id)).toEqual(['village-militia']);

        // Return journey arrives at Stronghold at 22:00 with 6 survivors + satchel + grain sack, same entity_id.
        close(); open();
        setTime(22 * 60, 't-2200');
        queueSites([strongholdId], 'q-return-2200');
        await runCoordinator(async function* () {
            yield { type: 'delta', text: '{"noop":true}' };
        }).waitForIdle();
        const strongholdEnd = lore.getMap(strongholdId).document;
        const returned = strongholdEnd.assets.filter(a => a.entity_id === originalEntityId);
        expect(returned).toHaveLength(1);
        expect(returned[0]).toMatchObject({ count: 6, location: 'stronghold-gate' });
        const carriedNames = strongholdEnd.assets.filter(a => a.location === returned[0].id).map(a => a.name).sort();
        expect(carriedNames).toEqual(['Marked satchel', 'Sack of winter grain']);
    });

    test('long advance 08:00 -> 16:00 lands at 14:00 and simulates only 2 hours', async () => {
        queueSites([strongholdId], 'q-dep');
        await runCoordinator(async function* () {
            yield { type: 'delta', text: JSON.stringify({
                operation_id: 'evo-dep-long',
                operations: [{
                    op: 'DEPART_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders',
                    route_id: routeId, to_site: villageId, travel_minutes: 360,
                    cause: 'Low food.', purpose: 'Raid granary.',
                }],
            }) };
        }).waitForIdle();

        setTime(16 * 60, 'jump-1600');
        const captures = [];
        queueSites([villageId], 'q-jump-village');
        await runCoordinator(async function* (req) {
            captures.push(req);
            yield { type: 'delta', text: '{"noop":true}' };
        }).waitForIdle();

        expect(captures).toHaveLength(1);
        expect(captures[0].messages[1].content).toContain('Last Evolved for this site: Day 1, 14:00');
        expect(captures[0].messages[1].content).toContain('Current in-world time: Day 1, 16:00');
        expect(captures[0].messages[1].content).toContain('Elapsed since Last Evolved: 2 hours');
        expect(lore.getMap(villageId).document.assets.some(a => a.name === 'Goblin raiders')).toBe(true);
    });

    test('player standing in arrival area still receives physical arrival while Phase 2 freezes it', async () => {
        queueSites([strongholdId], 'q-dep-bubble');
        await runCoordinator(async function* () {
            yield { type: 'delta', text: JSON.stringify({
                operation_id: 'evo-dep-bubble',
                operations: [{
                    op: 'DEPART_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders',
                    route_id: routeId, to_site: villageId, travel_minutes: 360,
                    cause: 'Low food.', purpose: 'Raid granary.',
                }],
            }) };
        }).waitForIdle();

        // Put the party at the North Gate Approach.
        chats.commitChat({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, mutationId: 'move-party',
            operations: [{
                type: 'message.append',
                payload: { is_user: false, mes: 'Watching the road. (Location: Cindermouth March, Millbrook Village, North Gate Approach)' },
            }],
        });
        chat = chats.getChat(chat.chatId);
        setTime(16 * 60, 't-1600-bubble');

        const captures = [];
        queueSites([villageId], 'q-village-bubble');
        await runCoordinator(async function* (req) {
            captures.push(req);
            yield { type: 'delta', text: JSON.stringify(captures.length === 1
                ? {
                    operation_id: 'evo-touch-frozen',
                    operations: [{
                        op: 'SET_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', state: 'DEAD', actor: 'village-militia',
                        cause: 'Should be blocked by player bubble.',
                    }],
                }
                : { noop: true }) };
        }).waitForIdle();

        expect(captures).toHaveLength(2);
        expect(captures[0].messages[1].content).toContain('north-gate-approach (North Gate Approach)');
        expect(captures[1].messages[1].content).toContain('PLAYER_BUBBLE_FROZEN');
        const landed = lore.getMap(villageId).document.assets.find(a => a.name === 'Goblin raiders');
        expect(landed).toMatchObject({ location: 'north-gate-approach', knowledge: 'UNREVEALED', count: 8 });
    });

    test('multi-arrival chronological stepping runs intermediate window between 12:00 and 14:00', async () => {
        // Seed two distinct journeys arriving at Village at 12:00 and 14:00.
        const makeJourney = (id, entityId, name, arrivesAtMinutes, arrivesAtLabel) => ({
            id, status: 'in_transit', departureOperationId: `dep-${id}`, arrivalOperationId: '',
            fromSiteId: strongholdId, toSiteId: villageId, connectionKind: 'route', routeId, distanceKm: 18,
            entryAreaId: 'north-gate-approach', departedAtMinutes: 480, departedAtLabel: 'Day 1, 08:00',
            travelMinutes: arrivesAtMinutes - 480, arrivesAtMinutes, arrivesAtLabel, entityId,
            payload: {
                carrier: { id: `grp-${id}`, entity_id: entityId, kind: 'GROUP', name, location: 'stronghold-gate', state: 'ACTIVE', knowledge: 'UNREVEALED', count: 3, detail: 'Test wave.' },
                cargo: [],
            },
            handoff: { observable: `3 ${name} arrived.`, actorIntent: 'Test.', sourceThreadIds: [] },
        });
        setField('map', 'mapEvolutionJourneys', [
            makeJourney('j-1', 'ent-w1', 'First scouts', 12 * 60, 'Day 1, 12:00'),
            makeJourney('j-2', 'ent-w2', 'Second wave', 14 * 60, 'Day 1, 14:00'),
        ], 'seed-waves');
        setTime(16 * 60, 'jump-waves');
        const captures = [];
        queueSites([villageId], 'q-waves');
        await runCoordinator(async function* (req) {
            captures.push(req);
            yield { type: 'delta', text: '{"noop":true}' };
        }).waitForIdle();
        expect(captures).toHaveLength(2);
        expect(captures[0].messages[1].content).toContain('Current in-world time: Day 1, 14:00');
        expect(captures[0].messages[1].content).toContain('First scouts');
        expect(captures[0].messages[1].content).not.toContain('Second wave');
        expect(captures[1].messages[1].content).toContain('Current in-world time: Day 1, 16:00');
        expect(captures[1].messages[1].content).toContain('Second wave');
    });

    test('branching remaps LOC IDs inside mapEvolutionJourneys', async () => {
        queueSites([strongholdId], 'q-dep-branch');
        await runCoordinator(async function* () {
            yield { type: 'delta', text: JSON.stringify({
                operation_id: 'evo-dep-branch',
                operations: [{
                    op: 'DEPART_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders',
                    route_id: routeId, to_site: villageId, travel_minutes: 360,
                    cause: 'Low food.', purpose: 'Raid granary.',
                }],
            }) };
        }).waitForIdle();
        const branched = chats.branchChat({
            sourceChatId: chat.chatId,
            throughMessageId: chats.getChat(chat.chatId).messages[0].message_id,
            targetChatId: crypto.randomUUID(),
            expectedRevision: chat.revision,
            loadToken: chat.loadToken,
            name: 'Transit Branch',
            mutationId: 'branch-1',
        });
        const srcJourney = state.getComponent('campaign', chat.chatId, 'map').value.mapEvolutionJourneys[0];
        const dstJourney = state.getComponent('campaign', branched.chatId, 'map').value.mapEvolutionJourneys[0];
        expect(dstJourney.status).toBe('in_transit');
        expect(dstJourney.fromSiteId).not.toBe(srcJourney.fromSiteId);
        expect(dstJourney.toSiteId).not.toBe(srcJourney.toSiteId);
        expect(dstJourney.fromSiteId).toMatch(/^LOC:\d+$/);
        expect(dstJourney.toSiteId).toMatch(/^LOC:\d+$/);
    });

    test('unified compaction commits layered digests, distilled detail with [PRIVATE], and pruned spent props atomically', async () => {
        setField('global-config', 'mapEvolutionCompressThreshold', 500, 'low-thresh');
        const longText = 'Twelve goblins lingered near the cave hearth arguing about grain rations and timber braces across three long watches. '.repeat(22);
        const doc = lore.getMap(strongholdId).document;
        doc.assets.find(a => a.id === 'residents').detail = `${longText}[PRIVATE: DC 15 Perception reveals the rear flue.]`;
        doc.assets.push(
            { id: 'spent-plug-1', kind: 'OBJECT', name: 'Spent Plug 1', location: 'caves', state: 'DEACTIVATED', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION', detail: 'Tossed aside.' },
            { id: 'spent-plug-2', kind: 'OBJECT', name: 'Spent Plug 2', location: 'caves', state: 'EXHAUSTED', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION', detail: 'Empty.' },
            { id: 'spent-plug-3', kind: 'OBJECT', name: 'Spent Plug 3', location: 'caves', state: 'CLEARED', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION', detail: 'Cleared.' },
            { id: 'other-bloated', kind: 'GROUP', name: 'Other Band', location: 'caves', state: 'IDLE', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION', count: 2, detail: longText },
        );
        lore.commitEntries({
            scopeId: chat.chatId, mutationId: 'seed-bloat',
            operations: [{ op: 'setMap', id: strongholdId, document: doc, operationIds: [] }],
        });
        const openThread = { id: 'open:res', at: 'Day 3, 08:00', status: 'open', op: 'SET_ASSET', subjectId: 'residents', cause: 'Rations still tight.' };
        setField('map', 'mapEvolutionThreadsBySite', {
            [strongholdId]: [
                ...Array.from({ length: 10 }, (_, i) => ({
                    id: `closed:${i}`, at: `Day 1, 0${i}:00`, status: 'resolved', op: 'MOVE_ASSET',
                    subjectId: `patrol-${i}`, cause: 'Routine watch rotation completed without incident. '.repeat(4),
                })),
                openThread,
            ],
        }, 'seed-threads');
        const purposes = [];
        const compressPrompts = [];
        queueSites([strongholdId], 'q-compact');
        await runCoordinator(async function* (req) {
            purposes.push(req.purpose);
            if (req.purpose === 'map-evolution-compress') {
                compressPrompts.push(req.messages[1].content);
                yield { type: 'delta', text: JSON.stringify({
                    digests: [{ at: 'Day 1', summary: 'Patrols rotated quietly.' }],
                    detail_compactions: [{ asset_id: 'residents', detail: 'By the cave hearth on fixed rations.' }],
                    prune_asset_ids: ['spent-plug-1', 'spent-plug-2', 'residents'],
                }) };
                return;
            }
            yield { type: 'delta', text: '{"noop":true}' };
        }).waitForIdle();

        expect(purposes).toEqual(['map-evolution', 'map-evolution-compress']);
        expect(compressPrompts[0]).toContain('BLOATED ASSET DETAILS TO DISTILL');
        expect(compressPrompts[0]).toContain('PRUNABLE SPENT OFF-SCREEN PROPS');

        const afterDoc = lore.getMap(strongholdId).document;
        expect(afterDoc.assets.find(a => a.id === 'residents').detail)
            .toBe('By the cave hearth on fixed rations. [PRIVATE: DC 15 Perception reveals the rear flue.]');
        expect(afterDoc.assets.some(a => a.id === 'spent-plug-1')).toBe(false);
        expect(afterDoc.assets.some(a => a.id === 'spent-plug-2')).toBe(false);
        expect(afterDoc.assets.some(a => a.id === 'spent-plug-3')).toBe(true);
        const threads = state.getComponent('campaign', chat.chatId, 'map').value.mapEvolutionThreadsBySite[strongholdId];
        expect(threads).toEqual(expect.arrayContaining([
            expect.objectContaining(openThread),
            expect.objectContaining({ compressed: true, layer: 0, summary: 'Patrols rotated quietly.' }),
        ]));
    });
});
