import { jsonSyntaxHint } from '../../public/scripts/extensions/multihog/model-json-error.js';
import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { cleanToolCallMessage } from '../../public/scripts/extensions/multihog/memo-processor.js';
import {
    ASI_FEAT_LEVELS,
    LEVEL_UP_SECTION_TAGS,
    extractFocusedTrackerContext,
    formatCumulativeXpLine,
    isAsiFeatLevel,
} from '../../public/scripts/multihog/level-up-contract.js';
import { formatXpTablePromptBlock, normalizeXpForLevel } from '../../public/scripts/multihog/xp-progression.js';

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

function collectEnabledReferenceDocs(components) {
    const globalDocs = Array.isArray(components['global-config']?.value?.levelUpReferenceDocs)
        ? components['global-config'].value.levelUpReferenceDocs
        : [];
    const campaignDocs = Array.isArray(components['campaign-config']?.value?.campaignLevelUpReferenceDocs)
        ? components['campaign-config'].value.campaignLevelUpReferenceDocs
        : [];
    const collect = (docs, scopeLabel) => docs
        .filter(doc => doc && doc.enabled !== false && typeof doc.content === 'string' && doc.content.trim())
        .map(doc => ({
            id: String(doc.id || ''),
            scope: scopeLabel,
            title: String(doc.title || 'Untitled Reference'),
            content: doc.content.trim(),
            updatedAt: Number(doc.updatedAt || 0),
        }));
    return [...collect(globalDocs, 'Global'), ...collect(campaignDocs, 'Campaign')];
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

function formatFocusedTrackerContext(trackerValue) {
    const memo = String(trackerValue?.currentMemo || '');
    const focused = extractFocusedTrackerContext(memo);
    const parts = [];
    if (trackerValue?.playerCharacter?.name) {
        parts.push(`Player Character Name: ${String(trackerValue.playerCharacter.name).trim()}`);
    }
    if (focused.xp) parts.push(`[XP]\n${focused.xp}\n[/XP]`);
    if (focused.character) parts.push(`[CHARACTER]\n${focused.character}\n[/CHARACTER]`);
    if (focused.abilities) parts.push(`[ABILITIES]\n${focused.abilities}\n[/ABILITIES]`);
    if (focused.spells) parts.push(`[SPELLS]\n${focused.spells}\n[/SPELLS]`);
    if (focused.equipment) parts.push(`[EQUIPPED GEAR]\n${focused.equipment}\n[/EQUIPPED GEAR]`);
    if (focused.party) parts.push(`[PARTY]\n${focused.party}\n[/PARTY]`);
    if (focused.benchedParty) parts.push(`[BENCHED PARTY]\n${focused.benchedParty}\n[/BENCHED PARTY]`);
    return parts.join('\n\n') || '(Empty character/party tracker state.)';
}

function formatReferenceDocsBlock(docs) {
    if (!docs.length) return '';
    const rendered = docs.map(doc => `### [${doc.scope}] ${doc.title}\n${doc.content}`).join('\n\n---\n\n');
    return `<level_up_reference_documents>\nAUTHORITATIVE RULE OVERRIDE: When any attached reference document below covers class progression, HP, BAB/APR, skills, feats, ASI cadence, spellcasting, or party scaling, follow the reference document authoritatively over generic D&D defaults.\n\n${rendered}\n</level_up_reference_documents>`;
}

function buildPhase1Messages({ intent, focusedContext, playstyleSummary, referenceDocsBlock }) {
    const targetXpLine = formatCumulativeXpLine(intent.newLevel, intent.currentXp);
    const standardChoice = isAsiFeatLevel(intent.newLevel);
    const systemPrompt = `You are the dedicated Multihog Level-Up Agent. You handle character and party progression in isolation from the Narrator.
Return ONLY valid JSON matching the requested schema (no markdown fences around the JSON, no extra keys).

<progression_rules>
Target Transition: Level ${intent.previousLevel} -> Level ${intent.newLevel}
XP is cumulative. Keep the earned total intact across single- and multi-level advances. Use the next level's cumulative threshold as the denominator, capped at the Level 20 threshold.
${formatXpTablePromptBlock()}

Target [XP] Line After Level-Up: ${targetXpLine}
Standard ASI/Feat Milestone Levels: ${ASI_FEAT_LEVELS.join(', ')} (is Level ${intent.newLevel} a standard ASI/Feat level: ${standardChoice ? 'YES' : 'NO'}).

Compute rule-accurate progression for Level ${intent.newLevel} (or multi-level progression from ${intent.previousLevel} to ${intent.newLevel} if multiple levels were gained):
1. Max HP Gain: Roll or take average per class hit die + CON modifier; explicitly state the result (e.g. "+7 Max HP (d10 avg 6 + CON +1)"). Update current HP by the same max HP gain. HD = character level: set max HD to ${intent.newLevel} (\`HD: dX (current/${intent.newLevel})\`) and increase current HD by the number of levels gained.
2. Class Features: Grant new class features, spells/slots, or resource uses earned at Level ${intent.newLevel}.
3. BAB / APR & Combat Line: Update BAB per class progression. Recalculate Attacks Per Round (APR) — 2nd attack at BAB +8 (at -5), plus offhand if dual-wielding, max 3 attacks — and update Melee/Ranged attack totals on the Combat line.
4. Skill Points: Grant +(2 + INT mod, minimum 1) Skill Points per level gained -> distribute +1 each to that many Key Skills, strictly enforcing the cap: skill bonus <= ${intent.newLevel} + 3.
5. Feats: Record any acquired feats (whether chosen at a milestone, granted by a reference document, or gained via party sync) under \`Feats: Feat_Name (Effect)\` (comma-separated if multiple) directly below \`Traits:\` in \`CHARACTER\` and \`PARTY\`. NEVER mix feats into \`Traits:\` or \`Gear:\`. Omit the \`Feats:\` line entirely if a character has no feats.
6. Party Level Sync: If [PARTY] (or [BENCHED PARTY]) has members, advance them in lockstep with the player without adding explicit level numbers to their headers. In summaryMarkdown, list party member names and ONLY their deltas using:
   \`[Name]: +[X] HP | [new skill/skill pts./BAB/+ATTRIBUTE/HD/etc]\`
   Update their full [PARTY] stat sheets in updatedMemoSections.PARTY (preserving every existing member).

<choice_detection>
- Set requiresChoice = true if Level ${intent.newLevel} is an ASI/Feat milestone (${ASI_FEAT_LEVELS.join('/')}) OR if an attached reference document explicitly requires a player build choice (subclass, spell selection, talent, ASI, feat, etc.) at Level ${intent.newLevel}.
- When requiresChoice = true:
  - Include in choicePrompt a clear plain-text summary of Option A (+2 to one ability score), Option B (+1 to two ability scores), Option C (Take a feat + 4-6 recommended feats tailored to the character's class/playstyle), plus any choice required by attached reference docs.
  - Format the selectable choices at the bottom of summaryMarkdown as CYOA-style clickable buttons inside a single \`<choices>...</choices>\` block, using \`<button>...</button>\` (one option per button) and starting EVERY button label with a suitable emoji:
    - Include 2-3 tailored concrete Ability Score options (highlighting odd scores / resulting bonus changes in \`[...]\` brackets), e.g.:
      \`<button>🎯 Option A: +2 DEX (17 -> 19) — [+1 Ranged, +1 AC, +1 Reflex, +1 Stealth]</button>\`
      \`<button>🛡️ Option B: +1 DEX (17 -> 18) & +1 STR (13 -> 14) — [raises both odd scores to +4 DEX / +2 STR]</button>\`
    - Include 4-6 one-line feat buttons tailored to the character's class, weapons, and recent playstyle, each with a fitting emoji (\`🏹\`, \`⚔️\`, \`⚡\`, \`🔥\`, \`📖\`, \`❤️\`, \`🛡️\`, \`✨\`, \`🗡️\`), e.g.:
      \`<button>🏹 Option C — Feat: Rapid Shot — extra ranged attack at [-2]</button>\`
    - If an attached reference document defines a specific build/class/subclass/talent/spell choice at Level ${intent.newLevel}, include concrete \`<button>\` entries with fitting emojis inside \`<choices>\` for those choices as well.
  - Immediately after \`</choices>\`, end summaryMarkdown with: \`→ Click a choice above, or reply in chat to specify a different ASI split, name another feat, or ask about any option.\`
  - Populate precomputedGains with the deterministic gains already calculated (HP, features, BAB/APR, skills, partySyncDeltas).
  - Leave updatedMemoSections fields as empty strings "" if you want Phase 2 to apply everything together after the player chooses (or put baseline deterministic sections only — Phase 2 will finalize all sections).
- When requiresChoice = false:
  - Populate updatedMemoSections with the COMPLETE updated body (without outer [TAG][/TAG] wrappers) for every section that changed:
    - XP: MUST be \`${targetXpLine}\`
    - CHARACTER: Full updated [CHARACTER] body
    - PARTY: Full updated [PARTY] body (ONLY if party members exist/changed, otherwise "")
    - ABILITIES: Full updated [ABILITIES] body (ONLY if abilities exist/changed, otherwise "")
    - SPELLS: Full updated [SPELLS] body (ONLY if spells exist/changed, otherwise "")
  - Format summaryMarkdown cleanly starting with \`⬆ LEVEL UP — Now Level ${intent.newLevel}.\`, listing gains and Party Level Sync deltas.
</choice_detection>
</progression_rules>
${referenceDocsBlock ? `\n${referenceDocsBlock}` : ''}`;

    const userPrompt = `## TRANSITION
Level ${intent.previousLevel} -> Level ${intent.newLevel}
Observed [XP]: ${intent.currentXp}/${intent.xpThreshold} -> Updated [XP]: ${targetXpLine}

## CURRENT CHARACTER & PARTY STATE
${focusedContext}

## COMPACT PLAYSTYLE / RECENT ACTIVITY SUMMARY
${playstyleSummary}

Return the JSON object now.`;

    return [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];
}

function buildPhase2Messages({ intent, pending, focusedContext, playstyleSummary, referenceDocsBlock }) {
    const targetXpLine = formatCumulativeXpLine(pending.targetLevel, pending.currentXp ?? pending.rolledXp);
    const systemPrompt = `You are the dedicated Multihog Level-Up Agent resolving a pending level-up choice (Level ${pending.previousLevel} -> Level ${pending.targetLevel}).
Return ONLY valid JSON matching the requested schema (no markdown fences around the JSON, no extra keys).

<resolution_rules>
XP is cumulative. Keep the earned total intact across single- and multi-level advances. Use the next level's cumulative threshold as the denominator, capped at the Level 20 threshold.
${formatXpTablePromptBlock()}

Target [XP] Line After Level-Up: ${targetXpLine}
1. Inspect the player's message carefully:
   - If the player is asking a clarifying question about their options, feats, ability scores, or rules instead of committing a final build choice:
     - Set \`resolved: false\`.
     - Answer concisely and helpfully in \`replyMarkdown\`, reminding them of the remaining choice.
     - Set all keys in \`updatedMemoSections\` to \`""\`.
   - If the player is making a final build choice (e.g., choosing Option A/B/C, naming a feat, specifying ability scores, or answering a reference-doc choice):
     - Set \`resolved: true\`.
     - Apply the precomputed deterministic gains (HP, HD = character level so max HD = ${pending.targetLevel}, class features, BAB/APR, skill points enforcing cap <= ${pending.targetLevel} + 3, party sync) PLUS the player's chosen ASI/Feat/build pick.
     - Record any acquired feat(s) under \`Feats: Feat_Name (Effect)\` (comma-separated if multiple) directly below \`Traits:\` in \`CHARACTER\` (and \`PARTY\` if applicable) — NEVER mix feats into \`Traits:\` or \`Gear:\`, and omit \`Feats:\` when a character has no feats.
     - Recompute any derived totals affected by the choice (e.g., STR/DEX/CON modifiers, Melee/Ranged attack totals, AC, Saves, Skill bonuses, HP if CON changed, Spell DC if casting stat changed).
     - Populate \`updatedMemoSections\` with the COMPLETE updated section bodies (without outer [TAG][/TAG] wrappers):
       - XP: MUST be \`${targetXpLine}\`
       - CHARACTER: Full updated [CHARACTER] body
       - PARTY: Full updated [PARTY] body (if party members exist/changed, otherwise "")
       - ABILITIES: Full updated [ABILITIES] body (if abilities exist/changed, otherwise "")
       - SPELLS: Full updated [SPELLS] body (if spells exist/changed, otherwise "")
     - In \`replyMarkdown\`, output a concise applied-changes confirmation starting with \`⬆ LEVEL UP APPLIED — Level ${pending.targetLevel}\` so normal play can resume cleanly.
2. Follow any attached reference documents authoritatively over generic D&D defaults.
</resolution_rules>
${referenceDocsBlock ? `\n${referenceDocsBlock}` : ''}`;

    const userPrompt = `## PENDING LEVEL-UP STATE
${JSON.stringify({
        previousLevel: pending.previousLevel,
        targetLevel: pending.targetLevel,
        precomputedGains: pending.precomputedGains || {},
        choicePrompt: pending.choicePrompt || '',
        requiresChoiceReason: pending.requiresChoiceReason || '',
    }, null, 2)}

## CURRENT CHARACTER & PARTY STATE
${focusedContext}

## COMPACT PLAYSTYLE SUMMARY
${playstyleSummary}

## PLAYER MESSAGE
${intent.playerMessage.trim()}

Return the JSON object now.`;

    return [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];
}

/** Freeze focused Level-Up context while queueUtilityRun owns its synchronous SQLite transaction. */
export function buildLevelUpPayload(intent, _values, _main, { database, scope = 'campaign', chatId, components, inputRevisions }) {
    validateLevelUpIntent(intent, scope);
    const trackerValue = components.tracker?.value || {};
    const focusedContext = formatFocusedTrackerContext(trackerValue);
    const playstyleSummary = buildCompactPlaystyleSummary(database, chatId);
    const docs = collectEnabledReferenceDocs(components);
    const referenceDocsBlock = formatReferenceDocsBlock(docs);
    inputRevisions.tracker = components.tracker?.revision ?? 0;
    inputRevisions.levelUpDocs = checksum(docs.map(doc => ({ id: doc.id, scope: doc.scope, title: doc.title, updatedAt: doc.updatedAt })));

    if (intent.kind === 'level-up') {
        const { xp, nextLevelXp } = normalizeXpForLevel(intent.newLevel, intent.currentXp);
        const messages = buildPhase1Messages({ intent, focusedContext, playstyleSummary, referenceDocsBlock });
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
                rolledXp: xp,
                nextThreshold: nextLevelXp,
                jsonSchema: LEVEL_UP_PHASE1_SCHEMA,
            },
        };
    }

    const pending = trackerValue.pendingLevelUp;
    if (!pending || typeof pending !== 'object') {
        throw new MultihogStateError('No pending level-up exists for this campaign.', 'PENDING_LEVEL_UP_REQUIRED', 409);
    }
    const { xp, nextLevelXp } = normalizeXpForLevel(pending.targetLevel, pending.currentXp ?? pending.rolledXp);
    const messages = buildPhase2Messages({ intent, pending, focusedContext, playstyleSummary, referenceDocsBlock });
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
            rolledXp: xp,
            nextThreshold: nextLevelXp,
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
    if (!parsed.requiresChoice && !updatedMemoSections.CHARACTER && !updatedMemoSections.XP) {
        throw new MultihogStateError('Non-choice level-up must return updated CHARACTER or XP memo sections.', code, 422);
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
    if (parsed.resolved && !updatedMemoSections.CHARACTER && !updatedMemoSections.XP) {
        throw new MultihogStateError('Resolved level-up must return updated CHARACTER or XP memo sections.', code, 422);
    }
    return {
        targetLevel: Number(policy.targetLevel || 0) || null,
        resolved: parsed.resolved,
        appliedChoiceSummary: String(parsed.appliedChoiceSummary || '').trim(),
        replyMarkdown,
        updatedMemoSections,
    };
}
