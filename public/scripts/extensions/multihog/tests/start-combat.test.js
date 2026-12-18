import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppStateRepository } from '../../../../../src/app-state/repository.js';
import { ChatStateRepository } from '../../../../../src/chat-state/repository.js';
import { LorebookRepository } from '../../../../../src/lorebooks/repository.js';
import { MultihogRepository } from '../../../../../src/multihog/repository.js';
import { GenerationCoordinator } from '../../../../../src/multihog/generation-coordinator.js';
import { executeNarratorJob } from '../../../../../src/multihog/narrator-executor.js';
import { readNarratorToolResults } from '../../../../../src/multihog/narrator-tool-store.js';
import { MULTIHOG_COMPONENTS } from '../../../multihog/schema-registry.js';
import { isCombatMemoActive } from '../../../multihog/combat-state.js';
import {
    buildStartCombatToolDefinition,
    parseParticipantInitiativesFromMemo,
    rollCombatInitiative,
    START_COMBAT_ANTI_STUTTER_DIRECTIVE,
    START_COMBAT_TOOL,
    START_COMBAT_TOOL_NAME,
    validateInitializedCombatBlock,
} from '../../../multihog/combat-tool-contract.js';
import { resolveToolDisplayName } from '../../../multihog/tool-invocation-format.js';
import { describeGenerationActivity, latestRunningActivity } from '../../../multihog/generation-activity.js';
import { clearCombatInitBanner, syncCombatInitBannerFromRun } from '../../../multihog/combat-init-banner.js';
import { RT_PROMPTS } from '../constants.js';

const BASE_MEMO = `[CHARACTER]
Nimue Mortis (Wizard): 24/24 HP
Saves: Fort +2 | Ref +3 | Will +5
Status: Healthy
[/CHARACTER]

[PARTY]
- Sera (Rogue): 20/20 HP
Saves: Fort +2 | Ref +4 | Will +1
Status: Healthy
[/PARTY]`;

const VALID_INIT_RESPONSE = `[COMBAT]
COMBAT ROUND 1
ENEMIES:
Goblin Raider One: 18/18 HP
Att/def: Scimitar (1 attack, +4 / 1d6+2 Slashing) | Ragged Hide (AC: 13)
Saves: Fort +2, Ref +4, Will +1
Abilities: Pack Tactics
Other: Goblin Tier
Status: Healthy
Goblin Raider Two: 18/18 HP
Att/def: Scimitar (1 attack, +4 / 1d6+2 Slashing) | Ragged Hide (AC: 13)
Saves: Fort +2, Ref +4, Will +1
Abilities: Pack Tactics
Other: Goblin Tier
Status: Healthy
Goblin Archer: 14/14 HP
Att/def: Shortbow (1 attack, +4 / 1d6 Piercing) | Shortsword (1 attack, +2 / 1d4+1 Piercing) | Ragged Hide (AC: 12)
Saves: Fort +1, Ref +5, Will +2
Abilities: Keen Shot
Other: Goblin Tier
Status: Healthy
NON-PARTY ALLIES:
Sergeant Vey: 26/26 HP
Att/def: Halberd (1 attack, +5 / 1d10+3 Slashing) | Chainmail (AC: 16)
Saves: Fort +4, Ref +2, Will +2
Abilities: Brace
Other: Bridge Guard
Status: Healthy
[/COMBAT]`;

describe('start_combat contract and validation', () => {
    it('gates tool availability on enabled, paused, combat module, and combatActive state', () => {
        expect(buildStartCombatToolDefinition({ enabled: true, modules: { combat: true }, currentMemo: BASE_MEMO }))
            .toBe(START_COMBAT_TOOL);
        expect(buildStartCombatToolDefinition({
            enabled: true,
            modules: { combat: true },
            currentMemo: `${BASE_MEMO}\n\n[COMBAT]\nEND_COMBAT\n[/COMBAT]`,
        })).toBe(START_COMBAT_TOOL);
        expect(buildStartCombatToolDefinition({
            enabled: true,
            modules: { combat: true },
            currentMemo: `${BASE_MEMO}\n\n[COMBAT]\nCOMBAT ROUND 1\nENEMIES:\nOgre: 40/40 HP\n[/COMBAT]`,
        })).toBeNull();
        expect(buildStartCombatToolDefinition({ enabled: false, currentMemo: BASE_MEMO })).toBeNull();
        expect(buildStartCombatToolDefinition({ enabled: true, paused: true, currentMemo: BASE_MEMO })).toBeNull();
        expect(buildStartCombatToolDefinition({ enabled: true, modules: { combat: false }, currentMemo: BASE_MEMO })).toBeNull();
    });

    it('rejects bundled enemies, info: each lines, flat spell lists, and missing Ref saves', () => {
        const bundled = validateInitializedCombatBlock(`[COMBAT]
COMBAT ROUND 1
ENEMIES:
Goblin Raiders Three–Six (4): 18/18 HP
Info: each
Att/def: Scimitar (1 attack, +4 / 1d6+2 Slashing) | Ragged Hide (AC: 13)
Saves: Fort +2, Ref +4, Will +1
Status: Healthy
[/COMBAT]`);
        expect(bundled.ok).toBe(false);
        expect(bundled.error).toMatch(/Bundled/i);

        const eachLine = validateInitializedCombatBlock(`[COMBAT]
COMBAT ROUND 1
ENEMIES:
Goblin Raider: 18/18 HP
Info: each
Att/def: Scimitar (1 attack, +4 / 1d6+2 Slashing) | Ragged Hide (AC: 13)
Saves: Fort +2, Ref +4, Will +1
Status: Healthy
[/COMBAT]`);
        expect(eachLine.ok).toBe(false);
        expect(eachLine.error).toMatch(/each/i);

        const flatSpells = validateInitializedCombatBlock(`[COMBAT]
COMBAT ROUND 1
ENEMIES:
Cultist Acolyte: 15/15 HP
Att/def: Spell Atk +4 | Spell DC 14 | Dagger (1 attack, +1 / 1d4-1 Piercing) | Robes (AC: 11)
Saves: Fort +1, Ref +2, Will +3
Spells: Fire Bolt, Magic Missile, Shield
Status: Healthy
[/COMBAT]`);
        expect(flatSpells.ok).toBe(false);
        expect(flatSpells.error).toMatch(/unstructured Spells/i);

        const missingRef = validateInitializedCombatBlock(`[COMBAT]
COMBAT ROUND 1
ENEMIES:
Bandit: 18/18 HP
Att/def: Longsword (1 attack, +5 / 1d8+2 Slashing) | Scale Mail (AC: 15)
Saves: Fort +4, Will +1
Status: Healthy
[/COMBAT]`);
        expect(missingRef.ok).toBe(false);
        expect(missingRef.error).toMatch(/Ref/i);
    });

    it('rolls deterministic 1d20 + Ref initiative and groups identical numbered grunts in the turn bar', () => {
        const validated = validateInitializedCombatBlock(VALID_INIT_RESPONSE, { partyNames: ['Nimue Mortis', 'Sera'] });
        expect(validated.ok).toBe(true);
        const participants = parseParticipantInitiativesFromMemo(BASE_MEMO);
        expect(participants.all).toEqual([
            { name: 'Nimue Mortis', mod: 3, role: 'player' },
            { name: 'Sera', mod: 4, role: 'party' },
        ]);

        const rolls = [10, 15, 18, 6, 8];
        let idx = 0;
        const { orderLine, entries } = rollCombatInitiative(validated.entities, participants.all, {
            rollDie: () => rolls[idx++],
        });
        expect(idx).toBe(5);
        expect(orderLine).toBe(
            'Initiative/Turn Order: Goblin Raiders (22) -> Sera (19) -> Nimue Mortis (13) -> Goblin Archer (11) -> Sergeant Vey (10)',
        );
        expect(entries.find(e => e.label === 'Goblin Raiders').members).toEqual(['Goblin Raider One', 'Goblin Raider Two']);
        expect(resolveToolDisplayName(START_COMBAT_TOOL_NAME)).toBe('Start Combat');
    });

    it('directs the Narrator to invoke start_combat in all shipped <combat_start> prompts', () => {
        const sources = [
            RT_PROMPTS['sysprompt.txt'],
            RT_PROMPTS['sysprompt_legacy.txt'],
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];
        for (const source of sources) {
            expect(source).toContain('`start_combat`');
            expect(source).toContain('do NOT invent enemy HP, AC, saves, spells, or initiative rolls inline');
            expect(source).not.toContain('Declare all previously-unknown NPC stats');
        }
    });
});

describe('start_combat end-to-end Narrator execution', () => {
    let root;
    let directories;
    let app;
    let chats;
    let lore;
    let repository;
    let chat;
    let narratorProfile;
    let trackerProfile;

    function open() {
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root);
        chats = new ChatStateRepository(directories, { importExisting: false });
        repository = new MultihogRepository(root);
    }

    function close() {
        repository.close();
        chats.close();
        lore.close();
        app.close();
    }

    function setTrackerMemo(memo) {
        const current = repository.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        repository.commitComponent({
            scope: 'campaign',
            scopeId: chat.chatId,
            component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: current.revision,
            mutationId: crypto.randomUUID(),
            operations: [{ type: 'set', path: 'currentMemo', value: memo }],
        });
    }

    function queueTurn(text = 'We step onto the bridge.') {
        const currentChat = chats.getLoadIdentity(chat.chatId);
        const queued = chats.queueGeneration({
            chatId: chat.chatId,
            expectedRevision: currentChat.revision,
            loadToken: currentChat.loadToken,
            mutationId: crypto.randomUUID(),
            userMessage: { is_user: true, mes: text },
            profileId: narratorProfile.id,
            agentProfileIds: { 'state-tracker': trackerProfile.id },
        });
        new GenerationCoordinator(repository).runOnce();
        const job = repository.claimNextJob({ kinds: ['narrator'] });
        return { queued, job };
    }

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-combat-'));
        directories = {
            root,
            chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'),
            worlds: path.join(root, 'worlds'),
        };
        for (const dir of Object.values(directories)) fs.mkdirSync(dir, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Bridge Ambush', mutationId: 'create', messages: [] });
        trackerProfile = repository.saveGenerationProfile({
            name: 'Fast Tracker',
            provider: 'openrouter',
            config: { model: 'fast/tracker-model' },
            secretRefs: { apiKey: 'api_key_openrouter' },
            expectedRevision: 0,
            mutationId: 'tracker-profile',
        });
        narratorProfile = repository.saveGenerationProfile({
            name: 'Narrator',
            provider: 'openrouter',
            config: { model: 'narrator/model' },
            secretRefs: { apiKey: 'api_key_openrouter' },
            expectedRevision: 0,
            mutationId: 'narrator-profile',
        });
        setTrackerMemo(BASE_MEMO);
    });

    afterEach(() => {
        close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('initializes Round 1 via the fast profile, commits SQLite state, unmounts start_combat, and returns the anti-stutter result', async () => {
        const { queued, job } = queueTurn();
        const requests = [];
        const provider = {
            async *dispatch(request) {
                requests.push(request);
                if (request.purpose === 'combat-initializer') {
                    yield { type: 'delta', text: VALID_INIT_RESPONSE };
                    yield { type: 'done' };
                    return;
                }
                const narratorRound = requests.filter(r => r.purpose === 'narrator').length;
                if (narratorRound === 1) {
                    yield {
                        type: 'tool_call',
                        id: 'sc-1',
                        name: START_COMBAT_TOOL_NAME,
                        arguments: JSON.stringify({
                            enemies: ['2 Goblin Raiders', '1 Goblin Archer'],
                            allies: ['Sergeant Vey'],
                            context: 'Goblin ambush on the stone bridge; Goblin Tier foes.',
                        }),
                    };
                    yield { type: 'done' };
                } else {
                    yield { type: 'delta', text: 'The raiders charge across the stones!' };
                    yield { type: 'done' };
                }
            },
        };

        const rolls = [10, 15, 18, 6, 8];
        let rollIdx = 0;
        await executeNarratorJob({
            repository,
            chats,
            lore,
            job,
            directories,
            provider,
            readSecret: () => 'fixture-key',
            testHooks: { rollInitiativeDie: () => rolls[rollIdx++] },
        });

        const narratorRequests = requests.filter(r => r.purpose === 'narrator');
        const initRequests = requests.filter(r => r.purpose === 'combat-initializer');
        expect(narratorRequests).toHaveLength(2);
        expect(initRequests).toHaveLength(1);
        expect(initRequests[0].profile.config.model).toBe('fast/tracker-model');
        expect(narratorRequests[0].tools.map(t => t.function.name)).toContain(START_COMBAT_TOOL_NAME);
        expect(narratorRequests[1].tools.map(t => t.function.name)).not.toContain(START_COMBAT_TOOL_NAME);

        const toolMessage = narratorRequests[1].messages.find(m => m.role === 'tool');
        expect(toolMessage.content).toContain('[COMBAT]');
        expect(toolMessage.content).toContain('COMBAT ROUND 1');
        expect(toolMessage.content).toContain('Initiative/Turn Order: Goblin Raiders (22) -> Sera (19) -> Nimue Mortis (13) -> Goblin Archer (11) -> Sergeant Vey (10)');
        expect(toolMessage.content).toContain('Goblin Raider One: 18/18 HP');
        expect(toolMessage.content).toContain('Goblin Raider Two: 18/18 HP');
        expect(toolMessage.content).toContain(START_COMBAT_ANTI_STUTTER_DIRECTIVE);

        const tracker = repository.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value;
        expect(isCombatMemoActive(tracker.currentMemo)).toBe(true);
        expect(tracker.currentMemo).toContain('COMBAT ROUND 1');
        expect(tracker.currentMemo).toContain('Goblin Raider One: 18/18 HP');
        expect(tracker.currentMemo).toContain('Goblin Raider Two: 18/18 HP');
        expect(tracker.currentMemo).toContain('NON-PARTY ALLIES:\nSergeant Vey: 26/26 HP');

        const events = repository.database.prepare(
            "SELECT event_type, payload_json FROM multihog_lifecycle_events WHERE chat_id = ? AND event_type = 'campaign:changed'",
        ).all(chat.chatId);
        expect(events.length).toBeGreaterThanOrEqual(1);
        const activityStages = repository.database.prepare(
            "SELECT payload_json FROM multihog_lifecycle_events WHERE chat_id = ? AND generation_id = ? AND event_type = 'generation:activity' ORDER BY sequence",
        ).all(chat.chatId, queued.runId).map(row => JSON.parse(row.payload_json));
        expect(activityStages.filter(a => a.source === 'combat-initializer').map(a => a.stage))
            .toEqual(['tool-start', 'combat-init', 'tool-finished']);
        expect(readNarratorToolResults(repository.database, queued.runId)).toHaveLength(1);
        expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('The raiders charge across the stones!');
    });

    it('retries once on bundled Initializer output and recovers when retry is valid', async () => {
        const { queued, job } = queueTurn();
        const requests = [];
        let initAttempt = 0;
        const provider = {
            async *dispatch(request) {
                requests.push(request);
                if (request.purpose === 'combat-initializer') {
                    initAttempt++;
                    yield {
                        type: 'delta',
                        text: initAttempt === 1
                            ? `[COMBAT]\nCOMBAT ROUND 1\nENEMIES:\nGoblin Raiders (2): 18/18 HP\nInfo: each\nAtt/def: Scimitar (1 attack, +4 / 1d6+2 Slashing) | Ragged Hide (AC: 13)\nSaves: Fort +2, Ref +4, Will +1\nStatus: Healthy\n[/COMBAT]`
                            : VALID_INIT_RESPONSE,
                    };
                    yield { type: 'done' };
                    return;
                }
                const narratorRound = requests.filter(r => r.purpose === 'narrator').length;
                if (narratorRound === 1) {
                    yield {
                        type: 'tool_call',
                        id: 'sc-retry',
                        name: START_COMBAT_TOOL_NAME,
                        arguments: JSON.stringify({ enemies: ['2 Goblin Raiders', '1 Goblin Archer'], context: 'Ambush.' }),
                    };
                    yield { type: 'done' };
                } else {
                    yield { type: 'delta', text: 'Steel flashes in the torchlight.' };
                    yield { type: 'done' };
                }
            },
        };

        await executeNarratorJob({
            repository,
            chats,
            lore,
            job,
            directories,
            provider,
            readSecret: () => 'fixture-key',
            testHooks: { rollInitiativeDie: () => 12 },
        });

        expect(initAttempt).toBe(2);
        const tracker = repository.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value;
        expect(isCombatMemoActive(tracker.currentMemo)).toBe(true);
        const activityStages = repository.database.prepare(
            "SELECT payload_json FROM multihog_lifecycle_events WHERE chat_id = ? AND generation_id = ? AND event_type = 'generation:activity' ORDER BY sequence",
        ).all(chat.chatId, queued.runId).map(row => JSON.parse(row.payload_json));
        expect(activityStages.filter(a => a.source === 'combat-initializer').map(a => a.stage))
            .toEqual(['tool-start', 'combat-init', 'combat-init-retry', 'tool-finished']);
    });

    it('fails safely without activating combat or mutating tracker state when Initializer remains malformed', async () => {
        const beforeTracker = repository.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        const beforeEvents = repository.database.prepare(
            "SELECT count(*) AS count FROM multihog_lifecycle_events WHERE chat_id = ? AND event_type = 'campaign:changed'",
        ).get(chat.chatId).count;
        const { queued, job } = queueTurn();
        let initCalls = 0;
        const requests = [];
        const provider = {
            async *dispatch(request) {
                requests.push(request);
                if (request.purpose === 'combat-initializer') {
                    initCalls++;
                    yield { type: 'delta', text: '[COMBAT]\nCOMBAT ROUND 1\nENEMIES:\nGoblins (x4): 18/18 HP\n[/COMBAT]' };
                    yield { type: 'done' };
                    return;
                }
                const narratorRound = requests.filter(r => r.purpose === 'narrator').length;
                if (narratorRound === 1) {
                    yield {
                        type: 'tool_call',
                        id: 'sc-fail',
                        name: START_COMBAT_TOOL_NAME,
                        arguments: JSON.stringify({ enemies: ['4 Goblins'], context: 'Ambush.' }),
                    };
                    yield { type: 'done' };
                } else {
                    yield { type: 'delta', text: 'Shadows stir beyond the firelight.' };
                    yield { type: 'done' };
                }
            },
        };

        await executeNarratorJob({
            repository,
            chats,
            lore,
            job,
            directories,
            provider,
            readSecret: () => 'fixture-key',
        });

        expect(initCalls).toBe(2);
        const afterTracker = repository.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        expect(afterTracker.revision).toBe(beforeTracker.revision);
        expect(afterTracker.value.currentMemo).toBe(BASE_MEMO);
        expect(isCombatMemoActive(afterTracker.value.currentMemo)).toBe(false);
        const afterEvents = repository.database.prepare(
            "SELECT count(*) AS count FROM multihog_lifecycle_events WHERE chat_id = ? AND event_type = 'campaign:changed'",
        ).get(chat.chatId).count;
        expect(afterEvents).toBe(beforeEvents);
        const narratorRequests = requests.filter(r => r.purpose === 'narrator');
        expect(narratorRequests[1].messages.find(m => m.role === 'tool').content).toContain('Combat initialization failed:');
        const activityStages = repository.database.prepare(
            "SELECT payload_json FROM multihog_lifecycle_events WHERE chat_id = ? AND generation_id = ? AND event_type = 'generation:activity' ORDER BY sequence",
        ).all(chat.chatId, queued.runId).map(row => JSON.parse(row.payload_json));
        expect(activityStages.filter(a => a.source === 'combat-initializer').map(a => a.stage))
            .toEqual(['tool-start', 'combat-init', 'combat-init-retry', 'tool-failed']);
    });

    it('omits start_combat when combat is already active and fails closed if called anyway', async () => {
        setTrackerMemo(`${BASE_MEMO}\n\n[COMBAT]\nCOMBAT ROUND 1\nENEMIES:\nOgre: 40/40 HP\n[/COMBAT]`);
        const { queued, job } = queueTurn('I swing at the ogre.');
        const snapshot = repository.getGenerationRun(queued.runId).promptSnapshot;
        expect(snapshot.startCombatTool).toBeUndefined();

        const requests = [];
        const provider = {
            async *dispatch(request) {
                requests.push(request);
                yield {
                    type: 'tool_call',
                    id: 'sc-illegal',
                    name: START_COMBAT_TOOL_NAME,
                    arguments: JSON.stringify({ enemies: ['Ogre'], context: 'Already fighting.' }),
                };
                yield { type: 'done' };
            },
        };

        await expect(executeNarratorJob({
            repository,
            chats,
            lore,
            job,
            directories,
            provider,
            readSecret: () => 'fixture-key',
        })).rejects.toMatchObject({ code: 'START_COMBAT_TOOL_UNAVAILABLE' });
        expect(requests[0].tools.map(t => t.function.name)).not.toContain(START_COMBAT_TOOL_NAME);
        expect(readNarratorToolResults(repository.database, queued.runId)).toEqual([]);
    });
});

function createBannerDomHarness() {
    let rootRef = null;
    const createNode = (tagName = 'div') => {
        const attributes = new Map();
        const children = [];
        const node = {
            nodeType: 1,
            tagName: tagName.toUpperCase(),
            get ownerDocument() { return rootRef; },
            id: '',
            className: '',
            textContent: '',
            parentElement: null,
            children,
            setAttribute(name, value) { attributes.set(name, String(value)); },
            getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
            append(...items) {
                for (const item of items) {
                    if (item.parentElement) item.remove?.();
                    item.parentElement = node;
                    children.push(item);
                }
            },
            appendChild(item) {
                node.append(item);
                return item;
            },
            insertBefore(item, ref) {
                if (item.parentElement) item.remove?.();
                const idx = children.indexOf(ref);
                item.parentElement = node;
                if (idx >= 0) children.splice(idx, 0, item);
                else children.push(item);
                return item;
            },
            remove() {
                if (!node.parentElement) return;
                const siblings = node.parentElement.children;
                const idx = siblings.indexOf(node);
                if (idx >= 0) siblings.splice(idx, 1);
                node.parentElement = null;
            },
            querySelector(selector) {
                const match = (candidate) => {
                    if (selector.startsWith('#')) return candidate.id === selector.slice(1);
                    if (selector.startsWith('.')) {
                        return String(candidate.className || '').split(/\s+/).includes(selector.slice(1));
                    }
                    return candidate.tagName === selector.toUpperCase();
                };
                for (const child of children) {
                    if (match(child)) return child;
                    const nested = child.querySelector(selector);
                    if (nested) return nested;
                }
                return null;
            },
        };
        return node;
    };
    const body = createNode('body');
    const container = createNode('div');
    const sendForm = createNode('form');
    sendForm.id = 'send_form';
    container.append(sendForm);
    body.append(container);
    rootRef = {
        body,
        createElement: tag => createNode(tag),
        querySelector: selector => body.querySelector(selector),
    };
    return { doc: rootRef, container, sendForm };
}

describe('combat-init banner and generation-activity', () => {
    it('describes combat-initializer stages and extracts latest running activity', () => {
        expect(describeGenerationActivity({ source: 'combat-initializer', stage: 'combat-init' })).toEqual({
            source: 'combat-initializer',
            label: 'Combat Initializer',
            terminalSource: null,
            type: 'progress',
            content: 'Generating combat stats and rolling initiative…',
        });
        expect(describeGenerationActivity({ source: 'combat-initializer', stage: 'combat-init-retry' })?.content)
            .toBe('Validating and retrying combat stat blocks…');
        expect(latestRunningActivity({
            jobs: [{ id: 'j1', status: 'running', attempts: 0 }],
            activity: [{ jobId: 'j1', attempt: 0, source: 'combat-initializer', stage: 'combat-init' }],
        })?.stage ?? latestRunningActivity({
            jobs: [{ id: 'j1', status: 'running', attempts: 0 }],
            activity: [{ jobId: 'j1', attempt: 0, source: 'combat-initializer', stage: 'combat-init' }],
        })?.type).toBe('progress');
    });

    it('renders above #send_form during combat initialization, updates on retry, ignores other chats, and clears on finish/terminal', () => {
        const { doc, container, sendForm } = createBannerDomHarness();
        const activeChatId = 'chat-active';
        const makeRun = (overrides = {}) => ({
            id: 'run-1',
            chatId: activeChatId,
            status: 'running',
            jobs: [{ id: 'job-1', kind: 'narrator', status: 'running', attempts: 1 }],
            activity: [{ sequence: 1, jobId: 'job-1', attempt: 1, source: 'combat-initializer', stage: 'tool-start' }],
            ...overrides,
        });

        const banner = syncCombatInitBannerFromRun(makeRun(), doc, { getActiveChatId: () => activeChatId });
        expect(banner).not.toBeNull();
        expect(banner.id).toBe('rt-combat-init-banner');
        expect(banner.getAttribute('role')).toBe('status');
        expect(banner.getAttribute('aria-busy')).toBe('true');
        expect(container.children.indexOf(banner)).toBe(0);
        expect(container.children.indexOf(sendForm)).toBe(1);
        expect(banner.querySelector('.rt-combat-init-spinner')).not.toBeNull();
        expect(banner.querySelector('.rt-combat-init-text')?.textContent)
            .toBe('⚔ Combat Initializing — Generating combat stats and rolling initiative…');

        // Background chat run must neither replace nor clear the active chat's banner.
        expect(syncCombatInitBannerFromRun(makeRun({ chatId: 'chat-other', status: 'finalized' }), doc, {
            getActiveChatId: () => activeChatId,
        })).toBeNull();
        expect(doc.querySelector('#rt-combat-init-banner')).toBe(banner);

        // Retry stage updates text on the same banner element.
        const updated = syncCombatInitBannerFromRun(makeRun({
            activity: [
                { sequence: 1, jobId: 'job-1', attempt: 1, source: 'combat-initializer', stage: 'tool-start' },
                { sequence: 2, jobId: 'job-1', attempt: 1, source: 'combat-initializer', stage: 'combat-init-retry' },
            ],
        }), doc, { getActiveChatId: () => activeChatId });
        expect(updated).toBe(banner);
        expect(banner.querySelector('.rt-combat-init-text')?.textContent)
            .toBe('⚔ Combat Initializing — Validating and retrying combat stat blocks…');

        // Finished / failed stages clear the banner.
        expect(syncCombatInitBannerFromRun(makeRun({
            activity: [
                { sequence: 1, jobId: 'job-1', attempt: 1, source: 'combat-initializer', stage: 'tool-finished' },
            ],
        }), doc, { getActiveChatId: () => activeChatId })).toBeNull();
        expect(doc.querySelector('#rt-combat-init-banner')).toBeNull();

        // Re-show then clear on terminal status and tool-failed.
        syncCombatInitBannerFromRun(makeRun(), doc, { getActiveChatId: () => activeChatId });
        expect(doc.querySelector('#rt-combat-init-banner')).not.toBeNull();
        syncCombatInitBannerFromRun(makeRun({ status: 'finalized' }), doc, { getActiveChatId: () => activeChatId });
        expect(doc.querySelector('#rt-combat-init-banner')).toBeNull();

        syncCombatInitBannerFromRun(makeRun(), doc, { getActiveChatId: () => activeChatId });
        syncCombatInitBannerFromRun(makeRun({
            activity: [{ sequence: 3, jobId: 'job-1', attempt: 1, source: 'combat-initializer', stage: 'tool-failed' }],
        }), doc, { getActiveChatId: () => activeChatId });
        expect(doc.querySelector('#rt-combat-init-banner')).toBeNull();

        syncCombatInitBannerFromRun(makeRun(), doc, { getActiveChatId: () => activeChatId });
        clearCombatInitBanner(doc);
        expect(doc.querySelector('#rt-combat-init-banner')).toBeNull();
    });
});
