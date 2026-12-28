import { readPresentSceneNpcs } from './campaign-lore-views.js';
import { restoreEscapedCyoaChoiceMarkup } from '../../public/scripts/extensions/multihog/src/ui/panel/cyoa-markup.js';
import { sceneChoiceFacts } from '../../public/scripts/multihog/prompt-snapshot.js';
import { memoActors } from '../../public/scripts/multihog/memo-actor-identity.js';
import { parseDiceFormula } from '../../public/scripts/multihog/dice-engine.js';
import { gameplayGroup, publicFacts } from './gameplay-provider.js';
import { MultihogStateError } from './errors.js';
import { measurePromptText } from './prompt-accounting.js';
import { parseBenchTags } from '../../public/scripts/multihog/bench-contract.js';
import { parsePermanentDepartures } from './bench-timers.js';
import {
    buildNpcSceneTool,
    formatSceneChoices,
    hasDirectNpcDialogue,
    normalizeNpcScenePlan,
    npcSceneInstruction,
    NPC_SCENE_TOOL_NAME,
    sceneEndingContext,
} from './npc-scene-contract.js';
import {
    digest, stableStringify, saveScenePart, readNpcSceneCheckpoint,
    assertNpcSceneCurrent,
    checkpointNpcSceneGameplayStage,
    readNpcSceneGameplayStage,
    storedSpeakerParts,
    terminalAttempt,
} from './npc-scene-store.js';

const MAX_NPC_WRITER_CONTEXT_OVERHEAD = 128;
const CONTINUITY_KEYS = new Set(['previousresponseid', 'conversation', 'conversationid', 'threadid', 'sessionid', 'promptcachekey', 'providercontinuity']);

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function continuityKey(key) {
    return String(key).replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function withoutContinuity(value) {
    if (Array.isArray(value)) return value.map(withoutContinuity);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value)
        .filter(([key]) => !CONTINUITY_KEYS.has(continuityKey(key)))
        .map(([key, entry]) => [key, withoutContinuity(entry)]));
}

function cleanWriterProfile(profile) {
    const cleaned = withoutContinuity(asObject(profile));
    if (cleaned.config) cleaned.config.tools = [];
    const rawExtra = cleaned.config?.extraRequestParams;
    if (typeof rawExtra === 'string') {
        try {
            const parsed = JSON.parse(rawExtra);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                cleaned.config.extraRequestParams = JSON.stringify(withoutContinuity(parsed));
            }
        } catch { /* The provider's native parser will ignore malformed extra parameters. */ }
    }
    return cleaned;
}

function writerInputBudget(messages, run, profile, tools = []) {
    const toolTokens = tools.length ? measurePromptText(JSON.stringify(tools)).textTokens : 0;
    const inputTokens = messages.reduce((sum, message) => sum
        + measurePromptText(message.tool_calls || typeof message.content !== 'string'
            ? JSON.stringify(message) : message.content).textTokens + 6, toolTokens);
    const configuredContext = Number(run.promptSnapshot?.maxContext ?? profile.config?.context_size ?? profile.config?.maxContext);
    const maxContext = Number.isFinite(configuredContext) && configuredContext > 0 ? configuredContext : null;
    const configuredOutput = Number(profile.config?.max_tokens);
    const outputReserve = Number.isFinite(configuredOutput) && configuredOutput > 0 ? configuredOutput : 0;
    if (maxContext && inputTokens + outputReserve + MAX_NPC_WRITER_CONTEXT_OVERHEAD > maxContext) {
        throw new MultihogStateError('The selected NPC context does not fit the frozen Narrator context budget.',
            'NPC_SCENE_CONTEXT_TOO_LARGE', 413);
    }
    return { inputTokens, outputReserve, maxContext };
}

function invalidWriterOutput() {
    throw new MultihogStateError('An NPC writer did not return a complete plain-text response.',
        'NPC_SCENE_WRITER_OUTPUT_INVALID', 502);
}

// Chat finalization also interprets the published text, after the tracker runs.
function validateActorText(text) {
    if (typeof text !== 'string' || !text.trim()
        || /<\/?(?:choices|end_combat)\b|\(Status:|\(Location:|\[\/?(?:TIME|MEMO|COMBAT|PATCH|XP|AWARD)\b/i.test(text)
        || /<\/?think\b[^>]*>/i.test(text)
        || /^\s*(?:\*\*\s*⚔|COMBAT ROUND\b|Initiative\/Turn Order:)/im.test(text)
        || parseBenchTags(text).length || parsePermanentDepartures(text).length) invalidWriterOutput();
}

const nativePlanner = Object.freeze({ buildNpcSceneTool, npcSceneInstruction, normalizeNpcScenePlan });
const nativeOpen = Object.freeze({ normalizeNpcScenePlan, hasDirectNpcDialogue, formatSceneChoices });

function reject() {
    throw new MultihogStateError('The gameplay plugin returned an invalid NPC scene proposal. Check the plugin and retry the turn.',
        'GAMEPLAY_PROPOSAL_INVALID', 409);
}

function withoutDescriptions(value) {
    if (Array.isArray(value)) return value.map(withoutDescriptions);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'description')
        .map(([key, child]) => [key, withoutDescriptions(child)]));
}

function normalizedLabel(value) {
    return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function skillLines(actors, index) {
    const actor = actors[index];
    const next = actors.slice(index + 1).find(row => row.tag === actor.tag);
    return actor.content.split('\n').slice(actor.line + 1, next?.line)
        .filter(line => /^\s*(?:[-•*]\s*)?(?:Key\s+)?Skills\s*:/i.test(line));
}

function projectSkillFacts(snapshot, candidates, sheets) {
    const actors = memoActors(snapshot?.components?.tracker?.value || {});
    const players = actors.map((actor, index) => ({ actor, lines: skillLines(actors, index) }))
        .filter(row => row.actor.tag === 'CHARACTER');
    const player = players.length === 1
        ? { label: players[0].actor.label, lines: players[0].lines }
        : { label: '', lines: [] };
    const npcFacts = candidates.map(candidate => {
        const matching = actors.map((actor, index) => ({ actor, lines: skillLines(actors, index) }))
            .filter(row => row.actor.tag !== 'CHARACTER' && normalizedLabel(row.actor.label) === normalizedLabel(candidate.label));
        return { npcKey: candidate.id, label: candidate.label,
            lines: matching.length === 1 ? matching[0].lines : [],
            referenceLines: (sheets[candidate.id] || '').split('\n').filter(line => /^\s*(?:[-•*]\s*)?(?:Key\s+)?Skills\s*:/i.test(line)) };
    });
    return { player, actors: npcFacts };
}

function isNpcSpeaker(segment) {
    return segment?.kind === 'npc';
}

function validatePlannerShape(proposal, candidates, ending) {
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)
        || Object.keys(proposal).sort().join(',') !== 'instruction,normalize,tool'
        || typeof proposal.instruction !== 'string' || proposal.instruction.length > 100_000
        || typeof proposal.normalize !== 'function' || proposal.tool?.type !== 'function'
        || Object.keys(proposal.tool).sort().join(',') !== 'function,type'
        || Object.keys(proposal.tool.function || {}).sort().join(',') !== 'description,name,parameters'
        || proposal.tool.function.name !== NPC_SCENE_TOOL_NAME || typeof proposal.tool.function.description !== 'string') reject();
    const expected = buildNpcSceneTool(candidates, { ending });
    expected.function.parameters.required = ['segments'];
    if (stableStringify(withoutDescriptions(proposal.tool.function.parameters))
        !== stableStringify(withoutDescriptions(expected.function.parameters))) reject();
}

/** Selects one version-pinned gameplay hook and validates its tool contract. */
export function createGameplayNpcScenePlan(repository, run, { candidates, combat = false, enabled = true, options = {}, ending } = {}) {
    const hook = gameplayGroup(repository, run, 'npcScene');
    if (!hook) return null;
    // Custom prompts and non-button formats put alternatives in a narration
    // row. Keep that native contract before recording a deferred plan.
    if (run.promptSnapshot?.contributions?.some(row => row.kind === 'cyoa' && !row.choiceCount)) return null;
    const facts = publicFacts({ candidates, combat, enabled, options, ending: ending ?? null });
    const proposal = hook.plan({ native: nativePlanner, ...facts });
    if (proposal == null) return null;
    validatePlannerShape(proposal, candidates, ending);
    return {
        hook,
        tool: proposal.tool,
        instruction: proposal.instruction,
        normalize(raw, priorNarration = []) {
            const safeRaw = publicFacts(raw);
            const safePrior = publicFacts(priorNarration);
            const hasSpeakers = Array.isArray(raw?.segments) && raw.segments.some(isNpcSpeaker);
            const nativePlan = normalizeNpcScenePlan(raw, candidates, {
                priorNarration,
                ...(!hasSpeakers && ending ? { ending } : {}),
            });
            let proposed;
            try {
                proposed = proposal.normalize(safeRaw, safePrior);
            } catch (error) {
                if (error?.code === 'NPC_SCENE_INVALID_PLAN') throw error;
                throw new MultihogStateError('The gameplay NPC scene planner rejected its plan.',
                    'NPC_SCENE_INVALID_PLAN', 422);
            }
            if (!proposed || typeof proposed !== 'object' || Array.isArray(proposed)) reject();
            if (stableStringify(proposed) !== stableStringify(nativePlan)) reject();
            if (hasSpeakers && (nativePlan.choices || nativePlan.footer || nativePlan.missingChoices)) {
                throw new MultihogStateError('A speaking scene must defer its choices and footer until after NPC replies.',
                    'NPC_SCENE_INVALID_PLAN', 422);
            }
            for (const row of nativePlan.segments) {
                if (row.kind === 'narration') {
                    validateActorText(row.text);
                    if (/<\/?attempt\b/i.test(row.text)) invalidWriterOutput();
                    if (hasDirectNpcDialogue(row.text, candidates)) reject();
                }
            }
            return nativePlan;
        },
    };
}

function validateMessages(messages) {
    if (!Array.isArray(messages) || messages.length < 2 || messages.length > 8
        || messages.some(message => !message || !['system', 'user'].includes(message.role)
            || typeof message.content !== 'string' || message.content.length > 100_000)) reject();
    return structuredClone(messages);
}

function validateActorReply(text, validator, allowAttempt = false) {
    validateActorText(text);
    const attempt = allowAttempt && terminalAttempt(text);
    const published = attempt ? text.slice(0, attempt.index) : text;
    if (!published.trim() || /<\/?attempt\b/i.test(published) || (attempt && !attempt[1].trim())) invalidWriterOutput();
    if (typeof text !== 'string' || !text.trim() || text.length > 16_000
        || /<\/?(?:choices|button|think|end_combat)\b|\(Status:|\(Location:|\[\/?(?:TIME|MEMO|COMBAT|PATCH|XP|AWARD)\b/i.test(text)) {
        throw new MultihogStateError('An NPC writer did not return a complete plain-text response.',
            'NPC_SCENE_WRITER_OUTPUT_INVALID', 502);
    }
    const checked = validator(text);
    if (typeof checked !== 'string' || checked !== text) {
        throw new MultihogStateError('The gameplay plugin rejected the NPC response format.',
            'NPC_SCENE_WRITER_OUTPUT_INVALID', 502);
    }
    return text;
}

function publicStoredReply(state, npcKey, validator) {
    const { base, publicOutcome } = storedSpeakerParts(state, npcKey);
    if (typeof base !== 'string' || !base.trim()) reject();
    validateActorReply(base, validator);
    if (publicOutcome === undefined) return base;
    if (typeof publicOutcome !== 'string' || !publicOutcome.trim()) reject();
    validateActorReply(publicOutcome, validator);
    return `${base}\n\n${publicOutcome}`;
}

// Check the same structured ending before saving it and when assembling the
// public transcript. Never save a terminal result the host cannot publish.
function renderConclusion(conclusion, candidates, ending, nativeEnding, prior) {
    const count = ending?.choiceCount;
    const keys = ['text', ...(nativeEnding ? ['ending'] : [])];
    if (count && Object.hasOwn(conclusion ?? {}, 'choices')) keys.push('choices');
    if (!conclusion || typeof conclusion !== 'object' || Array.isArray(conclusion)
        || Object.keys(conclusion).sort().join(',') !== keys.sort().join(',')
        || typeof conclusion.text !== 'string' || !conclusion.text.trim() || conclusion.text.length > 16_000
        || hasDirectNpcDialogue(conclusion.text, candidates)
        || /<\/?(?:attempt|choices|button|think|end_combat)\b|\((?:Location|Time|Status):|\[\/?(?:TIME|MEMO|PATCH|COMBAT|XP|AWARD)\b/i.test(conclusion.text)) reject();

    const text = conclusion.text.trim();
    validateActorText(text);
    const publicText = prior + '\n\n' + text;
    if (restoreEscapedCyoaChoiceMarkup(publicText) !== publicText) reject();
    // The speakers already exist. Validate the footer beat on its own so it
    // doesn't inherit the complete-menu requirement of a silent scene.
    const normalized = nativeEnding && normalizeNpcScenePlan({
        segments: [{ kind: 'narration', id: 'gameplay-ending', text }],
        ending: conclusion.ending,
    }, candidates, { ending: { ...nativeEnding, choiceCount: undefined } });
    const rows = conclusion.choices;
    const buttons = count && Array.isArray(rows) ? formatSceneChoices(rows, count) : '';
    if (count && !buttons) reject();
    return { text: [normalized ? normalized.segments[0].text : text, buttons, normalized?.footer].filter(Boolean).join('\n\n') };
}

// Use the publication order for the renderer check. Private attempts and dice
// receipts are not part of the message that the player will see.
function publicSceneRows(state, validator, prefix, proposed) {
    const labels = new Map(state.candidates.map(candidate => [candidate.id, candidate.label]));
    const rendered = state.plan.segments.map((expected, index) => {
        const row = proposed?.[index];
        if (expected.kind === 'narration') {
            if (proposed && (!row || Object.keys(row).sort().join(',') !== 'id,kind,text' || row.kind !== 'narration'
                || row.id !== expected.id || row.text !== expected.text)) reject();
            return expected.text;
        }
        if (!isNpcSpeaker(expected) || !labels.has(expected.npcKey)) reject();
        const text = publicStoredReply(state, expected.npcKey, validator);
        if (proposed && (!row || Object.keys(row).sort().join(',') !== 'kind,npcKey,text' || row.kind !== 'npc'
            || row.npcKey !== expected.npcKey || row.text !== text)) reject();
        return labels.get(expected.npcKey) + ': ' + text;
    }).join('\n\n');
    const prior = prefix ? prefix + (prefix.endsWith('\n') ? '' : '\n\n') + rendered : rendered;
    if (restoreEscapedCyoaChoiceMarkup(prior) !== prior) {
        throw new MultihogStateError('The saved scene already contains choice buttons before the ending. Review the earlier text. Retrying the ending cannot remove them.',
            'NPC_SCENE_PRIOR_CHOICES', 409);
    }
    return { rendered, prior };
}

function renderGameplayScene(value, state, ending, nativeEnding, validator, prefix) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).sort().join(',') !== 'conclusion,segments'
        || !Array.isArray(value.segments) || value.segments.length !== state.plan.segments.length) reject();
    const { rendered, prior } = publicSceneRows(state, validator, prefix, value.segments);
    const conclusion = renderConclusion(value.conclusion, state.candidates, ending, nativeEnding, prior);
    return rendered + '\n\n' + conclusion.text;
}

/** Opens a safe plugin session around native lease, writer and dice capabilities. */
export function openGameplayNpcScene({ repository, run, job, state, hook, provider, profile, secrets, signal,
    diceTools, ending, nativeEnding, playerAction, choiceRules, sheets, prefix = '' } = {}) {
    if (!hook || !state?.identity?.deferredEnding || !state?.plan || !Array.isArray(state.candidates)) return null;
    const current = () => assertNpcSceneCurrent(repository, job, state, signal);
    const safeProfile = cleanWriterProfile(profile);
    const candidates = publicFacts(state.candidates);
    const plan = publicFacts(state.plan);
    const safeEnding = publicFacts(ending || { footer: false });
    const skillFacts = publicFacts(projectSkillFacts(run.promptSnapshot, state.candidates, sheets));
    const context = publicFacts({
        playerAction: typeof playerAction === 'string' ? playerAction : JSON.stringify(playerAction ?? ''),
        choiceRules: typeof choiceRules === 'string' ? choiceRules : '',
        ...(safeEnding.choiceCount ? { choiceFacts: sceneChoiceFacts(run.promptSnapshot) } : {}),
    });
    const stock = diceTools?.RollTheDice;
    const validateRoll = (args, npcKey) => {
        const latest = current();
        const speaker = latest.plan.segments.some(segment => segment.kind === 'npc' && segment.npcKey === npcKey);
        const reply = latest.responses[npcKey]?.text;
        const candidate = latest.candidates.find(row => row.id === npcKey);
        if (!speaker || !terminalAttempt(reply) || !stock?.prepareArguments) {
            throw new MultihogStateError('A private scene check must resolve one recorded NPC attempt.',
                'NPC_SCENE_CHECK_INVALID', 422);
        }
        let prepared;
        try { prepared = stock.prepareArguments(args); } catch {
            throw new MultihogStateError('A private scene check did not match the native dice contract.',
                'NPC_SCENE_CHECK_INVALID', 422);
        }
        if (!candidate || prepared?.who !== candidate.label || !prepared.for || !parseDiceFormula(prepared.formula)
            || !Number.isFinite(prepared.dc) || !['gte', 'lte'].includes(prepared.compare)
            || (prepared.compare === 'lte' && (prepared.dc < 0 || prepared.dc > 100))) {
            throw new MultihogStateError('A private scene check did not match the native dice contract.',
                'NPC_SCENE_CHECK_INVALID', 422);
        }
        return prepared;
    };
    const generate = async messages => {
        current();
        const safeMessages = validateMessages(messages);
        writerInputBudget(safeMessages, run, safeProfile);
        let text = '';
        let finishReason = null;
        try {
            for await (const event of provider.dispatch({
                purpose: 'narrator', runId: run.id, jobId: job.id, profile: safeProfile,
                secrets, messages: safeMessages, tools: [], privateOutput: true, signal,
            })) {
                signal?.throwIfAborted();
                if (finishReason !== null || event.type === 'error' || event.type === 'tool_call') {
                    throw new MultihogStateError('The private scene continuation was interrupted. Resume this scene to reuse recorded actions and rolls.',
                        'SCENE_CONCLUSION_INTERRUPTED', 503);
                }
                if (event.type === 'delta' && typeof event.text === 'string') text += event.text;
                if (text.length > 100_000) invalidWriterOutput();
                if (event.type === 'done') finishReason = event.finishReason;
            }
        } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof MultihogStateError) throw error;
            throw new MultihogStateError('The private scene continuation was interrupted. Resume this scene to reuse recorded actions and rolls.',
                'SCENE_CONCLUSION_INTERRUPTED', 503);
        }
        if (!['stop', 'end_turn'].includes(finishReason)) {
            throw new MultihogStateError('The private scene continuation was incomplete. Resume this scene.',
                ['length', 'max_tokens'].includes(finishReason) ? 'SCENE_CONCLUSION_OUTPUT_LIMIT' : 'SCENE_CONCLUSION_INCOMPLETE', 422);
        }
        current();
        return text;
    };
    const session = hook.open({
        native: nativeOpen,
        plan,
        candidates,
        ending: safeEnding,
        skillFacts,
        context,
        canCheck: Boolean(stock?.prepareArguments),
        signal,
        once: async (key, input, execute) => {
            current();
            if (typeof key !== 'string' || !(/^(?:ending|witness:.+):(?:decision|outcome)$/.test(key)
                && (key === 'ending:decision' || key === 'ending:outcome'
                    || state.plan.segments.some(segment => segment.kind === 'npc' && key.startsWith(`witness:${segment.npcKey}:`))))) reject();
            const safeInput = publicFacts(input);
            const saved = readNpcSceneGameplayStage(repository, run.id, key, safeInput);
            if (saved !== null) return saved;
            if (typeof execute !== 'function') reject();
            const prior = key.startsWith('ending:')
                ? publicSceneRows(current(), session.validateWriterReply, prefix).prior : '';
            let result;
            try {
                result = await execute();
                if (key.startsWith('witness:') && !Array.isArray(result?.checks)) {
                    // Downstream readers cannot replace a saved stage. Apply the
                    // same publication checks while the outcome can still retry.
                    validateActorReply(result?.text, session.validateWriterReply);
                }
                if (key === 'ending:outcome' || (key === 'ending:decision' && !Array.isArray(result?.checks))) {
                    renderConclusion(result?.text, candidates, ending, nativeEnding, prior);
                }
            } catch (error) {
                signal?.throwIfAborted();
                if (!key.startsWith('ending:') || !['SCENE_CONCLUSION_INVALID', 'NPC_SCENE_INVALID_PLAN', 'GAMEPLAY_PROPOSAL_INVALID'].includes(error?.code)) throw error;
                throw new MultihogStateError('The World Narrator returned an invalid ending. Retry the ending with the recorded NPC replies and rolls.',
                    'SCENE_CONCLUSION_INVALID', 502);
            }
            current();
            return checkpointNpcSceneGameplayStage(repository, { job, state: current(), key, input: safeInput, result, signal });
        },
        generate,
        validateRoll,
        rollOnce: (key, args, npcKey) => {
            current();
            if (typeof key !== 'string' || !/^(?:ending|witness:.+):dice:.+$/i.test(key)
                || !state.plan.segments.some(segment => segment.kind === 'npc' && key.endsWith(`:${npcKey}`))) reject();
            const prepared = validateRoll(args, npcKey);
            const id = 'call_' + digest([run.id, state.planChecksum, 'world-narrator-attempt', npcKey]).slice(0, 32);
            const toolCall = { id, name: 'RollTheDice', arguments: JSON.stringify(prepared), internal: 'gameplay-scene-roll-v1' };
            return stock.execute(prepared, { repository, job, toolCall, signal });
        },
    });
    if (!session || typeof session.dependencies !== 'function' || typeof session.finish !== 'function'
        || typeof session.validateWriterReply !== 'function' || typeof session.writerInstruction !== 'string') reject();
    return {
        dependencies: async (segmentIndex, responses) => {
            current();
            const result = await session.dependencies(segmentIndex, publicFacts(responses));
            const latest = current();
            const speaker = latest.plan.segments[segmentIndex];
            const expectedKeys = speaker?.kind === 'npc' ? speaker.dependsOnNpcKeys : null;
            if (!result || typeof result !== 'object' || Array.isArray(result) || !expectedKeys
                || Object.keys(result).sort().join(',') !== [...expectedKeys].sort().join(',')) reject();
            for (const key of expectedKeys) {
                const row = result[key];
                const text = publicStoredReply(latest, key, session.validateWriterReply);
                if (!row || Array.isArray(row) || Object.keys(row).sort().join(',') !== 'text' || row.text !== text) reject();
            }
            return result;
        },
        generate,
        writerInstruction: session.writerInstruction,
        validateWriterReply: text => validateActorReply(text, session.validateWriterReply, true),
        finish: async responses => {
            current();
            const result = await session.finish(publicFacts(responses));
            current();
            return renderGameplayScene(result, current(), ending, nativeEnding, session.validateWriterReply, prefix);
        },
    };
}

// The presence UI already limits the roster to this campaign's recent NPCs.
// A writer gets its own entry, named public beats and permitted predecessors.
export function gameplayScene(repository, run) {
    const hook = gameplayGroup(repository, run, 'npcScene');
    if (!hook) return null;
    const saved = readNpcSceneCheckpoint(repository, run.id);
    const { entries } = readPresentSceneNpcs(repository, { chatId: run.chatId });
    const candidates = entries.slice(0, 32).map(({ id, label }) => ({ id, label }));
    const sheets = Object.fromEntries(entries.slice(0, 32).map(row => [row.id, row.content.slice(0, 8192)]));
    const source = digest([run.promptSnapshot.checksum, candidates, sheets]);
    if (saved && saved.source !== source) {
        throw new MultihogStateError('The scene participants changed. Cancel the interrupted turn.', 'NPC_SCENE_CHECKPOINT_CONFLICT', 409);
    }
    if (!candidates.length) return null;
    const nativeEnding = sceneEndingContext(run.promptSnapshot);
    const choices = run.promptSnapshot.contributions.find(row => row.kind === 'cyoa');
    const ending = nativeEnding ?? { footer: false, choiceCount: choices?.choiceCount };
    const planner = saved ? null : createGameplayNpcScenePlan(repository, run, {
        candidates, ending: nativeEnding, options: { choicesEnabled: Boolean(choices) },
    });
    if (!saved && !planner) return null;
    return { planner, saved, async complete({ job, provider, profile, secrets, signal, diceTools, args }) {
        if (!saved) {
            const plan = planner.normalize(args);
            if (!plan.segments.some(row => row.kind === 'npc')) {
                return [...plan.segments.map(row => row.text), plan.choices, plan.footer].filter(Boolean).join('\n\n');
            }
            saveScenePart(repository, job, 'plan', {
                source, candidates, plan, planChecksum: digest(plan), identity: { deferredEnding: true },
            });
        }
        const state = readNpcSceneCheckpoint(repository, run.id);
        const action = run.promptSnapshot.chat.messages.find(row => row.id === run.userMessageId);
        const session = openGameplayNpcScene({
            repository, run, job, state, hook, provider, profile, secrets, signal, diceTools,
            ending, nativeEnding, sheets, playerAction: (action?.payload || action)?.mes, choiceRules: choices?.content,
        });
        const beats = new Map(state.plan.segments.filter(row => row.kind === 'narration').map(row => [row.id, row.text]));
        for (const [i, row] of state.plan.segments.entries()) {
            if (row.kind !== 'npc') continue;
            const current = assertNpcSceneCurrent(repository, job, state, signal);
            if (current.responses[row.npcKey]) continue;
            const predecessors = await session.dependencies(i, current.responses);
            const actor = candidates.find(candidate => candidate.id === row.npcKey);
            const messages = [
                { role: 'system', content: session.writerInstruction },
                { role: 'user', content: JSON.stringify({ actor, sheet: sheets[row.npcKey],
                    narration: row.visibleNarrationRefs.map(id => beats.get(id)), predecessors }) },
            ];
            const text = session.validateWriterReply((await session.generate(messages)).trim());
            saveScenePart(repository, job, 'speaker:' + row.npcKey, { text });
        }
        const current = assertNpcSceneCurrent(repository, job, state, signal);
        return session.finish(current.responses);
    } };
}
