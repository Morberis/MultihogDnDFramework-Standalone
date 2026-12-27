#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.resolve(import.meta.dirname, '../config.yaml'));
const { AppStateRepository } = await import('../src/app-state/repository.js');
const { LorebookRepository } = await import('../src/lorebooks/repository.js');
const { ChatStateRepository } = await import('../src/chat-state/repository.js');
const { MultihogRepository } = await import('../src/multihog/repository.js');
const { GenerationCoordinator } = await import('../src/multihog/generation-coordinator.js');
const { executeNarratorJob } = await import('../src/multihog/narrator-executor.js');
const { executeStateTrackerJob } = await import('../src/multihog/state-tracker-executor.js');
const { createProviderDispatcher } = await import('../src/multihog/provider-dispatch.js');
const { isCombatMemoActive } = await import('../public/scripts/multihog/combat-state.js');
const dryRunComplete = new Error('Captured production tracker request.');

const { values: args } = parseArgs({ options: {
    'base-url': { type: 'string', default: 'http://127.0.0.1:8080/v1' },
    model: { type: 'string' },
    case: { type: 'string' },
    retries: { type: 'string', default: '1' },
    cot: { type: 'boolean' },
    save: { type: 'string' },
    'dry-run': { type: 'boolean' },
} });
const baseUrl = args['base-url'].replace(/\/$/, '');
const retries = Number(args.retries);
if (!Number.isSafeInteger(retries) || retries < 0) throw new Error('Expected nonnegative --retries.');
let model = args.model;
if (!model && !args['dry-run']) {
    const response = await fetch(baseUrl + '/models', { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Model discovery failed (HTTP ${response.status}).`);
    const [loaded] = (await response.json()).data || [];
    model = loaded?.id;
    if (!model) throw new Error('No local model discovered.');
    console.log(JSON.stringify({ model, slots: loaded.slots ?? 'unknown', execution: 'sequential' }));
}

const combat = '[COMBAT]\nCOMBAT ROUND 2\nInitiative/Turn Order: Hero (20) -> Vess (15) -> Goblin (8)\nENEMIES:\nGoblin: 1/5 HP\n[/COMBAT]';
const end = 'The goblin flees. You lower your dagger.\n<end_combat/>\n<choices>Search the room</choices>';
const stay = 'You keep your dagger ready. The goblin holds its ground.\n<choices>Hold position</choices>';
const cases = {
    'combat-exit': { effect: 'Rahkaa (+1 AC, 1 round)', beats: [end, 'You check the empty room.'], roundEffect: false },
    'mixed-effects': { effect: 'Rahkaa (+1 AC, 3 rounds), Poisoned (until cured)', beats: [end], roundEffect: false, extra: 'Poisoned (until cured)' },
    'ongoing-combat': { effect: 'Rahkaa (+1 AC, 3 rounds)', beats: [stay, stay], roundEffect: true },
    'already-outside': {
        effect: 'Rahkaa (+1 on attack rolls and saves, 1 round)',
        beats: ['The empty room remains quiet. Vess’s listed Ranged, Melee, Fort, Ref and Will totals still include the +1 granted by Rahkaa in the last fight.'],
        roundEffect: false,
        outside: true,
    },
};
if (args.case && !Object.hasOwn(cases, args.case)) throw new Error(`Unknown case: ${args.case}`);

function fixtureMemo(scenario) {
    const combatRow = scenario.outside
        ? 'Combat: BAB: +2 | Ranged: +4 | Melee: +1 | Base AC: 12 | Total AC: 15\nSaves: Fort +3 | Ref +2 | Will +4'
        : 'Combat: BAB: +2 | Ranged: +4 | Melee: +1 | Base AC: 12 | Total AC: 16';
    return [
        '[CHARACTER]\nHero (Fighter): 10/10 HP\nStatus: Healthy\n[/CHARACTER]',
        `[PARTY]\nVess (Sorcerer): 26/26 HP\n${combatRow}\nStatus: ${scenario.effect}, Mage Armor (+3 AC, 8h)\n[/PARTY]`,
        !scenario.outside && combat,
    ].filter(Boolean).join('\n\n');
}

async function runCase(name, scenario) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-tracker-status-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const app = new AppStateRepository(root);
    const lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
    const repository = new MultihogRepository(root);
    const chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
    const rounds = [];
    const turns = [];
    const provider = createProviderDispatcher({ directories, logProviderTraffic: false });
    try {
        const chat = chats.createChat({ kind: 'character', ownerKey: 'dyno', name, messages: [], mutationId: randomUUID() });
        const put = (component, key, value) => repository.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component, expectedRevision: 0, mutationId: randomUUID(),
            operations: [{ type: 'set', path: key, value }],
        });
        put('tracker', 'currentMemo', fixtureMemo(scenario));
        put('campaign-config', 'combatManual', false);
        const profile = repository.saveGenerationProfile({ name: 'Local dyno', provider: 'custom',
            config: { endpoint: baseUrl + '/chat/completions', model: model || 'dry-run', temperature: 0 },
            secretRefs: {}, expectedRevision: 0, mutationId: randomUUID(),
        });
        const coordinator = new GenerationCoordinator(repository);
        const readMemo = () => repository.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo;
        for (const [index, beat] of scenario.beats.entries()) {
            const { revision, loadToken } = chats.getLoadIdentity(chat.chatId);
            const { runId } = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: revision, loadToken,
                profileId: profile.id, mutationId: randomUUID(), userMessage: { is_user: true, mes: 'I stay alert.' },
            });
            coordinator.runOnce();
            const before = readMemo();
            const firstRound = rounds.length;
            let failure;
            let retryCount = 0;
            const driver = { async* dispatch(request) {
                if (request.purpose === 'narrator') {
                    yield { type: 'delta', text: beat };
                    return;
                }
                if (args['dry-run']) {
                    console.log(JSON.stringify({ case: name, messages: request.messages, tools: request.tools ?? [] }, null, 2));
                    throw dryRunComplete;
                }
                const repair = request.messages.at(-1).content.startsWith('Return only corrections');
                const round = { purpose: request.purpose, repair, response: '', ...(args.cot ? { reasoning: '' } : {}) };
                if (repair) {
                    console.log(JSON.stringify({ case: name, firstRejectedResponse: request.messages.at(-2).content,
                        repairFeedback: request.messages.at(-1).content }));
                }
                rounds.push(round);
                for await (const event of provider.dispatch(request)) {
                    if (event.type === 'delta') round.response += event.text || '';
                    if (args.cot && event.type === 'reasoning') round.reasoning += event.text || '';
                    yield event;
                }
            } };
            const execute = async job => {
                for (let attempt = 0; attempt <= retries; attempt++) {
                    try {
                        const executor = job.kind === 'state-tracker' ? executeStateTrackerJob : executeNarratorJob;
                        await executor({ repository, chats, lore, job, directories, provider: driver, readSecret: () => '' });
                        return;
                    } catch (error) {
                        if (args['dry-run']) throw error;
                        failure ??= error.message;
                        if (attempt === 0) console.log(JSON.stringify({ case: name, firstError: error.message, firstRejectedResponse: rounds.at(-1)?.response }));
                        repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken, error: { code: error.code, message: error.message } });
                        if (attempt === retries) throw error;
                        repository.retryGeneration(runId);
                        retryCount++;
                        job = repository.claimNextJob({ kinds: [job.kind] });
                    }
                }
            };
            await execute(repository.claimNextJob({ kinds: ['narrator'] }));
            coordinator.runOnce();
            const trackerJob = repository.claimNextJob({ kinds: ['state-tracker'] });
            if (trackerJob) await execute(trackerJob);
            const after = readMemo();
            const rows = memo => memo.split('\n').filter(line => /^(?:Status:|Combat:|Saves:)/.test(line));
            const combatActive = isCombatMemoActive(after);
            const callRounds = rounds.slice(firstRound);
            const expected = { combatActive: scenario.roundEffect, rahkaa: scenario.roundEffect, totalAc: scenario.roundEffect ? 16 : 15 };
            const gameplayPass = combatActive === expected.combatActive && after.includes('Rahkaa') === expected.rahkaa
                && after.includes(`Total AC: ${expected.totalAc}`) && after.includes('Mage Armor (+3 AC, 8h)')
                && (!scenario.outside || (after.includes('Ranged: +3 | Melee: +0') && after.includes('Saves: Fort +2 | Ref +1 | Will +3')))
                && (!scenario.extra || after.includes(scenario.extra));
            const result = { firstShot: !failure && gameplayPass && !callRounds.some(round => round.repair),
                attempts: retryCount + 1, rounds: callRounds.length, lookups: 0, firstError: failure, gameplayPass, expected,
                before: rows(before), after: rows(after), combatActive };
            turns.push(result);
            console.log(JSON.stringify({ case: name, ...result }));
            // This dyno tests the Narrator → Tracker handoff. Release unrelated post-turn jobs before the next beat.
            if (index + 1 < scenario.beats.length) {
                let job;
                while ((job = repository.claimNextJob())) {
                    repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken, output: { skipped: 'outside-dyno-scope' } });
                }
            }
        }
        return { case: name, turns, rounds };
    } catch (error) {
        if (args['dry-run'] && error.message === dryRunComplete.message) return { case: name, turns, rounds };
        throw error;
    } finally {
        chats.close();
        repository.close();
        lore.close();
        app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
}

const results = [];
for (const [name, scenario] of Object.entries(cases)) {
    if (!args.case || args.case === name) results.push(await runCase(name, scenario));
}
if (args.save) fs.writeFileSync(args.save, JSON.stringify(results, null, 2));
if (results.some(result => result.turns.some(turn => !turn.gameplayPass))) process.exitCode = 1;
