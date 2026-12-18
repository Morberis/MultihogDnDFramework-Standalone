import { currentSuggestion } from './progression.js';
import { jsonSyntaxHint } from '../../public/scripts/extensions/multihog/model-json-error.js';
import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { cleanToolCallMessage } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { LEVEL_UP_SECTION_TAGS, formatXpBlockLine } from '../../public/scripts/multihog/level-up-contract.js';
import { guidance, guidanceText } from '../../public/scripts/multihog/progression-guidance.js';
import { formatXpTablePromptBlock, getNextLevelXp } from '../../public/scripts/multihog/xp-progression.js';

const checksum = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message, code = 'INVALID_LEVEL_UP_INTENT', status = 400) => {
    throw new MultihogStateError(message, code, status);
};

const LEVEL_UP_MEMO_SECTIONS_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: [...LEVEL_UP_SECTION_TAGS],
    properties: Object.fromEntries(LEVEL_UP_SECTION_TAGS.map(tag => [tag, { type: 'string' }])),
};

const LEVEL_UP_PHASE1_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['requiresChoice', 'requiresChoiceReason', 'precomputedGains', 'choicePrompt', 'summaryMarkdown', 'updatedMemoSections'],
    properties: {
        requiresChoice: { type: 'boolean' },
        requiresChoiceReason: { type: 'string' },
        precomputedGains: {
            type: 'object',
            additionalProperties: false,
            required: ['hpGainSummary', 'newFeatures', 'babAndAprSummary', 'skillPointsSummary', 'partySyncDeltas'],
            properties: {
                hpGainSummary: { type: 'string' },
                newFeatures: { type: 'array', items: { type: 'string' } },
                babAndAprSummary: { type: 'string' },
                skillPointsSummary: { type: 'string' },
                partySyncDeltas: { type: 'array', items: { type: 'string' } },
            },
        },
        choicePrompt: { type: 'string' },
        summaryMarkdown: { type: 'string' },
        updatedMemoSections: LEVEL_UP_MEMO_SECTIONS_SCHEMA,
    },
};

const LEVEL_UP_PHASE2_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['resolved', 'appliedChoiceSummary', 'replyMarkdown', 'updatedMemoSections'],
    properties: {
        resolved: { type: 'boolean' },
        appliedChoiceSummary: { type: 'string' },
        replyMarkdown: { type: 'string' },
        updatedMemoSections: LEVEL_UP_MEMO_SECTIONS_SCHEMA,
    },
};

export function validateLevelUpIntent(intent, scope = 'campaign') {
    if (scope !== 'campaign') fail('Level-Up Agent requires campaign scope.');
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)) fail('A Level-Up intent object is required.');
    if (intent.kind === 'level-up') {
        const allowed = ['kind', 'previousLevel', 'newLevel', 'currentXp', 'xpThreshold', 'rolledXp', 'nextThreshold'];
        if (Object.keys(intent).some(key => !allowed.includes(key))) fail('Unexpected fields in level-up intent.');
        if (!Number.isSafeInteger(intent.previousLevel) || intent.previousLevel < 1 || intent.previousLevel > 19) {
            fail('previousLevel must be an integer between 1 and 19.');
        }
        if (!Number.isSafeInteger(intent.newLevel) || intent.newLevel <= intent.previousLevel || intent.newLevel > 20) {
            fail('newLevel must be an integer greater than previousLevel up to 20.');
        }
        for (const key of ['currentXp', 'rolledXp']) {
            if (!Number.isSafeInteger(intent[key]) || intent[key] < 0) fail(`${key} must be a non-negative integer.`);
        }
        for (const key of ['xpThreshold', 'nextThreshold']) {
            if (!Number.isSafeInteger(intent[key]) || intent[key] <= 0) fail(`${key} must be a positive integer.`);
        }
        return;
    }
    if (intent.kind === 'level-up-resolve') {
        const allowed = ['kind', 'playerMessage'];
        if (Object.keys(intent).some(key => !allowed.includes(key))) fail('Unexpected fields in level-up-resolve intent.');
        if (typeof intent.playerMessage !== 'string' || !intent.playerMessage.trim()
            || Buffer.byteLength(intent.playerMessage) > 8 * 1024
            || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(intent.playerMessage)) {
            fail('Level-Up choice resolution requires a bounded player message.');
        }
        return;
    }
    fail('Unsupported Level-Up intent kind.');
}

function buildCompactPlaystyleSummary(database, chatId) {
    const rows = database.prepare(`
        SELECT payload_json FROM chat_messages
        WHERE chat_id = ?
        ORDER BY ordinal DESC
        LIMIT 20
    `).all(chatId).reverse();
    const lines = [];
    let totalChars = 0;
    const recent = [];
    for (const row of rows) {
        let payload;
        try { payload = JSON.parse(row.payload_json); } catch { continue; }
        if (!payload || payload.is_system || payload.extra?.multihogLevelUp) continue;
        const text = cleanToolCallMessage(String(payload.mes || payload.content || '')).trim();
        if (!text) continue;
        recent.push({ role: payload.is_user ? 'Player' : (payload.name || 'Narrator'), text });
    }
    for (const item of recent.slice(-5)) {
        const snippet = item.text.length > 320 ? `${item.text.slice(0, 317)}...` : item.text;
        const line = `${item.role}: ${snippet}`;
        if (totalChars + line.length > 1_600) break;
        lines.push(line);
        totalChars += line.length;
    }
    return lines.join('\n\n') || '(No recent narrative activity recorded yet.)';
}

function advancementMessages({ actor, memo, playstyle, docs, mode, pending, intent }) {
    const allocation = {
        automatic: 'Allocate rewards now. Set requiresChoice false.',
        manual: 'Ask the player to allocate the rewards directly. Set requiresChoice true.',
        assisted: 'Give editable options and ask the player to choose or customize. Set requiresChoice true.',
    };
    const task = pending
        ? 'Resolve the player reply against the pending proposal. If unclear set resolved false and ask for clarification. Provide replyMarkdown and appliedChoiceSummary.'
        : allocation[mode];
    return [{ role: 'system', content: [
        'You are the Multihog Level-Up Agent. Advance ONLY the named actor, one level. The complete editable memo is canon. Keep explicit exceptions, invented abilities, arbitrary fields, all other actors and unrelated wording intact. Never infer a missing track or force a BAB update. Suggestions are advisory. INT changes affect future budgets only. Apply permanent CON changes once to available original pre-CON HP contributions, minimum 1 per level including the new level with final CON. Preserve damage and use recorded rolls. Do not change earned XP.',
        actor.reverse ? 'Return to previousLevel. Undo only benefits from newLevel using the recorded gains. Keep later unrelated edits. Set requiresChoice false.' : task,
        'Return JSON matching the schema. For updatedMemoSections return full changed section bodies without wrappers and empty strings for unchanged sections. Update level and threshold in place. Only update XP section for player. Never synchronize the party. Include a concise summaryMarkdown and precomputedGains in phase one. For a choice keep sections empty and supply choicePrompt with <choices><button> and an emoji for each editable option.',
        'When adding a feat to a conventional sheet use Feats: Feat_Name (Effect). NEVER mix feats into `Traits:` or `Gear:`. Respect existing custom syntax.',
        formatXpTablePromptBlock(),
        actor.player && formatXpBlockLine({ level: actor.reverse ? actor.previousLevel : actor.newLevel,
            currentXp: actor.currentXp, xpThreshold: getNextLevelXp(actor.reverse ? actor.previousLevel : actor.newLevel) }),
        guidanceText(docs),
    ].filter(Boolean).join('\n\n') }, { role: 'user', content: [
        'Actor and suggested changes: ' + JSON.stringify(actor),
        'Current memo\n' + memo, 'Recent play\n' + playstyle,
        pending && 'Pending proposal ' + JSON.stringify(pending),
        intent.playerMessage,
    ].filter(Boolean).join('\n\n') }];
}

export function buildLevelUpPayload(intent, _values, _main, { database, scope = 'campaign', chatId, components, inputRevisions }) {
    validateLevelUpIntent(intent, scope);
    const trackerValue = components.tracker?.value || {};
    const config = components['campaign-config']?.value?.progressionSettings || {};
    const actor = currentSuggestion(trackerValue, trackerValue.progressionQueue?.[0] || { player: true, newLevel: intent.newLevel ?? trackerValue.pendingLevelUp?.targetLevel,
        currentXp: intent.currentXp ?? trackerValue.pendingLevelUp?.currentXp });
    const key = actor.player ? 'player' : actor.actorId;
    const mode = config.actors?.[key]?.mode || (actor.player ? 'assisted' : 'automatic');
    const docs = intent.kind === 'level-up-resolve' ? [] : guidance(components['global-config']?.value?.progressionLibrary, config, key);
    const messages = advancementMessages({ actor: { ...actor, label: trackerValue.memoActorBindings?.[key]?.label || actor.label },
        memo: trackerValue.currentMemo, playstyle: buildCompactPlaystyleSummary(database, chatId), docs, mode,
        pending: intent.kind === 'level-up-resolve' && trackerValue.pendingLevelUp, intent });
    inputRevisions.tracker = components.tracker?.revision ?? 0;
    inputRevisions.levelUpDocs = checksum(docs.map(doc => ({ id: doc.id, scope: doc.scope, title: doc.title, updatedAt: doc.updatedAt })));

    if (intent.kind === 'level-up') {
        return {
            messages,
            tools: [],
            policy: {
                macroExpansion: 'literal',
                outputCleanup: 'none',
                providerStreaming: true,
                structuredOutput: 'prefer',
                schemaName: 'multihog_level_up',
                strictSchema: true,
                resultContract: 'level-up-v1',
                targetLevel: intent.newLevel,
                previousLevel: intent.previousLevel,
                rolledXp: actor.currentXp,
                nextThreshold: getNextLevelXp(actor.reverse ? actor.previousLevel : actor.newLevel),
                jsonSchema: LEVEL_UP_PHASE1_SCHEMA,
            },
        };
    }

    const pending = trackerValue.pendingLevelUp;
    if (!pending || typeof pending !== 'object') {
        throw new MultihogStateError('No pending level-up exists for this campaign.', 'PENDING_LEVEL_UP_REQUIRED', 409);
    }
    return {
        messages,
        tools: [],
        policy: {
            macroExpansion: 'literal',
            outputCleanup: 'none',
            providerStreaming: true,
            structuredOutput: 'prefer',
            schemaName: 'multihog_level_up_resolve',
            strictSchema: true,
            resultContract: 'level-up-resolve-v1',
            targetLevel: Number(pending.targetLevel),
            previousLevel: Number(pending.previousLevel),
            rolledXp: actor.currentXp,
            nextThreshold: getNextLevelXp(actor.reverse ? actor.previousLevel : actor.newLevel),
            jsonSchema: LEVEL_UP_PHASE2_SCHEMA,
        },
    };
}

function parseJsonObject(raw, code) {
    const text = String(raw || '').trim();
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new MultihogStateError('Return a complete JSON object enclosed in braces, using the fields in the Level-Up prompt.', code, 422);
    let parsed;
    try { parsed = JSON.parse(match[0]); } catch (error) {
        throw new MultihogStateError(`Level-Up Agent output: ${jsonSyntaxHint(error)}`, code, 422);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new MultihogStateError('Level-Up Agent output must be a JSON object.', code, 422);
    }
    return parsed;
}

function normalizeMemoSections(rawSections, code) {
    const source = rawSections && typeof rawSections === 'object' && !Array.isArray(rawSections) ? rawSections : {};
    const out = {};
    for (const tag of LEVEL_UP_SECTION_TAGS) {
        const val = source[tag];
        if (val !== undefined && typeof val !== 'string') {
            throw new MultihogStateError(`Level-Up Agent section ${tag} must be a string.`, code, 422);
        }
        out[tag] = typeof val === 'string' ? val.trim() : '';
    }
    return out;
}

function normalizeStringArray(value) {
    return Array.isArray(value) ? value.map(item => String(item || '').trim()).filter(Boolean) : [];
}

/** Validate and normalize Phase 1 Level-Up output. */
export function parseLevelUpOutput(content, policy = {}) {
    const code = 'INVALID_LEVEL_UP_OUTPUT';
    if (typeof content !== 'string' || !content.trim() || content.length > 100_000) {
        throw new MultihogStateError('Return a nonempty Level-Up JSON object of at most 100,000 characters.', code, 422);
    }
    const parsed = parseJsonObject(content, code);
    if (typeof parsed.requiresChoice !== 'boolean') {
        throw new MultihogStateError('Level-Up Agent output requires a boolean requiresChoice flag.', code, 422);
    }
    const summaryMarkdown = String(parsed.summaryMarkdown || '').trim();
    if (!summaryMarkdown) {
        throw new MultihogStateError('Level-Up Agent output requires summaryMarkdown.', code, 422);
    }
    const updatedMemoSections = normalizeMemoSections(parsed.updatedMemoSections, code);
    if (!parsed.requiresChoice && !Object.values(updatedMemoSections).some(Boolean)) {
        throw new MultihogStateError('Non-choice level-up must return a changed memo section.', code, 422);
    }
    const gains = parsed.precomputedGains && typeof parsed.precomputedGains === 'object' ? parsed.precomputedGains : {};
    return {
        targetLevel: Number(policy.targetLevel || 0) || null,
        requiresChoice: parsed.requiresChoice,
        requiresChoiceReason: String(parsed.requiresChoiceReason || '').trim(),
        precomputedGains: {
            hpGainSummary: String(gains.hpGainSummary || '').trim(),
            newFeatures: normalizeStringArray(gains.newFeatures),
            babAndAprSummary: String(gains.babAndAprSummary || '').trim(),
            skillPointsSummary: String(gains.skillPointsSummary || '').trim(),
            partySyncDeltas: normalizeStringArray(gains.partySyncDeltas),
        },
        choicePrompt: String(parsed.choicePrompt || '').trim(),
        summaryMarkdown,
        updatedMemoSections,
    };
}

/** Validate and normalize Phase 2 Level-Up choice resolution output. */
export function parseLevelUpResolveOutput(content, policy = {}) {
    const code = 'INVALID_LEVEL_UP_OUTPUT';
    if (typeof content !== 'string' || !content.trim() || content.length > 100_000) {
        throw new MultihogStateError('Return a nonempty Level-Up JSON object of at most 100,000 characters.', code, 422);
    }
    const parsed = parseJsonObject(content, code);
    if (typeof parsed.resolved !== 'boolean') {
        throw new MultihogStateError('Level-Up resolution output requires a boolean resolved flag.', code, 422);
    }
    const replyMarkdown = String(parsed.replyMarkdown || '').trim();
    if (!replyMarkdown) {
        throw new MultihogStateError('Level-Up resolution output requires replyMarkdown.', code, 422);
    }
    const updatedMemoSections = normalizeMemoSections(parsed.updatedMemoSections, code);
    if (parsed.resolved && !Object.values(updatedMemoSections).some(Boolean)) {
        throw new MultihogStateError('Resolved level-up must return a changed memo section.', code, 422);
    }
    return {
        targetLevel: Number(policy.targetLevel || 0) || null,
        resolved: parsed.resolved,
        appliedChoiceSummary: String(parsed.appliedChoiceSummary || '').trim(),
        replyMarkdown,
        updatedMemoSections,
    };
}
