/**
 * Pure Jagged Alliance / Total War-style combat autoresolve helpers for
 * Map Evolution. Shared by the server executor and Vitest unit tests.
 * No browser or Node-only imports.
 */

import { secureRollDie } from '../../multihog/dice-engine.js';
import {
    assetOccupiesMap,
    normalizeDungeonMapDocument,
    resolveAssetEffectiveArea,
} from './dungeon-reality.js';

export const RESOLVE_CLASH_TOOL_NAME = 'ResolveClash';
export const MAX_CLASH_TOOL_ROUNDS = 2;

export const CLASH_QUALITY_TIERS = Object.freeze(['rabble', 'irregular', 'trained', 'veteran', 'elite']);
export const CLASH_FORTIFICATIONS = Object.freeze(['none', 'light', 'barricaded', 'fortified']);
export const CLASH_TACTICAL_EDGES = Object.freeze(['attacker_ambush', 'attacker_edge', 'even', 'defender_edge', 'defender_ambush']);
export const CLASH_ENGAGEMENTS = Object.freeze(['skirmish', 'assault', 'desperate']);

const QUALITY_MULT = Object.freeze({
    rabble: 0.6,
    irregular: 0.85,
    trained: 1.0,
    veteran: 1.3,
    elite: 1.65,
});
const FORT_DEFENSE_BONUS = Object.freeze({
    none: 0,
    light: 1,
    barricaded: 2,
    fortified: 3,
});
const FORT_LETHALITY_MULT = Object.freeze({
    none: 1.0,
    light: 0.85,
    barricaded: 0.7,
    fortified: 0.55,
});
const TACTICAL_ATTACKER_BONUS = Object.freeze({
    attacker_ambush: 3,
    attacker_edge: 1,
    even: 0,
    defender_edge: -1,
    defender_ambush: -3,
});
const NON_LIVING_STATES = new Set(['DEAD', 'DESTROYED', 'LEFT', 'REMOVED']);

// [killPct, woundPct] indexed by [role][engagement]
const OUTCOME_RATES = Object.freeze({
    decisive_win: {
        skirmish: [3, 12],
        assault: [8, 22],
        desperate: [14, 30],
    },
    costly_win: {
        skirmish: [10, 25],
        assault: [18, 32],
        desperate: [28, 38],
    },
    stalemate: {
        skirmish: [10, 25],
        assault: [22, 34],
        desperate: [32, 38],
    },
    costly_loss: {
        skirmish: [18, 32],
        assault: [32, 38],
        desperate: [45, 36],
    },
    decisive_loss: {
        skirmish: [30, 38],
        assault: [52, 34],
        desperate: [72, 24],
    },
});

export const RESOLVE_CLASH_TOOL = Object.freeze({
    type: 'function',
    function: {
        name: RESOLVE_CLASH_TOOL_NAME,
        description: 'Resolve an off-screen combat clash, raid, ambush, or assault using server RNG (Total War / Jagged Alliance autoresolve). Headcounts are read authoritatively from the current map. Call this BEFORE emitting final JSON whenever living forces fight; honor the exact returned outcome, killed counts, wounds, and morale.',
        parameters: {
            type: 'object',
            properties: {
                attacker_ids: {
                    type: 'array',
                    description: '1 to 6 exact living CREATURE or GROUP asset IDs on this map initiating the clash.',
                    items: { type: 'string' },
                },
                defender_ids: {
                    type: 'array',
                    description: '1 to 6 exact living CREATURE or GROUP asset IDs on this map defending.',
                    items: { type: 'string' },
                },
                attacker_quality: {
                    type: 'string',
                    enum: [...CLASH_QUALITY_TIERS],
                    description: 'Fighting quality of the attacking side.',
                },
                defender_quality: {
                    type: 'string',
                    enum: [...CLASH_QUALITY_TIERS],
                    description: 'Fighting quality of the defending side.',
                },
                fortification: {
                    type: 'string',
                    enum: [...CLASH_FORTIFICATIONS],
                    description: 'Physical cover/defense held by the defenders (none, light, barricaded, fortified).',
                },
                tactical_edge: {
                    type: 'string',
                    enum: [...CLASH_TACTICAL_EDGES],
                    description: 'Optional tactical advantage before contact (default "even").',
                },
                engagement: {
                    type: 'string',
                    enum: [...CLASH_ENGAGEMENTS],
                    description: 'Commitment level: skirmish (probing/brief), assault (pressed attack), or desperate (all-out/cornered).',
                },
                objective: {
                    type: 'string',
                    description: 'Short description of what the clash contests (1-120 chars), e.g. "breach the north gatehouse".',
                },
            },
            required: ['attacker_ids', 'defender_ids', 'attacker_quality', 'defender_quality', 'fortification', 'engagement', 'objective'],
            additionalProperties: false,
        },
    },
});

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function cleanIdList(raw) {
    if (!Array.isArray(raw)) return null;
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        const id = typeof item === 'string' ? item.trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
    }
    return out;
}

/** Canonical unordered pair key per side so validation retries cannot reroll the same clash. */
export function clashPairKey(attackerIds, defenderIds) {
    const att = (Array.isArray(attackerIds) ? attackerIds : []).map(id => String(id || '').trim()).filter(Boolean).sort();
    const def = (Array.isArray(defenderIds) ? defenderIds : []).map(id => String(id || '').trim()).filter(Boolean).sort();
    return `${att.join(',')}::${def.join(',')}`;
}

function headcountOf(asset) {
    return Number.isInteger(asset?.count) && asset.count > 0 ? asset.count : 1;
}

function resolveSideCasualties({
    startingCount,
    role,
    engagement,
    fortMult = 1.0,
    rollDie,
}) {
    const [baseKill, baseWound] = OUTCOME_RATES[role][engagement];
    const killPct = clamp(Math.round(baseKill * fortMult), 0, 95);
    const woundPct = clamp(Math.round(baseWound * (fortMult < 1 ? (1 + (1 - fortMult) * 0.4) : 1)), 0, 100 - killPct);

    let killed = 0;
    let wounded = 0;

    if (startingCount === 1) {
        const roll = rollDie(100);
        let soloKillPct = 0;
        let soloWoundPct = 0;
        if (role === 'decisive_loss') {
            soloKillPct = engagement === 'skirmish' ? 20 : engagement === 'assault' ? 48 : 68;
            soloWoundPct = 100 - soloKillPct;
        } else if (role === 'costly_loss') {
            soloKillPct = engagement === 'skirmish' ? 0 : engagement === 'assault' ? 14 : 42;
            soloWoundPct = engagement === 'skirmish' ? 75 : 100 - soloKillPct;
        } else if (role === 'stalemate') {
            soloKillPct = engagement === 'desperate' ? 15 : 0;
            soloWoundPct = engagement === 'skirmish' ? 45 : 70;
        } else if (role === 'costly_win') {
            soloKillPct = 0;
            soloWoundPct = engagement === 'skirmish' ? 40 : 65;
        } else {
            soloKillPct = 0;
            soloWoundPct = engagement === 'desperate' ? 35 : 15;
        }
        soloKillPct = Math.round(soloKillPct * fortMult);
        if (roll <= soloKillPct) killed = 1;
        else if (roll <= soloKillPct + soloWoundPct) wounded = 1;
    } else {
        for (let i = 0; i < startingCount; i++) {
            const roll = rollDie(100);
            if (roll <= killPct) killed++;
            else if (roll <= killPct + woundPct) wounded++;
        }
        // Keep outcome bands faithful for multi-fighter clashes.
        if (role === 'decisive_loss' && killed + wounded === 0) {
            if (engagement === 'skirmish') wounded = 1;
            else killed = 1;
        } else if (role === 'costly_win') {
            if (killed + wounded === 0) wounded = 1;
            const maxWinKilled = Math.max(1, Math.floor(startingCount * 0.45));
            if (killed > maxWinKilled) {
                wounded = Math.min(startingCount - maxWinKilled, wounded + (killed - maxWinKilled));
                killed = maxWinKilled;
            }
        } else if (role === 'decisive_win') {
            const maxDecisiveKilled = Math.floor(startingCount * 0.15);
            if (killed > maxDecisiveKilled) {
                wounded = Math.min(startingCount - maxDecisiveKilled, wounded + (killed - maxDecisiveKilled));
                killed = maxDecisiveKilled;
            }
        }
    }

    killed = clamp(killed, 0, startingCount);
    wounded = clamp(wounded, 0, startingCount - killed);
    const surviving_count = startingCount - killed;
    const morale = role === 'decisive_win' ? 'steady'
        : role === 'decisive_loss' ? 'broken'
            : role === 'costly_loss' ? 'shaken'
                : 'pressed';
    return { killed, wounded, surviving_count, morale };
}

function outcomeRoles(outcome) {
    if (outcome === 'decisive_attacker') return ['decisive_win', 'decisive_loss'];
    if (outcome === 'costly_attacker') return ['costly_win', 'costly_loss'];
    if (outcome === 'stalemate') return ['stalemate', 'stalemate'];
    if (outcome === 'costly_defender') return ['costly_loss', 'costly_win'];
    return ['decisive_loss', 'decisive_win'];
}

function describeOutcome(outcome, attNames, defNames, objective) {
    const att = attNames.join(', ');
    const def = defNames.join(', ');
    switch (outcome) {
        case 'decisive_attacker': return `${att} decisively overwhelmed ${def} (${objective}).`;
        case 'costly_attacker': return `${att} forced back ${def} at notable cost (${objective}).`;
        case 'stalemate': return `${att} and ${def} fought to a costly stalemate (${objective}).`;
        case 'costly_defender': return `${def} repelled ${att} at notable cost (${objective}).`;
        default: return `${def} decisively broke ${att} (${objective}).`;
    }
}

/** Validate and resolve a `ResolveClash` tool invocation using authoritative map headcounts. */
export function executeResolveClash(rawArgs, document, {
    frozenAreaIds = [],
    rollDie = secureRollDie,
    clashId = 'clash-1',
} = {}) {
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
        return { ok: false, error: 'Supply a JSON object with attacker_ids, defender_ids, qualities, fortification, engagement, and objective.' };
    }
    const attackerIds = cleanIdList(rawArgs.attacker_ids);
    const defenderIds = cleanIdList(rawArgs.defender_ids);
    if (!attackerIds || attackerIds.length < 1 || attackerIds.length > 6) {
        return { ok: false, error: '"attacker_ids" must be an array of 1 to 6 unique asset IDs.' };
    }
    if (!defenderIds || defenderIds.length < 1 || defenderIds.length > 6) {
        return { ok: false, error: '"defender_ids" must be an array of 1 to 6 unique asset IDs.' };
    }
    const overlap = attackerIds.find(id => defenderIds.includes(id));
    if (overlap) {
        return { ok: false, error: `Asset "${overlap}" cannot appear on both attacker_ids and defender_ids.` };
    }
    const attackerQuality = String(rawArgs.attacker_quality || '').trim().toLowerCase();
    const defenderQuality = String(rawArgs.defender_quality || '').trim().toLowerCase();
    const fortification = String(rawArgs.fortification || '').trim().toLowerCase();
    const tacticalEdge = String(rawArgs.tactical_edge || 'even').trim().toLowerCase();
    const engagement = String(rawArgs.engagement || '').trim().toLowerCase();
    const objective = String(rawArgs.objective || '').trim();
    if (!CLASH_QUALITY_TIERS.includes(attackerQuality)) {
        return { ok: false, error: `Invalid attacker_quality "${attackerQuality}". Use one of: ${CLASH_QUALITY_TIERS.join(', ')}.` };
    }
    if (!CLASH_QUALITY_TIERS.includes(defenderQuality)) {
        return { ok: false, error: `Invalid defender_quality "${defenderQuality}". Use one of: ${CLASH_QUALITY_TIERS.join(', ')}.` };
    }
    if (!CLASH_FORTIFICATIONS.includes(fortification)) {
        return { ok: false, error: `Invalid fortification "${fortification}". Use one of: ${CLASH_FORTIFICATIONS.join(', ')}.` };
    }
    if (!CLASH_TACTICAL_EDGES.includes(tacticalEdge)) {
        return { ok: false, error: `Invalid tactical_edge "${tacticalEdge}". Use one of: ${CLASH_TACTICAL_EDGES.join(', ')}.` };
    }
    if (!CLASH_ENGAGEMENTS.includes(engagement)) {
        return { ok: false, error: `Invalid engagement "${engagement}". Use one of: ${CLASH_ENGAGEMENTS.join(', ')}.` };
    }
    if (!objective || objective.length > 120) {
        return { ok: false, error: '"objective" must be a non-empty string up to 120 characters.' };
    }

    const normalized = normalizeDungeonMapDocument(structuredClone(document), document?.site);
    const frozenSet = new Set((Array.isArray(frozenAreaIds) ? frozenAreaIds : []).filter(Boolean));
    const lookupSide = (ids, sideLabel) => {
        const assets = [];
        for (const id of ids) {
            const asset = normalized.assets.find(item => item.id === id);
            if (!asset) return { error: `${sideLabel} asset "${id}" was not found on this map.` };
            if (!['CREATURE', 'GROUP'].includes(asset.kind)) {
                return { error: `${sideLabel} asset "${id}" is ${asset.kind}; only living CREATURE or GROUP assets can clash.` };
            }
            if (!assetOccupiesMap(asset) || NON_LIVING_STATES.has(String(asset.state || '').toUpperCase())) {
                return { error: `${sideLabel} asset "${id}" is ${asset.state} and cannot fight.` };
            }
            const area = resolveAssetEffectiveArea(normalized, asset);
            if (area && frozenSet.has(area.id)) {
                return { error: `PLAYER_BUBBLE_FROZEN: ${sideLabel} asset "${id}" is inside frozen area "${area.id}".` };
            }
            assets.push(asset);
        }
        return { assets };
    };

    const attLookup = lookupSide(attackerIds, 'Attacker');
    if (attLookup.error) return { ok: false, error: attLookup.error };
    const defLookup = lookupSide(defenderIds, 'Defender');
    if (defLookup.error) return { ok: false, error: defLookup.error };

    const attCount = attLookup.assets.reduce((sum, asset) => sum + headcountOf(asset), 0);
    const defCount = defLookup.assets.reduce((sum, asset) => sum + headcountOf(asset), 0);
    const attPower = attCount * QUALITY_MULT[attackerQuality];
    const defPower = defCount * QUALITY_MULT[defenderQuality];
    const ratioMod = clamp(Math.round(4 * Math.log2(attPower / defPower)), -6, 6);
    const edgeMod = TACTICAL_ATTACKER_BONUS[tacticalEdge];
    const fortMod = FORT_DEFENSE_BONUS[fortification];
    const netMod = clamp(ratioMod + edgeMod - fortMod, -9, 9);

    const attDice = [rollDie(6), rollDie(6)];
    const defDice = [rollDie(6), rollDie(6)];
    const attTotal = attDice[0] + attDice[1];
    const defTotal = defDice[0] + defDice[1];
    const margin = (attTotal - defTotal) + netMod;
    const outcome = margin >= 5 ? 'decisive_attacker'
        : margin >= 2 ? 'costly_attacker'
            : margin >= -1 ? 'stalemate'
                : margin >= -4 ? 'costly_defender'
                    : 'decisive_defender';

    const [attRole, defRole] = outcomeRoles(outcome);
    const attCas = resolveSideCasualties({ startingCount: attCount, role: attRole, engagement, fortMult: 1.0, rollDie });
    const defCas = resolveSideCasualties({ startingCount: defCount, role: defRole, engagement, fortMult: FORT_LETHALITY_MULT[fortification], rollDie });

    const summary = describeOutcome(
        outcome,
        attLookup.assets.map(a => a.name),
        defLookup.assets.map(a => a.name),
        objective,
    );
    const receipt = {
        clash_id: clashId,
        objective,
        engagement,
        fortification,
        tactical_edge: tacticalEdge,
        rolls: {
            attacker_dice: attDice,
            attacker_total: attTotal,
            defender_dice: defDice,
            defender_total: defTotal,
            ratio_mod: ratioMod,
            edge_mod: edgeMod,
            fort_mod: -fortMod,
            net_mod: netMod,
            margin,
        },
        outcome,
        summary,
        attacker: {
            asset_ids: attackerIds,
            quality: attackerQuality,
            starting_count: attCount,
            ...attCas,
        },
        defender: {
            asset_ids: defenderIds,
            quality: defenderQuality,
            starting_count: defCount,
            ...defCas,
        },
        binding_instruction: `Apply these exact outcomes in your JSON operations: attacker killed=${attCas.killed} (surviving=${attCas.surviving_count}, wounded=${attCas.wounded}, morale=${attCas.morale}); defender killed=${defCas.killed} (surviving=${defCas.surviving_count}, wounded=${defCas.wounded}, morale=${defCas.morale}). Set DEAD if surviving reaches 0, reduce count to surviving otherwise, and record wounds/morale in detail.`,
    };
    return { ok: true, receipt };
}

/** Format already-resolved clash receipts into a correction prompt so retries cannot reroll or ignore them. */
export function formatClashReceiptsForCorrection(receipts) {
    if (!Array.isArray(receipts) || !receipts.length) return '';
    const lines = receipts.map(r =>
        `- ${r.clash_id} (${r.objective}): ${r.outcome} (margin ${r.rolls.margin >= 0 ? '+' : ''}${r.rolls.margin}, att ${r.rolls.attacker_total} vs def ${r.rolls.defender_total}, net ${r.rolls.net_mod >= 0 ? '+' : ''}${r.rolls.net_mod}) — `
        + `attacker [${r.attacker.asset_ids.join(', ')}]: killed ${r.attacker.killed}, wounded ${r.attacker.wounded}, surviving ${r.attacker.surviving_count}, morale ${r.attacker.morale}; `
        + `defender [${r.defender.asset_ids.join(', ')}]: killed ${r.defender.killed}, wounded ${r.defender.wounded}, surviving ${r.defender.surviving_count}, morale ${r.defender.morale}.`,
    );
    return `\n\nRESOLVED CLASHES (BINDING — DO NOT REROLL OR OVERRIDE)\n${lines.join('\n')}`;
}
