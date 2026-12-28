import { memoActors } from '../../public/scripts/multihog/memo-actor-identity.js';
import { parseDiceFormula } from '../../public/scripts/multihog/dice-engine.js';
import { stripCyoaChoiceBlocks } from '../../public/scripts/extensions/multihog/src/state/present-now.js';
import { gameplayGroup, publicFacts } from './gameplay-provider.js';
import { MultihogStateError } from './errors.js';
import { formatSceneChoices } from './npc-scene-contract.js';

function skillLines(snapshot) {
    const actors = memoActors(snapshot.components?.tracker?.value || {});
    return actors.map(({ tag, label, line, content }, i) => {
        const next = actors.slice(i + 1).find(actor => actor.tag === tag);
        const lines = content.split('\n').slice(line + 1, next?.line);
        return { tag, label, lines: lines.filter(text => /^\s*(?:[-•*]\s*)?(?:Key\s+)?Skills\s*:/i.test(text)) };
    });
}

function reject() {
    throw new MultihogStateError('The gameplay plugin returned an invalid proposal. Check the plugin and retry the turn.',
        'GAMEPLAY_PROPOSAL_INVALID', 409);
}

function project(group, data) {
    const result = group.project(publicFacts(data), { stripCyoaChoiceBlocks });
    if (result == null) return data.text;
    if (typeof result !== 'string') reject();
    return result;
}

// The prompt snapshot is a private copy. Selected chat rows and tool receipts stay untouched.
export function projectGameplayPrompt(repository, snapshot, settings) {
    const group = gameplayGroup(repository, { promptSnapshot: snapshot }, 'prompt');
    if (!group) return;
    if (snapshot.contributions?.some(item => item.kind === 'cyoa' && item.depth == null)
        && settings.cyoaConfig?.stripOldChoicesFromPrompt !== false) {
        snapshot.chat.messages = snapshot.chat.messages.map(message => {
            const row = message.payload || message;
            if (row.is_user !== false || row.is_system || row.is_hidden || row.is_private || row.private
                || row.extra?.is_tool_intermediary || row.extra?.tool_invocations || row.extra?.is_hidden
                || row.extra?.is_private || row.extra?.private || typeof row.mes !== 'string') return message;
            const mes = group.project(publicFacts({ stage: 'history', text: row.mes }), { stripCyoaChoiceBlocks });
            if (mes == null) return message;
            if (typeof mes !== 'string') reject();
            // One policy owns the history pass, including any literal examples it keeps.
            snapshot.gameplayHistoryProjected = true;
            if (mes === row.mes) return message;
            return message.payload ? { ...message, payload: { ...row, mes } } : { ...message, mes };
        });
    }
    if (settings.cyoaConfig?.useCustomPrompt) return;
    snapshot.contributions = snapshot.contributions.map(item => {
        if (item.kind !== 'cyoa' || !item.choiceCount) return item;
        return { ...item, content: project(group, { stage: 'examples', text: item.content, actors: skillLines(snapshot) }) };
    });
}

export function projectGameplayChoices(repository, run, block, count) {
    const group = gameplayGroup(repository, run, 'prompt');
    if (!group) return block;
    const text = project(group, { stage: 'choice', text: block, actors: skillLines(run.promptSnapshot) });
    if (text === block) return block;
    return formatSceneChoices(text, count) || reject();
}

export function prepareGameplayRoll(repository, run, tool, args) {
    const group = gameplayGroup(repository, run, 'ruling');
    if (!group || !args?.who || !args.for || !Number.isFinite(args.dc)) return args;
    const original = parseDiceFormula(args.formula);
    if (!original) return args;
    const result = group.prepare(publicFacts({ tool, preparedArgs: args, actors: skillLines(run.promptSnapshot) }));
    if (result == null) return args;
    const formula = result.formula;
    if (Object.keys(result).length !== 1 || typeof formula !== 'string' || formula.length > 512) reject();
    const next = parseDiceFormula(formula);
    const dice = terms => JSON.stringify(terms.filter(term => term.sides));
    if (!next || dice(next) !== dice(original)) reject();
    return formula === args.formula ? args : { ...args, formula };
}
