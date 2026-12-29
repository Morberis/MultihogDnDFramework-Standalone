import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { projectGameplayPrompt } from '../src/multihog/gameplay-turn.js';
import { attachGameplay, gameplayProvider } from '../src/multihog/gameplay-provider.js';
import { sceneChoiceFacts } from '../public/scripts/multihog/prompt-snapshot.js';
import { readPromptInspection } from '../src/multihog/prompt-inspection.js';
import { createGameplayNpcScenePlan } from '../src/multihog/npc-scene-gameplay.js';
import { executeNarratorJob } from '../src/multihog/narrator-executor.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { readNarratorToolResults } from '../src/multihog/narrator-tool-store.js';

let directories, chats, lore, repository, app, chat, profile;
const literal = Array.from({ length: 5 }, (_, i) => '<choices>Literal example ' + i + '</choices>').join('\n');
const previous = literal + '\nA bell rings.\n<choices>\n<button>1. Wake the duke.</button>\n</choices>';
const menu = '<choices>\n<button>1. Speak [Persuasion (+2) DC 33]</button>\n<button>2. Leave</button>\n</choices>';
const motion = 'Ask politely. Leave [Persuasion (+2)] as written.';
const sheet = '[CHARACTER]\nRae (Scout): 17/18 HP\nSkills: Persuasion +4\nSecret: NEVER_FORWARD_THIS\n[/CHARACTER]';

beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'optional-gameplay-'));
    directories = { root, chats: path.join(root, 'chats'), worlds: path.join(root, 'worlds'),
        groups: path.join(root, 'groups'), groupChats: path.join(root, 'group chats') };
    for (const dir of Object.values(directories)) fs.mkdirSync(dir, { recursive: true });
    app = new AppStateRepository(root);
    chats = new ChatStateRepository(directories, { importExisting: false });
    lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
    repository = new MultihogRepository(root);
    chat = chats.createChat({ kind: 'character', ownerKey: 'test', name: 'Sample', mutationId: 'create',
        messages: [{ is_user: false, mes: previous }] });
    for (const [component, values] of Object.entries({
        'campaign-config': { syspromptModules: { CYOA_mode: true }, rngEnabled: true, diceFunctionTool: true,
            rngToolD20: true, cyoaConfig: { slots: [{ type: 'narrative' }, { type: 'narrative' }] } },
        tracker: { currentMemo: sheet },
    })) {
        repository.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component,
            expectedRevision: repository.getComponent('campaign', chat.chatId, component).revision,
            mutationId: crypto.randomUUID(), operations: Object.entries(values).map(([key, value]) => ({ type: 'set', path: key, value })) });
    }
    profile = repository.saveGenerationProfile({ name: 'Narrator', provider: 'openrouter', config: { model: 'test/model' },
        secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile' });
});

afterEach(() => {
    repository.close(); chats.close(); lore.close(); app.close();
    fs.rmSync(directories.root, { recursive: true, force: true });
});

function inspectTurn(chatId, run) {
    const { revision, loadToken } = chats.getLoadIdentity(chatId);
    return readPromptInspection(repository, chats, { chatId, expectedRevision: revision, loadToken,
        messageId: run.assistantMessageId }, { readSecret: () => 'fixture', directories });
}

test('an unclosed memo section cannot supply the rest of the sheet to the ending', () => {
    const currentMemo = '[RESOURCES]\nWater\n[/RESOURCES]\n[ABILITIES]\nJump\n[NPC]\nOther notes\n[/NPC]';
    const facts = sceneChoiceFacts({ components: { tracker: { value: { currentMemo } } }, chat: { messages: [] } });
    expect(facts.RESOURCES).toEqual(['Water']);
    expect(facts.ABILITIES).toBeUndefined();
});

test.each([false, true])('normal queue, snapshot, roll and publication with gameplay enabled = %s', async enabled => {
    const inputs = [];
    const calls = [];
    const sample = {
        version: 1, revision: 'demo',
        groups: {
            prompt: { project(data) {
                calls.push(data);
                if (data.stage === 'history') return data.text.split('\n<choices>\n')[0];
                if (data.stage === 'choice') return data.text.replace('(+2)', '(+4)');
                return data.text + '\nUse current totals.';
            } },
            ruling: { prepare(data) {
                calls.push(data);
                return { formula: '1d20+4' };
            } },
        },
    };
    let active = enabled ? gameplayProvider('example', sample, 'a'.repeat(64)) : null;
    const provider = { async *dispatch({ messages }) {
        inputs.push(messages);
        if (inputs.length === 1) yield { type: 'tool_call', id: 'one', name: 'RollTheDice',
            arguments: JSON.stringify({ who: 'Rae', for: 'Persuasion', dc: 33, formula: '1d20+2', compare: 'gte' }) };
        else yield { type: 'delta', text: 'A literal &lt;button&gt;example&lt;/button&gt;. The gate opens.\n' + menu };
    } };
    const engine = new GenerationCoordinator(repository, {
        chats, lore, provider, directories, readSecret: () => 'local-fixture',
        getGameplayProvider: pin => pin ? gameplayProvider('example', sample, 'a'.repeat(64)) : active,
    });
    lore.saveScopeState({ scopeId: chat.chatId, mutationId: 'scope', expectedRevision: lore.getScopeState(chat.chatId).revision,
        state: { injectedPrompt: 'UNRELATED_SCOPE_MARKER' } });
    const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
        mutationId: 'queue', userMessage: { is_user: true, mes: motion }, profileId: profile.id });
    active = enabled ? null : gameplayProvider('example', sample, 'a'.repeat(64));
    engine.runOnce();
    await engine.waitForIdle();
    const run = repository.getGenerationRun(queued.runId);
    const messages = chats.getChat(chat.chatId).messages;
    const tool = readNarratorToolResults(repository.database, queued.runId).find(row => row.call.name === 'RollTheDice');
    expect(Boolean(run.promptSnapshot.gameplay)).toBe(enabled);
    expect(messages[0].mes).toBe(previous);
    expect(messages.find(row => row.is_user).mes).toBe(motion);
    expect(JSON.stringify(inputs[0])).toContain(motion);
    expect(lore.getScopeState(chat.chatId).value.injectedPrompt).toBe('UNRELATED_SCOPE_MARKER');
    expect(JSON.stringify(inputs)).not.toContain('UNRELATED_SCOPE_MARKER');
    expect(JSON.parse(tool.call.arguments)).toMatchObject({ formula: enabled ? '1d20+4' : '1d20+2', dc: 33 });
    const published = messages.flatMap(row => row.extra?.tool_invocations || []);
    expect(published.map(item => item.id)).toEqual([tool.call.id]);
    expect(inspectTurn(chat.chatId, run).toolTranscript.map(row => row.call.id)).toEqual([tool.call.id]);
    expect(messages.at(-1).mes).toContain('&lt;button&gt;example&lt;/button&gt;');
    expect(JSON.stringify(published)).toContain('against DC 33');
    expect(messages.at(-1).mes).toContain(enabled ? 'Persuasion (+4)' : 'Persuasion (+2)');
    const prompt = JSON.stringify(inputs[0]);
    expect(prompt.includes('Wake the duke')).toBe(!enabled);
    expect(prompt.includes('Literal example 0')).toBe(enabled);
    expect(prompt.includes('Use current totals.')).toBe(enabled);
    expect(JSON.stringify(calls)).not.toMatch(/NEVER_FORWARD_THIS|local-fixture|api_key_openrouter/);
    expect(calls.length > 0).toBe(enabled);
});

test.each(['original', 'adjusted', 'unchanged'])('completed dice survive a sibling interruption with %s arguments', async variant => {
    const rulings = [];
    const api = { version: 1, revision: 'test', groups: { ruling: {
        prepare({ preparedArgs }) {
            rulings.push(preparedArgs.for);
            return variant === 'unchanged' ? null : { formula: '1d20+4' };
        },
    } } };
    let current = gameplayProvider('sample', api, 'a'.repeat(64));
    const engine = new GenerationCoordinator(repository, { chats, getGameplayProvider: () => current });
    const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
        mutationId: 'queue', userMessage: { is_user: true, mes: motion }, profileId: profile.id });
    engine.runOnce();
    const job = repository.claimNextJob({ kinds: ['narrator'] });
    let requests = 0;
    const run = () => {
        let first = true;
        const provider = { async *dispatch() {
            requests++;
            if (!first) {
                yield { type: 'delta', text: 'Resolved.' };
                return;
            }
            first = false;
            const formula = variant === 'adjusted' && requests > 1 ? '1d20+4' : '1d20+2';
            for (const action of ['Persuasion', 'Stealth']) {
                yield { type: 'tool_call', id: crypto.randomUUID(), name: 'RollTheDice',
                    arguments: JSON.stringify({ who: 'Rae', for: action, formula, compare: 'gte', dc: 33 }) };
            }
        } };
        return executeNarratorJob({ repository, chats, lore, job, directories, provider, readSecret: () => 'fixture' });
    };
    current = null;
    await expect(run()).rejects.toMatchObject({ code: 'GAMEPLAY_PROVIDER_UNAVAILABLE' });
    expect(requests).toBe(0);
    current = gameplayProvider('sample', api, 'a'.repeat(64));
    let commits = 0;
    repository.testHooks.beforeCommit = () => { if (++commits === 2) throw new Error('interrupted sibling'); };
    await expect(run()).rejects.toThrow('interrupted sibling');
    repository.testHooks = {};
    const before = readNarratorToolResults(repository.database, queued.runId);
    expect(before).toHaveLength(1);
    await run();
    const after = readNarratorToolResults(repository.database, queued.runId).filter(row => row.call.name === 'RollTheDice');
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(before[0]);
    expect(rulings.filter(action => action === 'Persuasion')).toHaveLength(1);
    expect(chats.getChat(chat.chatId).messages.filter(row => row.mes === 'Resolved.')).toHaveLength(1);
});

test('inactive choices and opted-out history stay intact on a selected gameplay turn', () => {
    const selected = gameplayProvider('test-history', { version: 1, revision: 'test', groups: {
        prompt: { project: ({ stage, text }) => stage === 'history' ? 'filtered' : text },
    } }, 'a'.repeat(64));
    attachGameplay(repository, chats, () => selected);
    const choices = [{ kind: 'cyoa', content: 'Choose' }];
    const positioned = [{ kind: 'cyoa', content: 'Quote an example', depth: 2 }];
    for (const [contributions, strip, expected] of [
        [[], true, previous], [positioned, true, previous], [choices, false, previous], [choices, true, 'filtered'],
    ]) {
        const snapshot = { gameplay: selected.pin, contributions,
            chat: { messages: [{ is_user: false, mes: previous }] }, components: {} };
        projectGameplayPrompt(repository, snapshot, { cyoaConfig: { stripOldChoicesFromPrompt: strip } });
        expect(snapshot.chat.messages[0].mes).toBe(expected);
    }
});

test('silent handoffs cannot bypass public narration checks', () => {
    const candidates = [{ id: 'guard', label: 'Mira' }];
    const ending = { location: 'Bridge', time: '' };
    const npcScene = {
        plan({ native }) {
            const tool = native.buildNpcSceneTool(candidates, { ending });
            tool.function.parameters.required = ['segments'];
            return { tool, instruction: 'Return a scene.',
                normalize: raw => native.normalizeNpcScenePlan(raw, candidates, { ending }) };
        },
        open() { throw new Error('A silent scene cannot open writers.'); },
    };
    const plugin = gameplayProvider('example', { version: 1, revision: '1', groups: { npcScene } }, 'a'.repeat(64));
    attachGameplay(repository, chats, () => plugin);
    const run = { promptSnapshot: { gameplay: plugin.pin, contributions: [] } };
    const planner = createGameplayNpcScenePlan(repository, run, { candidates, ending });
    const silent = text => planner.normalize({ segments: [{ kind: 'narration', id: 'bell', text }],
        ending: { location: 'unchanged', time: 'unknown' } });
    expect(silent('The bell rings.').segments).toHaveLength(1);
    expect(() => silent('Mira: “The bell rings.”')).toThrow();
    expect(() => silent('The bell rings. <attempt>Push</attempt>')).toThrow();
});

function createBridgeScene() {
    const script = {
        invalidWriter: 'I speak. <attempt>Push</attempt> More words.',
        invalidWitness: true,
        writers: [],
        endings: 0,
        witnessCalls: 0,
    };
    let proposal;
    const npcScene = {
        plan({ native, candidates, ending }) {
            const tool = native.buildNpcSceneTool(candidates, { ending });
            tool.function.parameters.required = ['segments'];
            const mira = candidates.find(row => row.label === 'Mira').id;
            const teren = candidates.find(row => row.label === 'Teren').id;
            proposal = { segments: [
                { kind: 'narration', id: 'bell', text: 'The bell rings.' },
                { kind: 'npc', npcKey: mira, visibleNarrationRefs: ['bell'], dependsOnNpcKeys: [] },
                { kind: 'npc', npcKey: teren, visibleNarrationRefs: [], dependsOnNpcKeys: [mira] },
            ] };
            return { tool, instruction: 'Use the scene tool for speech.',
                normalize: raw => native.normalizeNpcScenePlan(raw, candidates) };
        },
        open({ plan, once, rollOnce, ending, context }) {
            expect(context.playerAction).toBe('I wait.');
            expect(context.choiceFacts).toBeDefined();
            const key = plan.segments[1].npcKey;
            const visible = 'I try the gate.\n\nIt moves.';
            return {
                writerInstruction: 'Write your own response.',
                validateWriterReply: text => text,
                async dependencies(i, responses) {
                    if (i === 1) return {};
                    const args = { who: 'Mira', for: 'Strength', formula: '1d20+1', dc: 14, compare: 'gte' };
                    const outcome = rollOnce('witness:' + key + ':dice:' + key, args, key);
                    await once('witness:' + key + ':outcome', { outcome, reply: responses[key].text }, () => {
                        if (script.invalidWitness) return { text: 'It moves.\n<attempt>Push</attempt>' };
                        script.witnessCalls++;
                        return { text: 'It moves.' };
                    });
                    return { [key]: { text: visible } };
                },
                async finish(responses) {
                    const conclusion = await once('ending:decision', responses, () => {
                        script.endings++;
                        return { text: { text: script.endings === 1 ? '<think>invalid</think>' : 'The way is clear.',
                            choices: ['Cross', 'Wait'], ...(ending.footer === false ? {} : { ending: { location: 'Bridge', time: 'unknown' } }) } };
                    });
                    return { segments: plan.segments.map(row => row.kind === 'narration' ? row : {
                        kind: 'npc', npcKey: row.npcKey, text: row.npcKey === key ? visible : responses[row.npcKey].text,
                    }), conclusion: conclusion.text };
                },
            };
        },
    };
    async function* dispatch({ messages, tools, privateOutput }) {
        if (!privateOutput) {
            const name = tools.find(tool => tool.function.name === 'FinalizeSceneWithNpcResponses').function.name;
            yield { type: 'tool_call', id: 'plan', name, arguments: JSON.stringify(proposal) };
            yield { type: 'done', finishReason: 'tool_calls' };
            return;
        }
        if (script.invalidWriter) {
            yield { type: 'delta', text: script.invalidWriter };
            yield { type: 'done', finishReason: 'stop' };
            return;
        }
        script.writers.push(JSON.stringify(messages));
        yield { type: 'delta', text: script.writers.length === 1 ? 'I try the gate.\n<attempt>Push</attempt>' : 'Go ahead.' };
        yield { type: 'done', finishReason: 'stop' };
    }
    return { npcScene, provider: { dispatch }, script };
}

test('an interrupted ending resumes after reopen without repeating an NPC check or exposing private receipts', async () => {
    const intro = 'Mira and Teren are guarding the bridge.';
    const scene = chats.createChat({ kind: 'character', ownerKey: 'test', name: 'Bridge', mutationId: 'bridge',
        messages: [{ is_user: false, mes: intro }] });
    lore.replaceBook('Bridge watch', { entries: {
        0: { uid: 0, comment: 'Mira', content: 'First guard only.', extensions: { rpgCategory: 'NPC' } },
        1: { uid: 1, comment: 'Teren', content: 'Second guard only.', extensions: { rpgCategory: 'NPC' } },
    } }, { scopeId: scene.chatId });
    repository.commitComponent({ scope: 'campaign', scopeId: scene.chatId, component: 'campaign-config',
        expectedRevision: repository.getComponent('campaign', scene.chatId, 'campaign-config').revision, mutationId: 'bridge-config',
        operations: Object.entries({ syspromptModules: { CYOA_mode: true }, rngEnabled: true,
            diceFunctionTool: true, rngToolD20: true, cyoaConfig: { slots: [{ type: 'narrative' }, { type: 'narrative' }] } })
            .map(([key, value]) => ({ type: 'set', path: key, value })) });
    const { npcScene, provider, script } = createBridgeScene();
    const plugin = gameplayProvider('example', { version: 1, revision: 'test', groups: { npcScene } }, 'c'.repeat(64));
    const engine = new GenerationCoordinator(repository, { chats, getGameplayProvider: () => plugin });
    const queued = chats.queueGeneration({ chatId: scene.chatId, expectedRevision: scene.revision, loadToken: scene.loadToken,
        mutationId: 'watch', userMessage: { is_user: true, mes: 'I wait.' }, profileId: profile.id });
    engine.runOnce();
    const job = repository.claimNextJob({ kinds: ['narrator'] });
    const run = () => executeNarratorJob({ repository, chats, lore, job, directories, provider, readSecret: () => 'fixture' });
    await expect(run()).rejects.toMatchObject({ code: 'NPC_SCENE_WRITER_OUTPUT_INVALID' });
    script.invalidWriter = '';
    await expect(run()).rejects.toMatchObject({ code: 'NPC_SCENE_WRITER_OUTPUT_INVALID' });
    script.invalidWitness = false;
    await expect(run()).rejects.toMatchObject({ code: 'SCENE_CONCLUSION_INVALID' });
    expect(chats.getChat(scene.chatId).messages.at(-1).mes).toBe('I wait.');
    repository.close();
    chats.close();
    lore.close();
    app.close();
    app = new AppStateRepository(directories.root);
    chats = new ChatStateRepository(directories, { importExisting: false });
    lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
    repository = new MultihogRepository(directories.root);
    attachGameplay(repository, chats, () => plugin);
    await run();
    const transcript = readNarratorToolResults(repository.database, queued.runId);
    expect(transcript.filter(row => row.call.name === 'RollTheDice')).toHaveLength(1);
    const { writers, witnessCalls, endings } = script;
    expect(writers).toHaveLength(2);
    expect(writers[0]).toContain('The bell rings.');
    expect(writers[0]).not.toContain('Second guard only.');
    expect(writers[1]).toContain('It moves.');
    expect(writers[1]).not.toMatch(/First guard only|The bell rings/);
    expect(witnessCalls).toBe(1);
    expect(endings).toBe(2);
    const rows = chats.getChat(scene.chatId).messages;
    expect(rows).toHaveLength(3);
    expect(rows.at(-1).mes).toContain('Mira: I try the gate.\n\nIt moves.\n\nTeren: Go ahead.');
    expect(rows.at(-1).mes).toContain('<button>2. Wait</button>');
    const inspected = inspectTurn(scene.chatId, repository.getGenerationRun(queued.runId));
    expect(inspected.available).toBe(true);
    expect(inspected.toolTranscript).toEqual([]);
    expect(JSON.stringify(rows)).not.toMatch(/internal_scene|<attempt>|<think>|gameplay-scene-roll/);
});
