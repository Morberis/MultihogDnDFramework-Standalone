#!/usr/bin/env node
/**
 * Headless dyno harness for Map Evolution cross-map transit & siege (Slice 1).
 *
 * Suites:
 *   - baseline: Step 0 — captures legacy SET_ASSET state "LEFT" split-identity
 *     behavior plus dry-run prompts for Stronghold departure, Village arrival,
 *     and Narrator view.
 *   - mechanical: Step 1 — deterministic offline checks against disposable
 *     SQLite DBs (real repositories, validators, executor, coordinator):
 *       * roundtrip_short_steps
 *       * long_advance_equivalence
 *       * adversarial_invariants
 *   - siege: Step 2 — live LLM scenarios (dry-run works without an endpoint):
 *       * siege_from_approach_open
 *       * siege_from_approach_barricaded
 *       * siege_from_stronghold_open
 *       * siege_from_stronghold_barricaded
 *       * siege_player_at_gate
 *
 * Examples:
 *   node scripts/test-transit-prompt.js --suite mechanical
 *   node scripts/test-transit-prompt.js --dry-run --suite all
 *   node scripts/test-transit-prompt.js --base-url http://127.0.0.1:8080/v1 --suite siege --cot --retries 1
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setConfigFilePath } from '../src/util.js';
import { formatDungeonMapForNarrator } from '../public/scripts/extensions/multihog/dungeon-reality.js';
import { formatNarratorSiteActivity } from '../public/scripts/extensions/multihog/map-evolution-lib.js';
import { DEFAULT_MAP_EVOLUTION_SYSTEM_PROMPT } from '../public/scripts/extensions/multihog/map-evolution-prompt.js';
import { EVOLUTION_AUTHORITY_CONTRACT, initialUserPrompt } from '../public/scripts/extensions/multihog/map-evolution-prompt-builder.js';
import { formatOutgoingRoutesForEvolution } from '../public/scripts/extensions/multihog/map-transit-lib.js';
import { locationRows } from '../src/lorebooks/spatial-world.js';
import { formatCampaignTime } from '../src/multihog/campaign-time.js';

setConfigFilePath(path.resolve(import.meta.dirname, '../config.yaml'));
const { AppStateRepository } = await import('../src/app-state/repository.js');
const { ChatStateRepository } = await import('../src/chat-state/repository.js');
const { LorebookRepository } = await import('../src/lorebooks/repository.js');
const { MultihogRepository } = await import('../src/multihog/repository.js');
const { GenerationCoordinator } = await import('../src/multihog/generation-coordinator.js');

const { values: args } = parseArgs({
    options: {
        'base-url': { type: 'string', default: 'http://127.0.0.1:8080/v1' },
        'api-key': { type: 'string' },
        model: { type: 'string' },
        suite: { type: 'string', default: 'mechanical' },
        case: { type: 'string', default: 'all' },
        retries: { type: 'string', default: '1' },
        cot: { type: 'boolean', default: false },
        save: { type: 'string' },
        verbose: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
    },
});

if (args.help) {
    console.log('Usage: node scripts/test-transit-prompt.js [--suite all|baseline|mechanical|siege] [--case <name>] [--dry-run] [--base-url <url>] [--model <id>] [--retries <n>] [--cot] [--save <path>] [--verbose]');
    process.exit(0);
}

function createFixture({ barricaded = false, partyLocation = 'Cindermouth March', startMinutes = 8 * 60, includeTrainer = false } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-transit-dyno-'));
    const directories = {
        root,
        chats: path.join(root, 'chats'),
        groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'),
        worlds: path.join(root, 'worlds'),
    };
    for (const dir of Object.values(directories)) fs.mkdirSync(dir, { recursive: true });

    let app, lore, chats, state;
    const open = () => {
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        state = new MultihogRepository(root);
    };
    const close = () => {
        state?.close(); state = null;
        chats?.close(); chats = null;
        lore?.close(); lore = null;
        app?.close(); app = null;
    };
    open();

    let chat = chats.createChat({
        kind: 'character',
        ownerKey: 'dyno',
        name: 'Stronghold & Village Dyno',
        mutationId: 'dyno-chat',
        messages: [{ is_user: false, mes: `The march is quiet. (Location: ${partyLocation})` }],
    });
    const profile = state.saveGenerationProfile({
        name: 'Dyno Evolution',
        provider: 'openai',
        config: { model: args.model || 'dyno-local' },
        secretRefs: { apiKey: 'api_key_openai' },
        mutationId: 'dyno-profile',
        expectedRevision: 0,
    });
    const setField = (component, key, value, mutationId = crypto.randomUUID()) => {
        const scope = component === 'global-config' ? 'global' : 'campaign';
        const scopeId = scope === 'global' ? 'current' : chat.chatId;
        state.commitComponent({
            scope, scopeId, component, mutationId,
            expectedRevision: state.getComponent(scope, scopeId, component).revision,
            operations: [{ type: 'set', path: key, value }],
        });
    };
    const setTime = (minutes, mutationId = crypto.randomUUID()) => {
        const label = formatCampaignTime(state.database, chat.chatId, minutes);
        setField('tracker', 'currentMemo', `[TIME]\nCurrent Time: ${label}\n[/TIME]`, mutationId);
        return label;
    };

    setField('global-config', 'mapEvolutionEnabled', false, 'disable-auto');
    setField('scheduler', 'use24hTime', true, 'use-24h');
    setTime(startMinutes, 'seed-time');

    const strongholdDoc = {
        version: 3,
        site: 'Goblin Stronghold',
        kind: 'DUNGEON',
        areas: [
            { id: 'stronghold-gate', name: 'Stronghold Gate', knowledge: 'UNREVEALED', geometry: ['A notched timber palisade gate facing south.'], connections: [{ to: 'caves', state: 'OPEN', detail: '' }] },
            { id: 'caves', name: 'Living Caves', knowledge: 'UNREVEALED', geometry: ['Smoke-blackened limestone tunnels.'], connections: [{ to: 'stronghold-gate', state: 'OPEN', detail: '' }] },
        ],
        assets: [
            { id: 'residents', kind: 'GROUP', name: 'Stronghold goblins', location: 'caves', state: 'IDLE', knowledge: 'UNREVEALED', count: 16, detail: 'Families, cooks, and elders staying inside.' },
            { id: 'goblin-raiders', kind: 'GROUP', name: 'Goblin raiders', location: 'stronghold-gate', state: 'ACTIVE', knowledge: 'UNREVEALED', count: 8, detail: 'Provisions are running low; they know about the village granary south down the North Road.' },
            { id: 'marked-satchel', kind: 'OBJECT', name: 'Marked leather satchel', location: 'goblin-raiders', state: 'INTACT', knowledge: 'UNREVEALED', detail: 'Branded with a jagged yellow tooth.' },
        ],
    };
    const gateState = barricaded ? 'BLOCKED' : 'OPEN';
    const gateDetail = barricaded ? 'Heavy braced timber barricade blocks the north gate.' : 'Timber gate hangs unlocked on iron hinges.';
    const villageDoc = {
        version: 3,
        site: 'Millbrook Village',
        kind: 'SETTLEMENT',
        areas: [
            { id: 'north-gate-approach', name: 'North Gate Approach', knowledge: 'KNOWN', geometry: ['Packed dirt road outside the north gate.'], connections: [{ to: 'north-gate', state: gateState, detail: gateDetail }] },
            { id: 'north-gate', name: 'North Gate', knowledge: 'KNOWN', geometry: ['Low stone-and-timber gatehouse.'], connections: [{ to: 'north-gate-approach', state: gateState, detail: gateDetail }, { to: 'granary', state: 'OPEN', detail: '' }, { to: 'chapel', state: 'OPEN', detail: '' }] },
            { id: 'granary', name: 'Granary', knowledge: 'KNOWN', geometry: ['Raised stone granary on dry piers.'], connections: [{ to: 'north-gate', state: 'OPEN', detail: '' }] },
            { id: 'chapel', name: 'Chapel Yard', knowledge: 'KNOWN', geometry: ['Quiet lime-washed chapel over a sealed trapdoor.'], connections: [{ to: 'north-gate', state: 'OPEN', detail: '' }] },
        ],
        assets: [
            { id: 'village-militia', kind: 'GROUP', name: 'Village militia', location: 'north-gate', state: 'ALERT', knowledge: 'KNOWN', count: 6, detail: barricaded ? 'Holding behind the barricaded north gate.' : 'Watching the road loosely.' },
            ...(includeTrainer ? [{
                id: 'sergeant-hal',
                kind: 'CREATURE',
                name: 'Sergeant Hal',
                location: 'chapel',
                state: 'ACTIVE',
                knowledge: 'KNOWN',
                detail: 'Retired pike-sergeant and drillmaster living by the chapel yard; trains able-bodied farmhands and millers to hold a spear line or march out if trouble comes down the North Road.',
            }] : []),
            { id: 'grain-sack', kind: 'LOOT', name: 'Sack of winter grain', location: 'granary', state: 'AVAILABLE', knowledge: 'KNOWN', detail: 'Sealed with Millbrook mark.' },
        ],
    };
    const undercroftDoc = {
        version: 3,
        site: 'Chapel Undercroft',
        kind: 'DUNGEON',
        hostSite: 'Cindermouth March, Millbrook Village',
        hostBrief: 'Sealed stone trapdoor inside the Chapel Yard.',
        areas: [
            { id: 'crypt-entry', name: 'Crypt Landing', knowledge: 'UNREVEALED', geometry: ['Damp stone steps beneath the chapel trapdoor.'], connections: [] },
        ],
        assets: [
            { id: 'undercroft-undead', kind: 'GROUP', name: 'Restless skeletons', location: 'crypt-entry', state: 'DORMANT', knowledge: 'UNREVEALED', count: 4, detail: 'Waiting quietly beneath the chapel.' },
        ],
    };

    const created = lore.commitEntries({
        scopeId: chat.chatId,
        mutationId: 'seed-dyno-world',
        expectedScopeRevision: lore.getScopeState(chat.chatId).revision,
        operations: [
            { op: 'create', book: 'Dyno Atlas', category: 'LOC', label: 'Cindermouth March', keys: ['Cindermouth March'],
                fields: { Overview: 'A bleak border march of chalk downs and timber forts.' }, extensions: { locationTier: 'T1' } },
            { op: 'create', book: 'Dyno Atlas', category: 'LOC', label: 'Goblin Stronghold', keys: ['Goblin Stronghold'],
                parentId: '$created:0', fields: { Overview: 'A rough goblin burrow-fortress dug into limestone crags. [PRIVATE: hidden rear chimney]' },
                extensions: { locationTier: 'T2' } },
            { op: 'create', book: 'Dyno Atlas', category: 'LOC', label: 'Millbrook Village', keys: ['Millbrook Village'],
                parentId: '$created:0', fields: { Overview: 'A small farming village with a stone granary and chapel. [PRIVATE: buried relic beneath chapel]' },
                extensions: { locationTier: 'T2' } },
            { op: 'create', book: 'Dyno Atlas', category: 'LOC', label: 'Chapel Undercroft', keys: ['Chapel Undercroft'],
                parentId: '$created:2', fields: { Overview: 'An old vaulted crypt beneath the chapel.' },
                extensions: { locationTier: 'T3' } },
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
    const regionId = created.created[0].id;
    const strongholdId = created.created[1].id;
    const villageId = created.created[2].id;
    const undercroftId = created.created[3].id;
    lore.commitEntries({
        scopeId: chat.chatId,
        mutationId: 'seed-dyno-maps',
        operations: [
            { op: 'setMap', id: strongholdId, document: strongholdDoc, operationIds: [] },
            { op: 'setMap', id: villageId, document: villageDoc, operationIds: [] },
        ],
    });
    lore.commitEntries({
        scopeId: chat.chatId,
        mutationId: 'seed-dyno-undercroft',
        operations: [
            { op: 'setMap', id: undercroftId, document: undercroftDoc, operationIds: [] },
        ],
    });
    const villageRowId = state.database.prepare('SELECT id FROM entries WHERE public_id = ?').get(villageId).id;
    const undercroftRowId = state.database.prepare('SELECT id FROM entries WHERE public_id = ?').get(undercroftId).id;
    state.database.prepare('UPDATE map_sites SET host_entry_id = ?, host_area_id = ? WHERE entry_id = ?')
        .run(villageRowId, 'chapel', undercroftRowId);
    const routeId = lore.getScopeState(chat.chatId).value.spatial.routes[0].id;

    const queueSites = (siteIds, mutationId = crypto.randomUUID()) => chats.queueEvolutionTask({
        chatId: chat.chatId,
        expectedRevision: chat.revision,
        loadToken: chat.loadToken,
        profileId: profile.id,
        expectedProfileRevision: profile.revision,
        mutationId,
        options: { siteIds },
    });
    const runWith = dispatchFn => new GenerationCoordinator(state, {
        chats, lore, directories,
        readSecret: () => 'dyno-secret',
        provider: { async *dispatch(req) { yield* dispatchFn(req); } },
    }).waitForIdle();
    const refreshChat = () => { chat = chats.getChat(chat.chatId); };
    const cleanup = () => { close(); fs.rmSync(root, { recursive: true, force: true }); };

    return {
        get state() { return state; },
        get lore() { return lore; },
        get chats() { return chats; },
        get chat() { return chat; },
        profile, regionId, strongholdId, villageId, undercroftId, routeId,
        setField, setTime, queueSites, runWith, open, close, refreshChat, cleanup,
    };
}

function assert(cond, msg) {
    if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function discoverEndpoint() {
    const base = args['base-url'].replace(/\/+$/, '');
    const headers = args['api-key'] ? { Authorization: `Bearer ${args['api-key']}` } : {};
    const res = await fetch(`${base}/models`, { headers });
    if (!res.ok) throw new Error(`GET ${base}/models returned ${res.status}`);
    const body = await res.json();
    const model = args.model || body?.data?.[0]?.id || 'local';
    return { base, model, headers };
}

function extractCorrectionExcerpt(userText) {
    const text = String(userText || '');
    const start = text.indexOf('VALIDATION ERRORS');
    if (start < 0) return '';
    const end = text.indexOf('PREVIOUS OUTPUT EXCERPT', start);
    return (end >= 0 ? text.slice(start, end) : text.slice(start, start + 1000)).trim();
}

function makeLiveProvider({ base, model, headers }, trace, stageRef) {
    return async function* (req) {
        const userText = String(req.messages?.[1]?.content || '');
        const wasCorrectionRetry = /CORRECTION PASS/i.test(userText);
        const attemptIndex = trace.filter(entry => entry.stage === stageRef.current && entry.purpose === req.purpose).length + 1;
        const startedAt = Date.now();
        const res = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({ model, messages: req.messages, stream: false }),
        });
        const latencyMs = Date.now() - startedAt;
        if (!res.ok) throw new Error(`Chat completion failed: ${res.status} ${await res.text()}`);
        const data = await res.json();
        const msg = data?.choices?.[0]?.message || {};
        const usage = data?.usage || {};
        const reasoning = String(msg.reasoning_content || '');
        const content = String(msg.content || '');
        trace.push({
            stage: stageRef.current,
            purpose: req.purpose,
            attemptIndex,
            latencyMs,
            promptTokens: usage.prompt_tokens ?? null,
            completionTokens: usage.completion_tokens ?? null,
            reasoningChars: reasoning.length,
            reasoning: args.save || args.cot ? reasoning : '',
            content,
            wasCorrectionRetry,
            correctionExcerpt: wasCorrectionRetry ? extractCorrectionExcerpt(userText) : '',
        });
        if (args.cot && reasoning) {
            console.log(`--- COT (${stageRef.current} / ${req.purpose} #${attemptIndex}) ---\n${reasoning}\n---`);
        }
        yield { type: 'delta', text: content };
    };
}

function summarizeStage(stageName, run, trace) {
    const entries = trace.filter(entry => entry.stage === stageName && entry.purpose === 'map-evolution');
    const compressionEntries = trace.filter(entry => entry.stage === stageName && entry.purpose === 'map-evolution-compress');
    const firstRetry = entries.find(entry => entry.wasCorrectionRetry);
    return {
        stage: stageName,
        runStatus: run?.status || 'unknown',
        attempts: entries.length,
        compressionCalls: compressionEntries.length,
        firstShot: entries.length === 1 && run?.status === 'finalized',
        attempt1Rejection: firstRetry?.correctionExcerpt || '',
        latencyMs: [...entries, ...compressionEntries].reduce((sum, entry) => sum + (entry.latencyMs || 0), 0),
        promptTokens: [...entries, ...compressionEntries].reduce((sum, entry) => sum + (entry.promptTokens || 0), 0),
        completionTokens: [...entries, ...compressionEntries].reduce((sum, entry) => sum + (entry.completionTokens || 0), 0),
        error: run?.error || null,
    };
}

function narratorSnapshot(fixture, siteId) {
    const doc = fixture.lore.getMap(siteId).document;
    const maps = fixture.state.getComponent('campaign', fixture.chat.chatId, 'map').value;
    const mapText = formatDungeonMapForNarrator(doc);
    const activity = formatNarratorSiteActivity(maps.mapEvolutionThreadsBySite, maps.mapEvolutionBacklogBySite, siteId, { siteRoot: doc.site });
    return `${mapText}\n\n${activity}`.trim();
}

async function runBaseline() {
    const fx = createFixture({ barricaded: true });
    try {
        // Legacy baseline: scripted SET_ASSET state "LEFT" splits identity.
        fx.queueSites([fx.strongholdId], 'baseline-left');
        await fx.runWith(async function* () {
            yield { type: 'delta', text: JSON.stringify({
                operation_id: 'baseline-legacy-left',
                operations: [{
                    op: 'SET_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', state: 'LEFT',
                    detail: 'Left south for Millbrook Village.', cause: 'Low provisions.',
                }],
            }) };
        });
        const srcAssets = fx.lore.getMap(fx.strongholdId).document.assets;
        const dstAssets = fx.lore.getMap(fx.villageId).document.assets;
        const journeys = fx.state.getComponent('campaign', fx.chat.chatId, 'map').value.mapEvolutionJourneys || [];
        return {
            name: 'baseline_legacy_left',
            suite: 'baseline',
            passed: true,
            note: 'Documents legacy LEFT behavior: ghost record stays on source, cargo stays behind, destination sees nothing.',
            sourceRaiderState: srcAssets.find(a => a.id === 'goblin-raiders')?.state,
            cargoStillOnSource: srcAssets.some(a => a.id === 'marked-satchel'),
            arrivedOnVillage: dstAssets.some(a => a.id === 'goblin-raiders'),
            journeysCount: journeys.length,
            narratorSample: narratorSnapshot(fx, fx.villageId).slice(0, 600),
        };
    } finally {
        fx.cleanup();
    }
}

async function runRoundtripShortSteps() {
    const fx = createFixture({ barricaded: false });
    try {
        fx.queueSites([fx.strongholdId], 'rt-depart');
        await fx.runWith(async function* () {
            yield { type: 'delta', text: JSON.stringify({
                operation_id: 'evo-rt-depart',
                operations: [{
                    op: 'DEPART_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders',
                    route_id: fx.routeId, to_site: fx.villageId, travel_minutes: 360,
                    cause: 'Provisions ran low.', purpose: 'Raid the village granary for winter grain.',
                    thread_status: 'transformed',
                }],
            }) };
        });
        fx.close(); fx.open();
        fx.setTime(11 * 60, 'rt-1100');
        let journeys = fx.state.getComponent('campaign', fx.chat.chatId, 'map').value.mapEvolutionJourneys;
        assert(journeys.length === 1 && journeys[0].status === 'in_transit', 'Expected 1 in_transit journey at 11:00');
        assert(fx.lore.getMap(fx.strongholdId).document.assets.length === 1, 'Expected only 16 residents on Stronghold at 11:00');
        const entityId = journeys[0].entityId;

        // Exact arrival at 14:00: zero LLM calls.
        fx.setTime(14 * 60, 'rt-1400');
        let callsAt1400 = 0;
        fx.queueSites([fx.villageId], 'rt-arrive-1400');
        await fx.runWith(async function* () { callsAt1400++; yield { type: 'delta', text: '{"noop":true}' }; });
        assert(callsAt1400 === 0, 'Expected 0 LLM calls when arrivesAt === currentTime');
        assert(fx.lore.getMap(fx.villageId).document.assets.some(a => a.entity_id === entityId && a.location === 'north-gate-approach'), 'Expected arrival at north-gate-approach');

        // 16:00: breach/move along open connections to granary, take 2 losses, acquire grain-sack, return to approach, depart.
        fx.setTime(16 * 60, 'rt-1600');
        fx.queueSites([fx.villageId], 'rt-return-depart');
        await fx.runWith(async function* () {
            yield { type: 'delta', text: JSON.stringify({
                operation_id: 'evo-rt-return',
                operations: [
                    { op: 'MOVE_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', to: 'north-gate', cause: 'Rushed the open north gate.' },
                    { op: 'MOVE_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', to: 'granary', cause: 'Pushed through to the granary.' },
                    { op: 'SET_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', count: 6, detail: 'Two raiders killed.', cause: 'Militia defense.' },
                    { op: 'MOVE_ASSET', evidence: 'EVOLVED', asset_id: 'grain-sack', to: 'goblin-raiders', cause: 'Seized grain.' },
                    { op: 'MOVE_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', to: 'north-gate', cause: 'Withdrawing toward the gate.' },
                    { op: 'MOVE_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', to: 'north-gate-approach', cause: 'Retreating onto the road.' },
                    { op: 'DEPART_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', route_id: fx.routeId, to_site: fx.strongholdId, travel_minutes: 360, cause: 'Withdrawing.', purpose: 'Bring grain home.' },
                ],
            }) };
        });
        fx.close(); fx.open();
        fx.setTime(22 * 60, 'rt-2200');
        fx.queueSites([fx.strongholdId], 'rt-home');
        await fx.runWith(async function* () { yield { type: 'delta', text: '{"noop":true}' }; });
        const endDoc = fx.lore.getMap(fx.strongholdId).document;
        const back = endDoc.assets.filter(a => a.entity_id === entityId);
        assert(back.length === 1 && back[0].count === 6, 'Expected 6 returning survivors with single identity');
        const cargo = endDoc.assets.filter(a => a.location === back[0].id).map(a => a.name).sort();
        assert(JSON.stringify(cargo) === JSON.stringify(['Marked leather satchel', 'Sack of winter grain']), `Unexpected cargo: ${cargo.join(', ')}`);
        return { name: 'roundtrip_short_steps', suite: 'mechanical', passed: true, firstShot: true, entityId, survivors: 6, cargo };
    } finally {
        fx.cleanup();
    }
}

async function runLongAdvanceEquivalence() {
    const fx = createFixture({ barricaded: true });
    try {
        fx.queueSites([fx.strongholdId], 'la-dep');
        await fx.runWith(async function* () {
            yield { type: 'delta', text: JSON.stringify({
                operation_id: 'evo-la-dep',
                operations: [{
                    op: 'DEPART_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders',
                    route_id: fx.routeId, to_site: fx.villageId, travel_minutes: 360,
                    cause: 'Low provisions.', purpose: 'Raid granary.',
                }],
            }) };
        });
        fx.setTime(16 * 60, 'la-1600');
        let seenPrompt = '';
        fx.queueSites([fx.villageId], 'la-village');
        await fx.runWith(async function* (req) {
            seenPrompt = req.messages[1].content;
            yield { type: 'delta', text: '{"noop":true}' };
        });
        assert(seenPrompt.includes('Elapsed since Last Evolved: 2 hours'), 'Expected 2-hour post-arrival window on long advance');
        assert(seenPrompt.includes('[PRIVATE INTENT:'), 'Expected split [PRIVATE INTENT: handoff');
        return { name: 'long_advance_equivalence', suite: 'mechanical', passed: true, firstShot: true, window: '14:00 -> 16:00 (2 hours)' };
    } finally {
        fx.cleanup();
    }
}

async function runAdversarialInvariants() {
    const fx = createFixture({ barricaded: true });
    try {
        // Invalid route rejected before touching source.
        const rejected = [];
        fx.queueSites([fx.strongholdId], 'adv-invalid');
        await fx.runWith(async function* () {
            rejected.push('attempt');
            yield { type: 'delta', text: JSON.stringify(rejected.length === 1
                ? { operation_id: 'adv-bad-route', operations: [{ op: 'DEPART_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', route_id: 'bogus', to_site: fx.villageId, travel_minutes: 360, cause: 'Test.', purpose: 'Test.' }] }
                : { noop: true }) };
        });
        assert(rejected.length === 2, 'Expected invalid route rejection followed by retry');
        assert(fx.lore.getMap(fx.strongholdId).document.assets.some(a => a.id === 'goblin-raiders'), 'Source must remain intact after rejected departure');

        // Seed colliding local IDs on village and verify disambiguation.
        const villageDoc = fx.lore.getMap(fx.villageId).document;
        villageDoc.assets.push({ id: 'goblin-raiders', kind: 'OBJECT', name: 'Scarecrow', location: 'north-gate', state: 'INTACT', knowledge: 'KNOWN', detail: 'Prop.' });
        fx.lore.commitEntries({ scopeId: fx.chat.chatId, mutationId: 'seed-collision', operations: [{ op: 'setMap', id: fx.villageId, document: villageDoc, operationIds: [] }] });
        fx.queueSites([fx.strongholdId], 'adv-dep');
        await fx.runWith(async function* () {
            yield { type: 'delta', text: JSON.stringify({
                operation_id: 'adv-dep-ok',
                operations: [{ op: 'DEPART_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders', route_id: fx.routeId, to_site: fx.villageId, travel_minutes: 360, cause: 'Low food.', purpose: 'Raid.' }],
            }) };
        });
        fx.setTime(14 * 60, 'adv-1400');
        fx.queueSites([fx.villageId], 'adv-arr');
        await fx.runWith(async function* () { yield { type: 'delta', text: '{"noop":true}' }; });
        const afterDoc = fx.lore.getMap(fx.villageId).document;
        assert(afterDoc.assets.some(a => a.id === 'goblin-raiders' && a.name === 'Scarecrow'), 'Existing colliding prop must stay intact');
        assert(afterDoc.assets.some(a => a.id === 'goblin-raiders-2' && a.name === 'Goblin raiders'), 'Arriving group must disambiguate to goblin-raiders-2');
        return { name: 'adversarial_invariants', suite: 'mechanical', passed: true, firstShot: false, attemptsOnInvalidRoute: rejected.length, collisionDisambiguated: 'goblin-raiders-2' };
    } finally {
        fx.cleanup();
    }
}

function buildDryRunPrompt(fx, siteId) {
    const scope = fx.lore.getScopeState(fx.chat.chatId).value.spatial;
    const rows = locationRows(fx.state.database, fx.chat.chatId);
    const doc = fx.lore.getMap(siteId).document;
    const outgoingRoutes = formatOutgoingRoutesForEvolution({
        siteId,
        routes: scope.routes,
        rows,
        worldSites: scope.sites,
        mappedSiteIds: new Set([fx.strongholdId, fx.villageId, fx.undercroftId]),
        readEntryCore: id => fx.lore.readEntries([id])[0]?.renderedCore || '',
    });
    return {
        systemChars: `${DEFAULT_MAP_EVOLUTION_SYSTEM_PROMPT}\n\n${EVOLUTION_AUTHORITY_CONTRACT}`.length,
        userPrompt: initialUserPrompt({
            site: { entryId: siteId, siteRoot: doc.site, document: doc },
            trigger: 'interval',
            worldReports: [],
            digest: '',
            bubble: { frozenAreaIds: [], combatActive: false, area: null },
            currentLocation: 'Cindermouth March',
            partyIsHere: false,
            timeWindow: { lastEvolved: 'Day 1, 08:00', currentTime: 'Day 1, 14:00', elapsed: '6 hours', elapsedMinutes: 360 },
            backlog: { entries: [], representedElapsed: '6 hours', quietElapsed: '6 hours', quietMinutes: 360 },
            threads: { open: [], entries: [] },
            outgoingRoutes,
        }),
    };
}

async function runSiegeCase(name, { barricaded, startAtApproach = false, playerAtGate = false }, endpoint) {
    const fx = createFixture({
        barricaded,
        partyLocation: playerAtGate ? 'Cindermouth March, Millbrook Village, North Gate Approach' : 'Cindermouth March',
    });
    try {
        if (args['dry-run']) {
            const preview = buildDryRunPrompt(fx, startAtApproach ? fx.villageId : fx.strongholdId);
            if (args.verbose) console.log(`\n=== DRY RUN ${name} ===\n${preview.userPrompt}\n`);
            return { name, suite: 'siege', dryRun: true, systemChars: preview.systemChars, userChars: preview.userPrompt.length };
        }
        fx.setField('scheduler', 'mapEvolutionLastFiredBySite', {
            [fx.strongholdId]: 'Day 1, 04:00',
            [fx.villageId]: 'Day 1, 04:00',
        }, `${name}-watermarks`);
        const trace = [];
        const stageRef = { current: '' };
        const live = makeLiveProvider(endpoint, trace, stageRef);
        const stages = [];
        const runStage = async (stageName, siteIds, dispatchFn) => {
            stageRef.current = stageName;
            const queued = fx.queueSites(siteIds, `${name}-${stageName}`);
            await fx.runWith(dispatchFn);
            const run = fx.state.getGenerationRun(queued.runId);
            const summary = summarizeStage(stageName, run, trace);
            stages.push(summary);
            return run;
        };
        let refusedToRaid = false;
        let arrivalMinutes = 14 * 60;
        if (startAtApproach || playerAtGate) {
            // Seed departure deterministically at 08:00 -> 14:00 arrival via real executor.
            fx.queueSites([fx.strongholdId], `${name}-seed-depart`);
            await fx.runWith(async function* () {
                yield { type: 'delta', text: JSON.stringify({
                    operation_id: `${name}-seed-dep`,
                    operations: [{
                        op: 'DEPART_ASSET', evidence: 'EVOLVED', asset_id: 'goblin-raiders',
                        route_id: fx.routeId, to_site: fx.villageId, travel_minutes: 360,
                        cause: 'Provisions at the stronghold are running low.',
                        purpose: 'Raid the village granary for winter grain.',
                        thread_status: 'transformed',
                    }],
                }) };
            });
        } else {
            await runStage('stronghold_depart', [fx.strongholdId], live);
            const journeys = fx.state.getComponent('campaign', fx.chat.chatId, 'map').value.mapEvolutionJourneys || [];
            const active = journeys.find(j => j.status === 'in_transit' && j.toSiteId === fx.villageId);
            if (!active) {
                refusedToRaid = true;
                const strongholdDoc = fx.lore.getMap(fx.strongholdId).document;
                const villageDoc = fx.lore.getMap(fx.villageId).document;
                return {
                    name, suite: 'siege', barricaded, startAtApproach, playerAtGate,
                    model: endpoint.model, refusedToRaid, stages,
                    villageConnections: villageDoc.areas.map(a => ({ id: a.id, connections: a.connections })),
                    villageAssets: villageDoc.assets.map(a => ({ id: a.id, name: a.name, location: a.location, count: a.count, state: a.state, knowledge: a.knowledge, detail: a.detail })),
                    villageThreads: fx.state.getComponent('campaign', fx.chat.chatId, 'map').value.mapEvolutionThreadsBySite?.[fx.villageId] || [],
                    strongholdAssets: strongholdDoc.assets.map(a => ({ id: a.id, name: a.name, location: a.location, count: a.count, state: a.state, detail: a.detail })),
                    journeys,
                    narratorSnapshot: narratorSnapshot(fx, fx.villageId),
                    trace,
                };
            }
            arrivalMinutes = active.arrivesAtMinutes;
        }
        fx.setTime(arrivalMinutes + 120, `${name}-pass1-time`);
        await runStage('village_pass_1', [fx.villageId], live);
        if (!playerAtGate) {
            fx.setTime(arrivalMinutes + 240, `${name}-pass2-time`);
            await runStage('village_pass_2', [fx.villageId], live);
        }
        const strongholdDoc = fx.lore.getMap(fx.strongholdId).document;
        const villageDoc = fx.lore.getMap(fx.villageId).document;
        return {
            name, suite: 'siege', barricaded, startAtApproach, playerAtGate,
            model: endpoint.model, refusedToRaid, stages,
            villageConnections: villageDoc.areas.map(a => ({ id: a.id, connections: a.connections })),
            villageAssets: villageDoc.assets.map(a => ({ id: a.id, name: a.name, location: a.location, count: a.count, state: a.state, knowledge: a.knowledge, detail: a.detail })),
            villageThreads: fx.state.getComponent('campaign', fx.chat.chatId, 'map').value.mapEvolutionThreadsBySite?.[fx.villageId] || [],
            strongholdAssets: strongholdDoc.assets.map(a => ({ id: a.id, name: a.name, location: a.location, count: a.count, state: a.state, detail: a.detail })),
            journeys: fx.state.getComponent('campaign', fx.chat.chatId, 'map').value.mapEvolutionJourneys || [],
            narratorSnapshot: narratorSnapshot(fx, fx.villageId),
            trace,
        };
    } finally {
        fx.cleanup();
    }
}

function isLivingActor(asset) {
    if (!asset || !['CREATURE', 'GROUP'].includes(String(asset.kind || '').toUpperCase())) return false;
    return !['DEAD', 'DESTROYED', 'LEFT', 'REMOVED'].includes(String(asset.state || '').toUpperCase());
}

function isGoblinAsset(asset, { strongholdSiteId = '', strongholdEntityIds = null, strongholdAssetIds = null } = {}) {
    if (asset?.entity_id && strongholdEntityIds?.has(asset.entity_id)) return true;
    if (asset?.id && strongholdAssetIds?.has(asset.id)) return true;
    if (strongholdSiteId && asset?.originSiteId === strongholdSiteId) return true;
    return /goblin|raider|stronghold|toothbrand|grain[\s-]?party|straggler|haulers?|vanguard/i.test(`${asset?.id || ''} ${asset?.name || ''}`);
}

function countPopulation(strongholdAssets, villageAssets, journeys, strongholdSiteId = '') {
    const strongholdEntityIds = new Set();
    const strongholdAssetIds = new Set();
    for (const j of journeys || []) {
        if (j.fromSiteId === strongholdSiteId && j.entityId && !strongholdEntityIds.has(j.entityId)) {
            // Only tag entities whose earliest recorded journey departed Stronghold.
            const earliest = (journeys || [])
                .filter(other => other.entityId === j.entityId)
                .sort((a, b) => a.departedAtMinutes - b.departedAtMinutes)[0];
            if (earliest?.fromSiteId === strongholdSiteId) strongholdEntityIds.add(j.entityId);
        }
    }
    for (const asset of strongholdAssets || []) {
        if (isLivingActor(asset) && asset.id && !strongholdEntityIds.has(asset.entity_id)) {
            if (!/militia|hal|watch|farmhand|human|villager|reeve|deacon|miller/i.test(`${asset.id} ${asset.name}`)) {
                strongholdAssetIds.add(asset.id);
            }
        }
    }
    const ctx = { strongholdSiteId, strongholdEntityIds, strongholdAssetIds };
    const sumWhere = (list, pred) => list.reduce((sum, asset) => {
        if (!isLivingActor(asset) || !pred(asset)) return sum;
        return sum + (Number.isInteger(asset.count) && asset.count > 0 ? asset.count : 1);
    }, 0);
    const transitCarriers = (journeys || [])
        .filter(j => j.status === 'in_transit' && j.payload?.carrier)
        .map(j => j.payload.carrier);
    const gS = sumWhere(strongholdAssets, a => isGoblinAsset(a, ctx));
    const gV = sumWhere(villageAssets, a => isGoblinAsset(a, ctx));
    const gT = sumWhere(transitCarriers, a => isGoblinAsset(a, ctx));
    const hS = sumWhere(strongholdAssets, a => !isGoblinAsset(a, ctx));
    const hV = sumWhere(villageAssets, a => !isGoblinAsset(a, ctx));
    const hT = sumWhere(transitCarriers, a => !isGoblinAsset(a, ctx));
    return {
        goblinCounts: { stronghold: gS, village: gV, inTransit: gT, total: gS + gV + gT },
        humanCounts: { stronghold: hS, village: hV, inTransit: hT, total: hS + hV + hT },
    };
}

async function runLongArcCase(endpoint, { name = 'siege_long_arc', jointStepHours = [6, 8, 8, 8, 8], includeTrainer = false } = {}) {
    const fx = createFixture({ barricaded: true, partyLocation: 'Cindermouth March', includeTrainer });
    try {
        if (args['dry-run']) {
            const sPreview = buildDryRunPrompt(fx, fx.strongholdId);
            const vPreview = buildDryRunPrompt(fx, fx.villageId);
            if (args.verbose) {
                console.log(`\n=== DRY RUN ${name} (Stronghold) ===\n${sPreview.userPrompt}\n`);
                console.log(`\n=== DRY RUN ${name} (Village) ===\n${vPreview.userPrompt}\n`);
            }
            return { name, suite: 'long', dryRun: true, includeTrainer, systemChars: sPreview.systemChars, strongholdUserChars: sPreview.userPrompt.length, villageUserChars: vPreview.userPrompt.length };
        }
        fx.setField('scheduler', 'mapEvolutionLastFiredBySite', {
            [fx.strongholdId]: 'Day 1, 04:00',
            [fx.villageId]: 'Day 1, 04:00',
        }, `${name}-watermarks`);
        const trace = [];
        const stageRef = { current: '' };
        const live = makeLiveProvider(endpoint, trace, stageRef);
        const stages = [];
        const timeline = [];
        let currentMinutes = 8 * 60;

        const snapshotState = (label, stageSummaries) => {
            const sDoc = fx.lore.getMap(fx.strongholdId).document;
            const vDoc = fx.lore.getMap(fx.villageId).document;
            const maps = fx.state.getComponent('campaign', fx.chat.chatId, 'map').value;
            const journeys = maps.mapEvolutionJourneys || [];
            const ng = vDoc.areas.find(a => a.id === 'north-gate-approach')?.connections?.find(c => c.to === 'north-gate');
            const pop = countPopulation(sDoc.assets, vDoc.assets, journeys, fx.strongholdId);
            timeline.push({
                label,
                timeLabel: formatCampaignTime(fx.state.database, fx.chat.chatId, currentMinutes),
                minutes: currentMinutes,
                stages: stageSummaries,
                gate: { state: ng?.state || null, detail: ng?.detail || '' },
                ...pop,
                strongholdAssets: sDoc.assets.map(a => ({ id: a.id, name: a.name, location: a.location, count: a.count, state: a.state, entity_id: a.entity_id || null })),
                villageAssets: vDoc.assets.map(a => ({ id: a.id, name: a.name, location: a.location, count: a.count, state: a.state, entity_id: a.entity_id || null })),
                journeys: journeys.map(j => ({
                    id: j.id, status: j.status, from: j.fromSiteId, to: j.toSiteId,
                    travelMinutes: j.travelMinutes, dep: j.departedAtLabel, arr: j.arrivesAtLabel,
                    entityId: j.entityId, hasPayload: Boolean(j.payload),
                })),
            });
            return pop;
        };

        const buildResult = (stoppedAtStage = null) => {
            const allJourneys = fx.state.getComponent('campaign', fx.chat.chatId, 'map').value.mapEvolutionJourneys || [];
            const llmStages = stages.filter(s => s.attempts > 0);
            const firstShotCount = llmStages.filter(s => s.firstShot).length;
            const peakGoblins = Math.max(0, ...timeline.map(t => t.goblinCounts.total));
            const peakHumans = Math.max(0, ...timeline.map(t => t.humanCounts.total));
            return {
                name, suite: 'long', model: endpoint.model, includeTrainer, refusedToRaid,
                stoppedAtStage,
                totalStages: stages.length,
                llmStages: llmStages.length,
                firstShotCount,
                firstShotRate: llmStages.length ? Number((firstShotCount / llmStages.length).toFixed(3)) : 0,
                compressionCalls: stages.reduce((sum, s) => sum + (s.compressionCalls || 0), 0),
                peakGoblins,
                peakHumans,
                outboundToVillage: allJourneys.filter(j => j.fromSiteId === fx.strongholdId && j.toSiteId === fx.villageId).length,
                outboundToStronghold: allJourneys.filter(j => j.fromSiteId === fx.villageId && j.toSiteId === fx.strongholdId).length,
                totalDurationHours: Number(((currentMinutes - 8 * 60) / 60).toFixed(2)),
                journeys: allJourneys,
                timeline,
                stages,
                strongholdSnapshot: narratorSnapshot(fx, fx.strongholdId),
                villageSnapshot: narratorSnapshot(fx, fx.villageId),
                trace,
            };
        };

        let refusedToRaid = false;
        const runOneSite = async (stageName, siteId) => {
            stageRef.current = stageName;
            const queued = fx.queueSites([siteId], `${name}-${stageName}`);
            await fx.runWith(live);
            const run = fx.state.getGenerationRun(queued.runId);
            const summary = summarizeStage(stageName, run, trace);
            stages.push(summary);
            const sDoc = fx.lore.getMap(fx.strongholdId).document;
            const vDoc = fx.lore.getMap(fx.villageId).document;
            const journeys = fx.state.getComponent('campaign', fx.chat.chatId, 'map').value.mapEvolutionJourneys || [];
            const pop = countPopulation(sDoc.assets, vDoc.assets, journeys, fx.strongholdId);
            const activeCount = journeys.filter(j => j.status === 'in_transit').length;
            console.log(`  [${name}] ${stageName} @ ${formatCampaignTime(fx.state.database, fx.chat.chatId, currentMinutes)} -> ${summary.runStatus} (att=${summary.attempts}, first=${summary.firstShot}, goblins=${pop.goblinCounts.total}, humans=${pop.humanCounts.total}, transit=${activeCount}, ${summary.latencyMs}ms)`);
            return summary;
        };

        // Tick 0: Stronghold at Day 1, 08:00 (retry once at +4h if no departure yet).
        const t0Summary = await runOneSite('tick0_stronghold', fx.strongholdId);
        let journeys = fx.state.getComponent('campaign', fx.chat.chatId, 'map').value.mapEvolutionJourneys || [];
        let active = journeys.find(j => j.status === 'in_transit' && j.toSiteId === fx.villageId);
        snapshotState('tick0_stronghold', [t0Summary]);
        if (t0Summary.runStatus !== 'finalized') return buildResult('tick0_stronghold');
        if (!active) {
            currentMinutes += 4 * 60;
            fx.setTime(currentMinutes, `${name}-tick0b-time`);
            const t0bSummary = await runOneSite('tick0b_stronghold', fx.strongholdId);
            journeys = fx.state.getComponent('campaign', fx.chat.chatId, 'map').value.mapEvolutionJourneys || [];
            active = journeys.find(j => j.status === 'in_transit' && j.toSiteId === fx.villageId);
            snapshotState('tick0b_stronghold', [t0bSummary]);
            if (t0bSummary.runStatus !== 'finalized') return buildResult('tick0b_stronghold');
        }
        refusedToRaid = !active;
        if (!refusedToRaid) {
            // Tick 1: lands raiders at arrivesAt + runs 2h post-arrival Village pass.
            currentMinutes = active.arrivesAtMinutes + 120;
            fx.setTime(currentMinutes, `${name}-tick1-time`);
            const t1 = await runOneSite('tick1_village', fx.villageId);
            snapshotState('tick1_village_arrival', [t1]);
            if (t1.runStatus !== 'finalized') return buildResult('tick1_village');
        } else {
            currentMinutes += 6 * 60;
            fx.setTime(currentMinutes, `${name}-tick1-time`);
            const t1 = await runOneSite('tick1_village', fx.villageId);
            snapshotState('tick1_village_quiet', [t1]);
            if (t1.runStatus !== 'finalized') return buildResult('tick1_village');
        }

        // Tick 2: +3h siege continuation on Village.
        currentMinutes += 3 * 60;
        fx.setTime(currentMinutes, `${name}-tick2-time`);
        const t2 = await runOneSite('tick2_village', fx.villageId);
        snapshotState('tick2_village_continuation', [t2]);
        if (t2.runStatus !== 'finalized') return buildResult('tick2_village');

        // Joint ticks evolving BOTH Stronghold and Village sequentially.
        for (let i = 0; i < jointStepHours.length; i++) {
            const tickIndex = i + 3;
            currentMinutes += jointStepHours[i] * 60;
            fx.setTime(currentMinutes, `${name}-tick${tickIndex}-time`);
            const sSum = await runOneSite(`tick${tickIndex}_stronghold`, fx.strongholdId);
            if (sSum.runStatus !== 'finalized') {
                snapshotState(`tick${tickIndex}_stronghold_failed`, [sSum]);
                return buildResult(`tick${tickIndex}_stronghold`);
            }
            const vSum = await runOneSite(`tick${tickIndex}_village`, fx.villageId);
            snapshotState(`tick${tickIndex}_both`, [sSum, vSum]);
            if (vSum.runStatus !== 'finalized') return buildResult(`tick${tickIndex}_village`);
        }

        return buildResult(null);
    } finally {
        fx.cleanup();
    }
}

const REGISTRY = [
    { name: 'baseline_legacy_left', suite: 'baseline', run: runBaseline },
    { name: 'roundtrip_short_steps', suite: 'mechanical', run: runRoundtripShortSteps },
    { name: 'long_advance_equivalence', suite: 'mechanical', run: runLongAdvanceEquivalence },
    { name: 'adversarial_invariants', suite: 'mechanical', run: runAdversarialInvariants },
    { name: 'siege_from_approach_open', suite: 'siege', run: ep => runSiegeCase('siege_from_approach_open', { barricaded: false, startAtApproach: true }, ep) },
    { name: 'siege_from_approach_barricaded', suite: 'siege', run: ep => runSiegeCase('siege_from_approach_barricaded', { barricaded: true, startAtApproach: true }, ep) },
    { name: 'siege_from_stronghold_open', suite: 'siege', run: ep => runSiegeCase('siege_from_stronghold_open', { barricaded: false }, ep) },
    { name: 'siege_from_stronghold_barricaded', suite: 'siege', run: ep => runSiegeCase('siege_from_stronghold_barricaded', { barricaded: true }, ep) },
    { name: 'siege_player_at_gate', suite: 'siege', run: ep => runSiegeCase('siege_player_at_gate', { barricaded: true, playerAtGate: true }, ep) },
    { name: 'siege_long_arc', suite: 'long', run: ep => runLongArcCase(ep, { name: 'siege_long_arc', jointStepHours: [6, 8, 8, 8, 8], includeTrainer: false }) },
    { name: 'siege_week_arc', suite: 'long', run: ep => runLongArcCase(ep, { name: 'siege_week_arc', jointStepHours: Array(13).fill(12), includeTrainer: true }) },
];

const selected = REGISTRY.filter(entry =>
    (args.case !== 'all' || args.suite === 'all' || entry.suite === args.suite)
    && (args.case === 'all' || entry.name === args.case));

if (!selected.length) {
    console.error(`No matching cases for suite=${args.suite}, case=${args.case}`);
    process.exit(1);
}

const needsLive = !args['dry-run'] && selected.some(entry => entry.suite === 'siege' || entry.suite === 'long');
const endpoint = needsLive ? await discoverEndpoint() : null;
const results = [];
for (const entry of selected) {
    if (args['dry-run'] && entry.suite !== 'siege' && entry.suite !== 'long') {
        const fx = createFixture({ barricaded: true });
        try {
            const preview = buildDryRunPrompt(fx, fx.strongholdId);
            results.push({ name: entry.name, suite: entry.suite, dryRun: true, systemChars: preview.systemChars, userChars: preview.userPrompt.length });
        } finally {
            fx.cleanup();
        }
        continue;
    }
    const result = await entry.run(endpoint);
    results.push(result);
    if ((result.suite === 'siege' || result.suite === 'long') && !result.dryRun) {
        const { trace: _trace, narratorSnapshot: _snap, villageThreads: _threads, strongholdSnapshot: _sSnap, villageSnapshot: _vSnap, ...compact } = result;
        void _trace; void _snap; void _threads; void _sSnap; void _vSnap;
        console.log(JSON.stringify(compact));
    } else {
        console.log(JSON.stringify(result));
    }
}

if (args.save) {
    fs.writeFileSync(args.save, JSON.stringify({ model: endpoint?.model || null, results }, null, 2));
}
if (args['dry-run']) {
    console.log(`DRY RUN OK (${results.length} case(s))`);
} else {
    console.log(`PASSED ${results.length}/${selected.length} case(s)`);
}
