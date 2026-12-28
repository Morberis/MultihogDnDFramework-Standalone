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
import { attachGameplay, gameplayProvider } from '../src/multihog/gameplay-provider.js';
import { executeLorebookAgentJob } from '../src/multihog/lorebook-agent-executor.js';
import { executeMapUpdaterJob } from '../src/multihog/map-updater-executor.js';
import { listPromptEntries } from '../public/scripts/multihog/prompt-registry.js';
import { MULTIHOG_COMPONENTS } from '../public/scripts/multihog/schema-registry.js';

const SECRET = 'synthetic-gameplay-secret';
const SITE = 'Hall of Bones';

// A deliberately small example plugin. It knows only this fixture's gate and cup.
function selectedProvider() {
    const lore = {
        describe: () => ({ hints: 'Summarize the selected entry.' }),
        async prepare({ commit, schema, readEntry, correct, prepare }) {
            const [item, ...updates] = commit.update;
            const answer = await correct({ code: 'summary_required', path: 'update[0]', action: 'update',
                schema: schema.properties.rewrite.items, current: readEntry(item.id), item });
            if (!answer || answer.item.id !== item.id) return { status: 'rejected' };
            const next = { ...commit, rewrite: [answer.item] };
            if (updates.length) next.update = updates;
            else delete next.update;
            return { status: 'ready', commit: next, prepared: prepare(next) };
        },
    };
    const map = { prepare({ transaction, exactTurn, turn }) {
        const observation = 'The brass cup is now empty.';
        if (!exactTurn || !turn.narratorMessage.split(/^(?:Mira|A stranger):/m)[0].includes(observation)) {
            return { status: 'native' };
        }
        return { status: 'ready', transaction: { ...transaction, operations: [...transaction.operations, {
            op: 'SET_ASSET', asset_id: 'cup', name: 'Empty brass cup', cause: observation, evidence: 'CONFIRMED',
        }] } };
    } };
    return gameplayProvider('example', { version: 1, revision: '1', groups: { lore, map } }, 'b'.repeat(64));
}

function loreCorrectionProvider(proposal, corrective, { repairTerminal = { type: 'done', finishReason: 'tool_calls' } } = {}) {
    const observed = { repairCalls: 0, repairSystems: [], repairBodies: [], mainPrompts: [] };
    const provider = { async *dispatch(input) {
        if (input.tools?.[0]?.function?.name === 'repair_lore_operation') {
            observed.repairCalls++;
            observed.repairSystems.push(input.messages[0].content);
            observed.repairBodies.push(input.messages[1].content);
            yield { type: 'tool_call', name: 'repair_lore_operation', arguments: JSON.stringify(corrective) };
            if (repairTerminal) yield repairTerminal;
            return;
        }
        observed.mainPrompts.push(input.messages[1].content);
        yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify(proposal) };
        yield { type: 'done', finishReason: 'tool_calls' };
    } };
    return { provider, observed };
}

function mapProvider(transaction, calls) {
    return { async *dispatch(input) {
        if (input.purpose === 'map-updater:classify') {
            yield { type: 'delta', text: JSON.stringify({ action: 'UPDATE_EXISTING', site: SITE, reason: 'Review the current hall.' }) };
            return;
        }
        calls.occupancy++;
        if (calls.occupancy > 1) calls.lastPrompt = input.messages.at(-1).content;
        yield { type: 'delta', text: JSON.stringify(transaction) };
    } };
}

describe('pinned gameplay operations in native jobs', () => {
    let directories, app, chats, lore, state, chat;

    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        state = new MultihogRepository(directories.root);
    }

    function close() {
        state?.close(); chats?.close(); lore?.close(); app?.close();
        state = chats = lore = app = null;
    }

    function commit(component, operations, mutationId) {
        const current = state.getComponent('campaign', chat.chatId, component);
        return state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component,
            mutationId, expectedRevision: current.revision, operations });
    }

    function saveProfile() {
        return state.saveGenerationProfile({ name: 'Synthetic helper', provider: 'openrouter',
            config: { model: 'test/model' }, secretRefs: { apiKey: 'api_key_openrouter' },
            mutationId: crypto.randomUUID(), expectedRevision: 0 });
    }

    async function queueLoreJob(selected) {
        const global = state.getComponent('global', 'current', MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
        state.commitComponent({ scope: 'global', scopeId: 'current', component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
            mutationId: 'enable-scheduled-lore', expectedRevision: global.revision,
            operations: [
                { type: 'set', path: 'enabled', value: true },
                { type: 'set', path: 'routerEnabled', value: true },
                { type: 'set', path: 'routerRunEvery', value: 1 },
            ] });
        const profile = saveProfile();
        const coordinator = new GenerationCoordinator(state, { chats, getGameplayProvider: () => selected });
        const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, profileId: profile.id, mutationId: 'queue-lore',
            userMessage: { name: 'Player', is_user: true, mes: 'Ask about the north gate.' } });
        const pre = state.claimNextJob();
        state.completeJob({ jobId: pre.id, leaseToken: pre.leaseToken });
        await coordinator.runOnce();
        const narrator = state.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize-lore', payload: { name: 'Narrator', is_user: false, mes: 'The watch answers clearly.' } });
        state.database.prepare('UPDATE multihog_generation_jobs SET status = \'succeeded\' WHERE run_id = ? AND kind <> \'lorebook-agent\'')
            .run(queued.runId);
        return { queued, job: state.claimNextJob({ kinds: ['lorebook-agent'] }) };
    }

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gameplay-operations-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'synthetic-owner', name: 'Synthetic campaign',
            mutationId: 'create-chat', messages: [] });
        fs.writeFileSync(path.join(directories.root, 'secrets.json'), JSON.stringify({ api_key_openrouter: SECRET }));
    });

    afterEach(() => {
        close();
        if (directories?.root) fs.rmSync(directories.root, { recursive: true, force: true });
    });

    test('native lore preparation refuses a hook that fabricates prepared writes', async () => {
        lore.replaceBook('Campaign_NPCs', { entries: {
            0: { uid: 0, comment: 'Mira', key: ['Mira'], content: 'Keeps the night watch.',
                extensions: { rpgCategory: 'NPC' } },
        } }, { scopeId: chat.chatId });
        const id = lore.catalog({ scopeId: chat.chatId })[0].id;
        const forged = gameplayProvider('synthetic-forged', { version: 1, revision: 'forged-test', groups: { lore: {
            describe: () => null,
            prepare: () => ({ status: 'ready', commit: { update: [{ id, content: 'Changed.' }] },
                prepared: { loreWrite: { operations: [{ op: 'replace', id, content: 'Changed.' }] } } }),
        } } }, 'f'.repeat(64));
        const { job } = await queueLoreJob(forged);
        const provider = { async *dispatch() {
            yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify({ update: [{ id, content: 'Changed.' }] }) };
        } };
        await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, provider,
            directories, readSecret: () => SECRET })).rejects.toThrow('native lore checks rejected');
        expect(lore.readEntries([id])[0].entry.content).toBe('Keeps the night watch.');
        expect(state.getGenerationRun(job.runId).jobs.find(item => item.id === job.id).status).toBe('running');
    });

    describe('optional hooks', () => {
        test('lore correction changes one WI row, preserves record references and writes atomically', async () => {
            const selected = selectedProvider();
            expect(selected?.hooks.lore).toBeDefined();
            lore.replaceBook('Campaign_Lore', { entries: {
                0: { uid: 0, comment: 'Gate status', key: ['gate'],
                    content: 'The north gate opens at dusk after the watch calls.', extensions: { rpgCategory: 'WI' } },
                1: { uid: 1, comment: 'Mira', key: ['Mira'], content: 'Keeps the night watch.',
                    extensions: { rpgCategory: 'NPC' } },
            } }, { scopeId: chat.chatId });
            const catalog = lore.catalog({ scopeId: chat.chatId });
            const wiId = catalog.find(row => row.category === 'WI').id;
            const npcId = catalog.find(row => row.category === 'NPC').id;
            commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG,
                [{ type: 'set', path: 'npcRelationshipBars', value: true }], 'enable-relations');
            const { queued, job } = await queueLoreJob(selected);
            expect(state.getGenerationRun(queued.runId).promptSnapshot.gameplay.groups).toContain('lore');
            const proposal = {
                record: [{ category: 'NPC', label: 'Teren Vale', content: 'A courier from the coast.' }],
                update: [
                    { id: wiId, content: '[Day 1, 10:00 AM] The north gate opened.' },
                    { id: npcId, content: 'Mira keeps the night watch.' },
                ],
                rel: [{ id: '$record:0', field: 'friendship', delta: 2 }],
            };
            const corrective = { action: 'rewrite', item: { id: wiId,
                content: 'The north gate opens at dusk after the watch calls. The courier arrived during the shift.' } };
            const { provider, observed } = loreCorrectionProvider(proposal, corrective);
            state.testHooks.beforeCommit = () => { throw new Error('injected atomic lore write failure'); };
            await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, provider,
                directories, readSecret: () => SECRET })).rejects.toThrow('injected atomic lore write failure');
            expect(lore.readEntries([wiId])[0].entry.content).toBe('The north gate opens at dusk after the watch calls.');
            expect(lore.catalog({ scopeId: chat.chatId }).some(row => row.label === 'Teren Vale')).toBe(false);
            delete state.testHooks.beforeCommit;
            const result = await executeLorebookAgentJob({ repository: state, chats, lore, job, provider,
                directories, readSecret: () => SECRET });
            expect(result.status).toBe('finalized');
            expect(observed.repairCalls).toBe(2);
            const summary = listPromptEntries().find(entry => entry.id === 'lorebook.repairSummary');
            expect(summary?.access).toBe('readonly');
            expect(observed.repairSystems).toEqual([summary.getValue(), summary.getValue()]);
            expect(observed.repairBodies).toHaveLength(2);
            for (const body of observed.repairBodies) {
                expect(body).toContain('"path":"update[0]"');
                expect(body).toContain(wiId);
                expect(body).toContain('The north gate opens at dusk');
                expect(body).not.toContain('Teren Vale');
                expect(body).not.toContain('$record:0');
            }
            expect(observed.mainPrompts[0]).toContain('## LORE OPERATION OPTIONS');
            expect(lore.readEntries([wiId])[0].entry.content).toBe(corrective.item.content);
            expect(lore.readEntries([npcId])[0].entry.content).toContain('Mira keeps the night watch.');
            const created = lore.catalog({ scopeId: chat.chatId }).find(row => row.label === 'Teren Vale');
            expect(created).toBeDefined();
            const completed = state.getGenerationRun(job.runId).jobs.find(item => item.id === job.id);
            expect(completed.output.initializedRelationshipCount).toBe(1);
            close();
            open();
            expect(lore.catalog({ scopeId: chat.chatId }).some(row => row.id === created.id && row.label === 'Teren Vale')).toBe(true);
            expect(state.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER)
                .value.npcRelationshipValues[created.id]).toMatchObject({ friendship: 2 });
        });

        test('a plugin cannot redirect an existing positional record reference', async () => {
            const selected = gameplayProvider('example', { version: 1, revision: '1', groups: {
                lore: { describe: () => null, prepare({ commit, prepare }) {
                    const next = { ...commit, record: [{ ...commit.record[0], label: 'Other guard' }] };
                    return { status: 'ready', commit: next, prepared: prepare(next) };
                } },
            } }, 'b'.repeat(64));
            const { job } = await queueLoreJob(selected);
            const proposal = { record: [{ category: 'NPC', label: 'Courier', content: 'Carries the letter.' }],
                rel: [{ id: '$record:0', field: 'friendship', delta: 2 }] };
            const { provider } = loreCorrectionProvider(proposal);
            await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, provider, directories,
                readSecret: () => SECRET })).rejects.toThrow('A repair changed the target');
            expect(lore.catalog({ scopeId: chat.chatId }).some(row => row.label === 'Other guard')).toBe(false);
        });

        test('a repair cannot point an existing relationship at a different new record', async () => {
            const selected = gameplayProvider('example', { version: 1, revision: '1', groups: {
                lore: { describe: () => null, prepare({ commit, prepare }) {
                    const next = { ...commit, rel: [{ ...commit.rel[0], id: '$record:1' }] };
                    return { status: 'ready', commit: next, prepared: prepare(next) };
                } },
            } }, 'b'.repeat(64));
            commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG,
                [{ type: 'set', path: 'npcRelationshipBars', value: true }], 'enable-relations');
            const { job } = await queueLoreJob(selected);
            const proposal = { record: ['Courier', 'Guard'].map(label => ({ category: 'NPC', label, content: 'A visitor.' })),
                rel: [{ id: '$record:0', field: 'friendship', delta: 2 }] };
            const { provider } = loreCorrectionProvider(proposal);
            await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, provider, directories,
                readSecret: () => SECRET })).rejects.toThrow('A repair changed the target');
            expect(lore.catalog({ scopeId: chat.chatId }).some(row => row.label === 'Courier')).toBe(false);
        });

        for (const [label, action, original, change] of [
            ['parent', 'rename', { id: '1', parentId: '2', label: 'Port' }, { parentId: '3' }],
            ['survivor', 'consolidate', { survivor: '1', targets: ['2'], content: 'One.' }, { survivor: '3' }],
            ['targets', 'consolidate', { survivor: '1', targets: ['2'], content: 'One.' }, { targets: ['3'] }],
        ]) {
            test('a scoped lore correction cannot replace the ' + label, async () => {
                const answers = [];
                const selected = gameplayProvider('example', { version: 1, revision: '1', groups: {
                    lore: { describe: () => null, async prepare({ schema, correct }) {
                        answers.push(await correct({ code: 'shape', action, item: original, schema: schema.properties[action].items }));
                        return { status: 'rejected' };
                    } },
                } }, 'b'.repeat(64));
                const { job } = await queueLoreJob(selected);
                const { provider, observed } = loreCorrectionProvider({ [action]: [original] }, { action, item: { ...original, ...change } });
                await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, provider, directories,
                    readSecret: () => SECRET })).rejects.toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION' });
                expect(observed.repairCalls).toBe(1);
                expect(answers).toEqual([null]);
            });
        }

        for (const [label, repairTerminal] of [
            ['length', { type: 'done', finishReason: 'length' }],
            ['error', { type: 'error', message: 'synthetic repair provider error' }],
            ['EOF without completion', null],
        ]) {
            test('incomplete lore repair cannot commit after ' + label, async () => {
                const selected = selectedProvider();
                lore.replaceBook('Campaign_Lore', { entries: {
                    0: { uid: 0, comment: 'Gate status', key: ['gate'],
                        content: 'The north gate opens at dusk after the watch calls.', extensions: { rpgCategory: 'WI' } },
                } }, { scopeId: chat.chatId });
                const wiId = lore.catalog({ scopeId: chat.chatId })[0].id;
                const { job } = await queueLoreJob(selected);
                const proposal = { update: [{ id: wiId, content: '[Day 1, 10:00 AM] The north gate opened.' }] };
                const corrective = { action: 'rewrite', item: { id: wiId,
                    content: 'The north gate opens at dusk after the watch calls.' } };
                const { provider, observed } = loreCorrectionProvider(proposal, corrective, { repairTerminal });
                await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, provider,
                    directories, readSecret: () => SECRET })).rejects.toThrow();
                expect(observed.repairCalls).toBe(1);
                expect(lore.readEntries([wiId])[0].entry.content).toBe('The north gate opens at dusk after the watch calls.');
            });
        }

        async function seedMap(previousSite) {
            commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, [
                { type: 'set', path: 'routerCampaignPrefix', value: 'Synthetic' },
            ], 'seed-prefix');
            lore.replaceBook('Synthetic_Locations', { entries: {
                ...(previousSite ? { 1: { uid: 1, comment: previousSite, key: [previousSite],
                    content: `[CORE]\nThe old watch post.\n[/CORE]\n[MAP]\n${JSON.stringify({ version: 3, site: previousSite,
                        kind: 'DUNGEON', areas: [{ id: 'hall', name: 'Hall', knowledge: 'VISITED', geometry: ['Old stones.'], connections: [] }],
                        assets: [{ id: 'other', kind: 'OBJECT', name: 'Filled brass cup', state: 'INTACT', knowledge: 'KNOWN',
                            location: 'hall', detail: 'Filled. Silver handle.' }],
                    })}\n[/MAP]`, extensions: { rpgCategory: 'LOC' } } } : {}),
                0: { uid: 0, comment: SITE, key: [SITE],
                    content: `[CORE]\nA bone-lined hall.\n[/CORE]\n[MAP]\n${JSON.stringify({ version: 3, site: SITE,
                        kind: 'DUNGEON', areas: [{ id: 'hall', name: 'Hall', knowledge: 'VISITED', geometry: ['Old stones.'], connections: [] }],
                        assets: [
                            { id: 'mira', kind: 'CREATURE', name: 'Mira', state: 'ACTIVE', knowledge: 'KNOWN', location: 'hall', detail: 'A watchful guard.' },
                            { id: 'cup', kind: 'OBJECT', name: 'Filled brass cup', state: 'INTACT', knowledge: 'KNOWN', location: 'hall', detail: 'Filled. Engraved handle.', owner: 'Pat' },
                        ],
                    }, null, 2)}\n[/MAP]`, extensions: { rpgCategory: 'LOC' } },
            } }, { scopeId: chat.chatId });
            commit(MULTIHOG_COMPONENTS.TRACKER, [{ type: 'set', path: 'currentMemo', value: '[TIME]\nDay 1, 08:00 AM\n[/TIME]' }], 'seed-time');
        }

        async function mapJob(narration, selected) {
            const profile = saveProfile();
            const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision,
                loadToken: chat.loadToken, mutationId: `queue-${crypto.randomUUID()}`, profileId: profile.id,
                userMessage: { name: 'Player', is_user: true, mes: 'Continue.' } });
            const coordinator = new GenerationCoordinator(state, { chats, getGameplayProvider: () => selected });
            const pre = state.claimNextJob();
            state.completeJob({ jobId: pre.id, leaseToken: pre.leaseToken });
            await coordinator.runOnce();
            const narrator = state.claimNextJob({ kinds: ['narrator'] });
            chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
                mutationId: `finalize-${crypto.randomUUID()}`, payload: { name: 'Narrator', is_user: false,
                    mes: `${narration}\n\n(Location: ${SITE})` } });
            state.database.prepare('UPDATE multihog_generation_jobs SET status = \'succeeded\' WHERE run_id = ? AND kind <> \'map-updater\'')
                .run(queued.runId);
            return state.claimNextJob({ kinds: ['map-updater'] });
        }

        async function proposeMapChange(response, override) {
            const selected = gameplayProvider('fixture-map', { version: 1, revision: 'test',
                groups: { map: { prepare: () => response } } }, 'a'.repeat(64));
            attachGameplay(state, chats, () => selected);
            await seedMap();
            const job = await mapJob('The party examines the table.', selected);
            const id = lore.catalog({ scopeId: chat.chatId }).find(row => row.label === SITE).id;
            const before = lore.getMap(id);
            const transaction = { operation_id: 'inspect-table', operations: [{
                op: 'SET_AREA', area_id: 'hall', geometry_append: ['A notched table.'],
                cause: 'The party examines the table.', evidence: 'CONFIRMED',
            }] };
            const calls = { occupancy: 0 };
            await executeMapUpdaterJob({ repository: state, chats, lore, job, provider: mapProvider(override ?? transaction, calls),
                directories, readSecret: () => SECRET });
            const { output } = state.getGenerationRun(job.runId).jobs.find(item => item.id === job.id);
            return { before, after: lore.getMap(id), output, calls };
        }

        for (const [label, response] of [
            ['absent result', null],
            ['unknown status', { status: 'maybe' }],
            ['ready without a replacement', { status: 'ready' }],
            ['missing correction reason', { status: 'needs-correction', diagnostics: [] }],
            ['invalid correction detail', { status: 'needs-correction', diagnostics: [null] }],
        ]) {
            test('invalid map proposal cannot commit for ' + label, async () => {
                const { before, after, output, calls } = await proposeMapChange(response);
                expect(after).toEqual(before);
                expect(output).toMatchObject({ ok: false, changed: false, action: 'ERROR',
                    error: { code: 'GAMEPLAY_PROPOSAL_INVALID' } });
                expect(calls.occupancy).toBe(1);
            });
        }

        test('contradictory no-op requests correction before consulting a map plugin', async () => {
            const { before, after, output, calls } = await proposeMapChange(null, { noop: true, operations: [{ op: 'MOVE_ASSET' }] });
            expect(after).toEqual(before);
            expect(calls.occupancy).toBeGreaterThan(1);
            expect(calls.lastPrompt).toContain('CONFLICTING_NOOP');
            expect(output).toMatchObject({ ok: false, changed: false, error: { code: 'MAP_UPDATER_INVALID_TRANSACTION' } });
        });

        test('an explicit native decline still commits the valid original map proposal', async () => {
            const { before, after, output, calls } = await proposeMapChange({ status: 'native' });
            expect(output).toMatchObject({ ok: true, changed: true });
            expect(after.entryRevision).toBeGreaterThan(before.entryRevision);
            expect(after.document.areas[0].geometry).toContain('A notched table.');
            expect(calls.occupancy).toBe(1);
        });

        for (const [proposal, story, expected] of [
            [{ noop: true }, 'The brass cup is now empty.', 'Empty brass cup'],
            [{ operations: [] }, 'The brass cup is now empty.', 'Empty brass cup'],
            [{ noop: true }, 'Mira: “I pictured this.”\n\nThe brass cup is now empty.\n\nBut it never happened.', 'Filled brass cup'],
            [{ noop: true }, 'A stranger: Suppose so.\n\nThe brass cup is now empty.', 'Filled brass cup'],
            [{ noop: true }, 'The brass cup is now empty.\n\nA stranger: Suppose so.', 'Empty brass cup'],
            [{ noop: true }, 'A stranger: “Suppose so.”\n\nThe brass cup is now empty.', 'Filled brass cup'],
            [{ noop: true }, 'The brass cup is now empty.\n\nMira: “Interesting.”', 'Empty brass cup'],
            [{ noop: true }, 'The hall is quiet.', 'Filled brass cup'],
            [{ noop: true }, 'Mira: I would have liked this.\n\nThe brass cup is now empty.\n\nBut it never happened.', 'Filled brass cup'],
        ]) {
            test('reviews ' + JSON.stringify(proposal) + ' against ' + story, async () => {
                const selected = selectedProvider();
                attachGameplay(state, chats, () => selected);
                await seedMap();
                const job = await mapJob(story, selected);
                const calls = { occupancy: 0 };
                await executeMapUpdaterJob({ repository: state, chats, lore, job, provider: mapProvider(proposal, calls),
                    directories, readSecret: () => SECRET });
                close();
                open();
                expect(calls.occupancy).toBe(1);
                const site = lore.catalog({ scopeId: chat.chatId }).find(row => row.label === SITE);
                const cup = lore.getMap(site.id).document.assets.find(asset => asset.id === 'cup');
                expect(cup.name).toBe(expected);
                expect(cup.owner).toBe('Pat');
            });
        }

        test('arrival observation changes only the destination cup after reopening both sites', async () => {
            const selected = selectedProvider();
            attachGameplay(state, chats, () => selected);
            const previous = 'Old Watch Post';
            await seedMap(previous);
            commit(MULTIHOG_COMPONENTS.MAP, [{ type: 'set', path: 'mapUpdaterLastSiteRoot', value: previous }], 'previous-site');
            const job = await mapJob('You arrive at the Hall of Bones. The brass cup is now empty.', selected);
            const transaction = { operation_id: 'inspect-both', operations: [{
                op: 'SET_AREA', area_id: 'hall', geometry_append: ['A notched table.'],
                cause: 'The party examines the table.', evidence: 'CONFIRMED',
            }] };
            const calls = { occupancy: 0 };
            await executeMapUpdaterJob({ repository: state, chats, lore, job, provider: mapProvider(transaction, calls),
                directories, readSecret: () => SECRET });
            close();
            open();
            expect(calls.occupancy).toBe(2);
            const sites = lore.catalog({ scopeId: chat.chatId });
            const assets = site => lore.getMap(sites.find(row => row.label === site).id).document.assets;
            expect(assets(SITE).find(a => a.id === 'cup').name).toBe('Empty brass cup');
            expect(assets(previous).find(a => a.id === 'other').name).toBe('Filled brass cup');
        });

        test('map pass reconciles the exact assistant condition through native projection and atomic job completion', async () => {
            const selected = selectedProvider();
            expect(selected?.hooks.map).toBeDefined();
            attachGameplay(state, chats, () => selected);
            await seedMap();
            const job = await mapJob('The brass cup is now empty.', selected);
            const transaction = { operation_id: 'synthetic-condition-1', operations: [{
                op: 'SET_AREA', area_id: 'hall', geometry_append: ['The party sees the cup on the table.'],
                cause: 'The party examines the table.', evidence: 'CONFIRMED',
            }] };
            const calls = { occupancy: 0 };
            const provider = mapProvider(transaction, calls);
            const result = await executeMapUpdaterJob({ repository: state, chats, lore, job, provider,
                directories, readSecret: () => SECRET });
            expect(result.status).toBe('finalized');
            const completed = state.getGenerationRun(job.runId).jobs.find(item => item.id === job.id);
            expect(completed.output).toMatchObject({ ok: true, changed: true, action: 'UPDATE_EXISTING' });
            const cup = lore.getMap(lore.catalog({ scopeId: chat.chatId }).find(row => row.label === SITE).id)
                .document.assets.find(asset => asset.id === 'cup');
            expect(cup.name).toBe('Empty brass cup');
            expect(cup.owner).toBe('Pat');
            expect(cup.detail).toContain('Engraved handle.');
        });

    });
});
