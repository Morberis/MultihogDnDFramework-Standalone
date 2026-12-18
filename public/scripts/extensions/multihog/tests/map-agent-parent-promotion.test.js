import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MULTIHOG_COMPONENTS } from '../../../multihog/schema-registry.js';
import {
    DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT,
    MAP_AGENT_ACTIONS,
    composeMapAgentClassifierUserPrompt,
    resolveEnclosingLocationParent,
} from '../map-agent-classifier.js';
import {
    locationContainsSiteRoot,
    pickActiveSiteForLocation,
} from '../dungeon-reality.js';
import { AppStateRepository } from '../../../../../src/app-state/repository.js';
import { ChatStateRepository } from '../../../../../src/chat-state/repository.js';
import { LorebookRepository } from '../../../../../src/lorebooks/repository.js';
import { MultihogRepository } from '../../../../../src/multihog/repository.js';
import { GenerationCoordinator } from '../../../../../src/multihog/generation-coordinator.js';
import { resolveStageALocationLoreTree } from '../../../../../src/multihog/map-agent-hydration.js';

const SECRET = 'sk-parent-promotion-secret';

function passage(to, detail) {
    return { to, state: 'OPEN', detail };
}

function makeBradysBendTopology(entrance = 'Mingo Lane') {
    return {
        version: 3,
        site: "Brady's Bend, Ohio",
        kind: 'SETTLEMENT',
        threat: 'LOW',
        areas: [
            {
                id: 'mingo-lane',
                name: entrance,
                knowledge: 'VISITED',
                geometry: ['Wet brick alley behind the Vann Street Exchange running toward the flood wall.'],
                connections: [
                    passage('vann-street', 'Narrow gravel cutoff onto Vann Street.'),
                    passage('flood-wall', 'Sloped runoff culvert beside the river levee.'),
                    passage('tuleys-bottom', 'Muddy bottomland track south of town.'),
                ],
            },
            {
                id: 'vann-street',
                name: 'Vann Street',
                knowledge: 'UNREVEALED',
                geometry: ['One-block strip of storefronts facing the brick courthouse.'],
                connections: [passage('mingo-lane', 'Narrow gravel cutoff beside the exchange.')],
            },
            {
                id: 'flood-wall',
                name: 'WPA Flood Wall',
                knowledge: 'UNREVEALED',
                geometry: ['1930s concrete levee overlooking the swelling Muskingum River.'],
                connections: [passage('mingo-lane', 'Sloped runoff culvert.')],
            },
            {
                id: 'tuleys-bottom',
                name: "Tuley's Bottom",
                knowledge: 'UNREVEALED',
                geometry: ['Low river flats bordered by dark scrub and slag heaps.'],
                connections: [passage('mingo-lane', 'Muddy bottomland track south of town.')],
            },
        ],
    };
}

function blob(request) {
    return (request.messages || []).map(message => String(message.content || '')).join('\n');
}

describe('Map Agent enclosing-parent resolution and parent promotion', () => {
    let directories;
    let app;
    let chats;
    let lore;
    let multihog;
    let chat;
    let profile;
    let turnSeq = 0;

    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(directories.root);
    }

    function close() {
        multihog?.close(); multihog = null;
        chats?.close(); chats = null;
        lore?.close(); lore = null;
        app?.close(); app = null;
    }

    function readSecret(_dirs, key) {
        return key === 'api_key_openrouter' ? SECRET : '';
    }

    function commit(component, operations, mutationId) {
        const current = multihog.getComponent('campaign', chat.chatId, component);
        return multihog.commitComponent({
            scope: 'campaign',
            scopeId: chat.chatId,
            component,
            expectedRevision: current.revision,
            mutationId,
            operations,
        });
    }

    function commitLore(operations, mutationId) {
        const scope = lore.getScopeState(chat.chatId);
        return lore.commitEntries({
            scopeId: chat.chatId,
            mutationId,
            operations,
            expectedScopeRevision: scope.revision,
        });
    }

    function seedBradysBendLorebook({ mapped = false } = {}) {
        const parentOp = {
            op: 'create',
            book: 'Locations',
            category: 'LOC',
            label: "Brady's Bend, Ohio",
            keys: ["Brady's Bend", "Brady's Bend, Ohio", 'Muskingum River', 'Alder County', 'river town'],
            content: 'A town of 4,100 strung along the inside curve of the Muskingum River in Alder County, southeastern Ohio, where Vann Street runs one long block of storefronts.',
            ...(mapped ? {
                map: {
                    document: {
                        ...makeBradysBendTopology('Mingo Lane'),
                        assets: [
                            {
                                id: 'cold-glass-bar',
                                kind: 'BUILDING',
                                name: 'The Cold Glass',
                                location: 'vann-street',
                                state: 'ACTIVE',
                                knowledge: 'KNOWN',
                                notEntered: true,
                                detail: 'Dim riverside taproom near the flood wall.',
                            },
                        ],
                    },
                    operationIds: ['seed-bradys-bend'],
                },
            } : {}),
        };
        const res = commitLore([
            parentOp,
            {
                op: 'create',
                book: 'Locations',
                category: 'LOC',
                label: 'The Cold Glass',
                parentId: '$created:0',
                keys: ['Cold Glass'],
                content: 'Corner bar near the old glassworks.',
            },
            {
                op: 'create',
                book: 'Locations',
                category: 'LOC',
                label: 'The Vann Street Central Office',
                parentId: '$created:0',
                keys: ['Central Office', 'Vann Street Exchange'],
                content: 'Brick telephone exchange building facing Vann Street.',
            },
            {
                op: 'create',
                book: 'Locations',
                category: 'LOC',
                label: "Tuley's Bottom",
                parentId: '$created:0',
                keys: ['Bottom'],
                content: 'Flood-prone bottoms south of the levee.',
            },
        ], 'seed-bradys-bend-lore');
        return {
            parentId: res.created[0].id,
            coldGlassId: res.created[1].id,
            centralOfficeId: res.created[2].id,
            tuleysBottomId: res.created[3].id,
        };
    }

    function runTurn(userMes, provider) {
        turnSeq += 1;
        const identity = chats.getLoadIdentity(chat.chatId);
        const queued = chats.queueGeneration({
            chatId: chat.chatId,
            expectedRevision: identity.revision,
            loadToken: identity.loadToken,
            mutationId: `turn-${turnSeq}`,
            userMessage: { name: 'Player', is_user: true, mes: userMes },
            profileId: profile.id,
        });
        const coordinator = new GenerationCoordinator(multihog, {
            chats, lore, directories, readSecret, provider,
        });
        return { queued, done: coordinator.waitForIdle() };
    }

    beforeEach(() => {
        turnSeq = 0;
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'map-parent-promo-'));
        directories = {
            root,
            chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'),
            worlds: path.join(root, 'worlds'),
        };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({
            kind: 'character',
            ownerKey: 'nico',
            name: "Brady's Bend Campaign",
            messages: [],
            mutationId: 'create-chat',
        });
        fs.writeFileSync(path.join(directories.root, 'secrets.json'), JSON.stringify({ api_key_openrouter: SECRET }));
        profile = multihog.saveGenerationProfile({
            name: 'Narrator',
            provider: 'openrouter',
            config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' },
            expectedRevision: 0,
            mutationId: 'create-profile',
        });
        const globalCfg = multihog.getComponent('global', 'current', MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
        multihog.commitComponent({
            scope: 'global',
            scopeId: 'current',
            component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
            expectedRevision: globalCfg.revision,
            mutationId: 'enable-multihog',
            operations: [{ type: 'set', path: 'enabled', value: true }],
        });
        commit(MULTIHOG_COMPONENTS.TRACKER, [
            { type: 'set', path: 'currentMemo', value: '[TIME]\n02:44 AM, 05 Jun 2002\n[/TIME]' },
        ], 'seed-memo');
    });

    afterEach(() => {
        close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    it('resolves unmapped enclosing parent from comma-qualified title/key and walks child LOCs to top-level parent', () => {
        const ids = seedBradysBendLorebook({ mapped: false });
        const catalog = lore.catalog({ scopeId: chat.chatId });

        // 1. Breadcrumb "Brady's Bend, Mingo Lane, Bell Storage Loft" -> matches "Brady's Bend, Ohio" as UNMAPPED.
        const fromLoft = resolveEnclosingLocationParent(
            catalog,
            "Brady's Bend, Mingo Lane, Bell Storage Loft",
            {},
        );
        expect(fromLoft).not.toBeNull();
        expect(fromLoft.enclosingParent.id).toBe(ids.parentId);
        expect(fromLoft.enclosingParent.label).toBe("Brady's Bend, Ohio");
        expect(fromLoft.mapStatus).toBe('UNMAPPED');
        expect(fromLoft.mappedSite).toBeNull();
        expect(fromLoft.currentSubLocation).toBe('Mingo Lane, Bell Storage Loft');
        expect(fromLoft.leafSegment).toBe('Bell Storage Loft');
        expect(fromLoft.childRows.map(r => r.label)).toEqual([
            'The Cold Glass',
            'The Vann Street Central Office',
            "Tuley's Bottom",
        ]);

        // 2. Breadcrumb matching a child entry ("The Cold Glass") walks up parentId to "Brady's Bend, Ohio".
        const fromChildOnly = resolveEnclosingLocationParent(catalog, 'The Cold Glass', {});
        expect(fromChildOnly).not.toBeNull();
        expect(fromChildOnly.walkedUp).toBe(true);
        expect(fromChildOnly.enclosingParent.id).toBe(ids.parentId);
        expect(fromChildOnly.enclosingParent.label).toBe("Brady's Bend, Ohio");
        expect(fromChildOnly.mapStatus).toBe('UNMAPPED');
        expect(fromChildOnly.currentSubLocation).toBe('The Cold Glass');
    });

    it('flags enclosing parent as MAPPED and matches comma-qualified site roots to sub-location breadcrumbs', () => {
        const ids = seedBradysBendLorebook({ mapped: true });
        const catalog = lore.catalog({ scopeId: chat.chatId });
        const maps = lore.listMaps({ scopeId: chat.chatId });

        const resolved = resolveEnclosingLocationParent(
            catalog,
            "Brady's Bend, Mingo Lane, Bell Storage Loft",
            maps,
        );
        expect(resolved.mapStatus).toBe('MAPPED');
        expect(resolved.mappedSite).toMatchObject({
            entryId: ids.parentId,
            siteRoot: "Brady's Bend, Ohio",
            kind: 'SETTLEMENT',
        });

        expect(locationContainsSiteRoot("Brady's Bend, Mingo Lane, Bell Storage Loft", "Brady's Bend, Ohio")).toBe(true);
        expect(pickActiveSiteForLocation(maps, "Brady's Bend, The Cold Glass")?.entryId).toBe(ids.parentId);
    });

    it('surfaces enclosing-parent rubric and UNMAPPED parent ID/title/children in the Map Agent Stage A prompt', () => {
        const ids = seedBradysBendLorebook({ mapped: false });
        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('<enclosing_parent_rubric>');
        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('do NOT return NO_OP');
        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('targetEntryId');

        const locTree = resolveStageALocationLoreTree({
            lore,
            scopeId: chat.chatId,
            currentLocation: "Brady's Bend, Mingo Lane, Bell Storage Loft",
            mappedSites: {},
        });
        const userPrompt = composeMapAgentClassifierUserPrompt({
            playerMessage: 'Go up the alley to the loft door.',
            narratorMessage: 'The loft is one room, forty by twenty, above Mingo Lane.\n\n(Location: Brady\'s Bend, Mingo Lane, Bell Storage Loft)',
            previousFooter: "Brady's Bend, Mingo Lane, Behind the Vann Street Exchange",
            currentFooter: "Brady's Bend, Mingo Lane, Bell Storage Loft",
            locationLoreContext: locTree.formatted,
        });

        expect(userPrompt).toContain('## ENCLOSING PARENT LOCATION');
        expect(userPrompt).toContain(`Parent Entry: Brady's Bend, Ohio (${ids.parentId})`);
        expect(userPrompt).toContain('Map Status: UNMAPPED — NO MAP ATTACHED YET');
        expect(userPrompt).toContain('Current Sub-Location Inside Parent: Mingo Lane, Bell Storage Loft');
        expect(userPrompt).toContain('The Cold Glass');
        expect(userPrompt).toContain('The Vann Street Central Office');
        expect(userPrompt).toContain("Tuley's Bottom");
    });

    it('promotes single-room leaf inside unmapped Brady\'s Bend to CREATE_MAP bound to parent LOC ID, then routes Turn 2 into FILL_BUILDING', async () => {
        const ids = seedBradysBendLorebook({ mapped: false });
        const requests = [];

        // Turn 1: Single-room Bell Storage Loft inside unmapped Brady's Bend, Ohio -> promotes to CREATE_MAP on LOC:1.
        const turn1 = runTurn('Go up the alley to the loft door and unlock Bell Storage Loft.', {
            async *dispatch(request) {
                requests.push(request);
                const text = blob(request);
                if (request.purpose === 'narrator') {
                    yield {
                        type: 'delta',
                        text: "You push into the loft above Mingo Lane. The room is forty by twenty with a folding desk and an old tape drive.\n\n*(Location: Brady's Bend, Mingo Lane, Bell Storage Loft)*",
                    };
                } else if (request.purpose === 'map-updater:classify') {
                    yield {
                        type: 'delta',
                        text: JSON.stringify({
                            action: MAP_AGENT_ACTIONS.CREATE_MAP,
                            site: "Brady's Bend, Ohio",
                            targetEntryId: ids.parentId,
                            parentPromoted: true,
                            kind: 'SETTLEMENT',
                            attachTo: null,
                            include: [],
                            reason: "Bell Storage Loft is a single room inside unmapped settlement Brady's Bend, Ohio.",
                        }),
                    };
                } else if (request.purpose === 'map-architect:brief') {
                    yield {
                        type: 'delta',
                        text: JSON.stringify({
                            entrance: 'Mingo Lane',
                            scale: 'SMALL',
                            threat: 'LOW',
                            prompt: "Map Brady's Bend, Ohio including Mingo Lane, Vann Street, Bell Storage Loft, The Cold Glass, The Vann Street Central Office, and Tuley's Bottom.",
                            brief_description: "A hilly Ohio river town centered on Vann Street beside the Muskingum River.",
                        }),
                    };
                } else if (text.includes('CREATE ONE PRIVATE TOPOLOGY')) {
                    yield { type: 'delta', text: JSON.stringify(makeBradysBendTopology('Mingo Lane')) };
                } else if (text.includes('POPULATE ONE LOCKED PRIVATE MAP')) {
                    yield {
                        type: 'delta',
                        text: JSON.stringify({
                            assets: [
                                {
                                    id: 'bell-storage-loft',
                                    kind: 'BUILDING',
                                    name: 'Bell Storage Loft',
                                    location: 'mingo-lane',
                                    state: 'ACTIVE',
                                    knowledge: 'KNOWN',
                                    detail: 'Single-room loft above Mingo Lane.',
                                    origin: 'INITIAL_MAP',
                                },
                                {
                                    id: 'the-cold-glass',
                                    kind: 'BUILDING',
                                    name: 'The Cold Glass',
                                    location: 'vann-street',
                                    state: 'ACTIVE',
                                    knowledge: 'UNREVEALED',
                                    detail: 'Corner riverside tavern.',
                                    origin: 'INITIAL_MAP',
                                },
                            ].filter(asset => text.includes('"' + asset.location + '"', text.lastIndexOf('Populate only these locations:'))),
                        }),
                    };
                } else {
                    yield { type: 'delta', text: 'NO_CHANGES_DETECTED' };
                }
                yield { type: 'done', finishReason: 'stop' };
            },
        });
        await turn1.done;

        const run1 = multihog.getGenerationRun(turn1.queued.runId);
        const updOut = run1.jobs.find(j => j.kind === 'map-updater').output;
        expect(updOut?.error).toBeUndefined();
        expect(updOut).toMatchObject({
            ok: true,
            changed: true,
            action: MAP_AGENT_ACTIONS.CREATE_MAP,
            siteRoot: "Brady's Bend, Ohio",
        });

        // Map must be attached directly to the existing parent LOC ID with zero orphaned Bell Storage Loft entries!
        const allMaps = lore.listMaps({ scopeId: chat.chatId });
        expect(allMaps).toHaveLength(1);
        expect(allMaps[0].entryId).toBe(ids.parentId);
        expect(allMaps[0].siteRoot).toBe("Brady's Bend, Ohio");
        expect(lore.getMap(ids.parentId)?.document?.areas?.[0]).toMatchObject({
            id: 'mingo-lane',
            knowledge: 'VISITED',
        });
        expect(lore.catalog({ scopeId: chat.chatId }).some(row => row.label === 'Bell Storage Loft')).toBe(false);

        const briefText = blob(requests.find(r => r.purpose === 'map-architect:brief'));
        const topoText = blob(requests.find(r => r.purpose === 'map-architect:topology'));
        expect(briefText).toContain('Omit site and kind');
        expect(briefText).toContain('current district or street as entrance');
        const placementText = blob(requests.find(r => r.purpose === 'map-architect:placement'));
        for (const prompt of [briefText, topoText, placementText]) {
            expect(prompt).not.toMatch(/room 1|notEntered:false/i);
        }
        expect(briefText).toContain('PARENT-PROMOTED SETTLEMENT SEEDING');
        expect(briefText).toContain("Brady's Bend, Ohio");
        expect(briefText).toContain('The Cold Glass');
        expect(briefText).toContain('The Vann Street Central Office');
        expect(briefText).toContain("Tuley's Bottom");
        expect(topoText).toContain('PARENT-PROMOTED SETTLEMENT SEEDING');
        expect(topoText).toContain('Mingo Lane, Bell Storage Loft');

        // Turn 2: Party walks over to another single-room building ("The Cold Glass") -> resolves against newly mapped parent!
        const turn2Requests = [];
        const turn2 = runTurn('Head over to The Cold Glass on Vann Street.', {
            async *dispatch(request) {
                turn2Requests.push(request);
                if (request.purpose === 'narrator') {
                    yield {
                        type: 'delta',
                        text: "You step through the heavy oak door of The Cold Glass and eye the bartender wiping tumblers.\n\n*(Location: Brady's Bend, Vann Street, The Cold Glass)*",
                    };
                } else if (request.purpose === 'map-updater:classify') {
                    yield {
                        type: 'delta',
                        text: JSON.stringify({
                            action: MAP_AGENT_ACTIONS.FILL_BUILDING,
                            site: "Brady's Bend, Ohio",
                            building: 'The Cold Glass',
                            reason: 'Entered unpopulated BUILDING in mapped settlement.',
                        }),
                    };
                } else if (request.purpose === 'map-updater') {
                    yield {
                        type: 'delta',
                        text: JSON.stringify({
                            operation_id: 'cold-glass-entry',
                            operations: [
                                {
                                    op: 'ADD_ASSET',
                                    name: 'Barkeeper Sal',
                                    kind: 'CREATURE',
                                    location: 'the-cold-glass',
                                    state: 'ACTIVE',
                                    knowledge: 'KNOWN',
                                    detail: 'Behind the bar wiping tumblers.',
                                    cause: 'Encountered upon entering The Cold Glass.',
                                },
                                {
                                    op: 'SET_ASSET',
                                    asset_id: 'the-cold-glass',
                                    notEntered: false,
                                    cause: 'Entered The Cold Glass.',
                                },
                            ],
                        }),
                    };
                } else {
                    yield { type: 'delta', text: 'NO_CHANGES_DETECTED' };
                }
                yield { type: 'done', finishReason: 'stop' };
            },
        });
        await turn2.done;

        const run2 = multihog.getGenerationRun(turn2.queued.runId);
        expect(run2.jobs.find(j => j.kind === 'map-updater').output).toMatchObject({
            ok: true,
            changed: true,
            action: MAP_AGENT_ACTIONS.FILL_BUILDING,
            siteRoot: "Brady's Bend, Ohio",
        });
        expect(blob(turn2Requests.find(r => r.purpose === 'map-updater:classify'))).toContain('Map Status: MAPPED');
        const updatedAssets = lore.getMap(ids.parentId).document.assets;
        expect(updatedAssets.find(a => a.id === 'the-cold-glass')?.notEntered).toBe(false);
        expect(updatedAssets.some(a => a.name === 'Barkeeper Sal')).toBe(true);
    });

    it('keeps isolated single-room stop with NO unmapped enclosing parent as NO_OP, and updates inside an already-mapped parent', async () => {
        // Case 1: Isolated highway stop with no Lorebook settlement -> NO_OP, 0 maps created.
        const isolated = runTurn('Stop at the roadside phone booth by Milepost 14.', {
            async *dispatch(request) {
                if (request.purpose === 'narrator') {
                    yield {
                        type: 'delta',
                        text: 'You step into a cramped roadside shack with a payphone.\n\n*(Location: State Route 7, Milepost 14 Shack)*',
                    };
                } else if (request.purpose === 'map-updater:classify') {
                    yield {
                        type: 'delta',
                        text: JSON.stringify({ action: MAP_AGENT_ACTIONS.NO_OP, reason: 'Isolated single-room stop with no parent settlement.' }),
                    };
                } else {
                    yield { type: 'delta', text: 'NO_CHANGES_DETECTED' };
                }
                yield { type: 'done', finishReason: 'stop' };
            },
        });
        await isolated.done;
        expect(lore.listMaps({ scopeId: chat.chatId })).toHaveLength(0);
        expect(multihog.getGenerationRun(isolated.queued.runId).jobs.find(j => j.kind === 'map-updater').output).toMatchObject({
            ok: true,
            noop: true,
            action: MAP_AGENT_ACTIONS.NO_OP,
        });

        // Case 2: Single-room stop inside an ALREADY MAPPED parent routes to FILL_BUILDING/UPDATE_EXISTING without recreating the parent.
        const ids = seedBradysBendLorebook({ mapped: true });
        const inMapped = runTurn('Walk into The Cold Glass.', {
            async *dispatch(request) {
                if (request.purpose === 'narrator') {
                    yield {
                        type: 'delta',
                        text: "You enter The Cold Glass along Vann Street.\n\n*(Location: Brady's Bend, Vann Street, The Cold Glass)*",
                    };
                } else if (request.purpose === 'map-updater:classify') {
                    yield {
                        type: 'delta',
                        text: JSON.stringify({
                            action: MAP_AGENT_ACTIONS.FILL_BUILDING,
                            site: "Brady's Bend, Ohio",
                            building: 'The Cold Glass',
                            reason: 'Entered BUILDING inside mapped parent settlement.',
                        }),
                    };
                } else if (request.purpose === 'map-updater') {
                    yield {
                        type: 'delta',
                        text: JSON.stringify({
                            operation_id: 'enter-cold-glass',
                            operations: [
                                { op: 'SET_ASSET', asset_id: 'cold-glass-bar', notEntered: false, cause: 'Entered bar.' },
                            ],
                        }),
                    };
                } else {
                    yield { type: 'delta', text: 'NO_CHANGES_DETECTED' };
                }
                yield { type: 'done', finishReason: 'stop' };
            },
        });
        await inMapped.done;

        expect(lore.listMaps({ scopeId: chat.chatId })).toHaveLength(1);
        expect(lore.getMap(ids.parentId).document.assets.find(a => a.id === 'cold-glass-bar')?.notEntered).toBe(false);
        expect(multihog.getGenerationRun(inMapped.queued.runId).jobs.find(j => j.kind === 'map-updater').output).toMatchObject({
            ok: true,
            changed: true,
            action: MAP_AGENT_ACTIONS.FILL_BUILDING,
        });
    });
});
