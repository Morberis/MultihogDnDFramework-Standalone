import { createHash } from 'node:crypto';
import { allocateAwards } from '../../public/scripts/multihog/xp-awards.js';
import { resolveCampaignPlayer } from '../../public/scripts/extensions/multihog/src/state/player-identity.js';
import { benchReward, suggestLevel } from '../../public/scripts/multihog/progression.js';
import { getNextLevelXp } from '../../public/scripts/multihog/xp-progression.js';
import { findMemoActorId } from '../../public/scripts/multihog/memo-actor-identity.js';
import { secureRollDie } from '../../public/scripts/multihog/dice-engine.js';
import { memoActors } from './memo-actors.js';
import { readVariantEffect, recordComponentEffect, recordProgression } from './variant-effects.js';
import { recordLifecycleEvent } from './lifecycle-events.js';
import { recordTrackerHistory } from './tracker-history.js';
import { HISTORY_RETENTION_BYTES } from '../user-state/history-retention.js';
import { ChatStateError } from '../chat-state/errors.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const xpPattern = /\b(?:XP|Total)\s*:\s*(\d+(?:,\d{3})*)|\bLevel\s+\d+\s*:\s*([\d,]+)\s*\//i;
const earnedPattern = /(?:^|\n)XP from awards: ([+-]?\d+)\b/i;
const levelPattern = /\bLevel\s*:?\s*(\d+)\b/i;

export function progressionRoster(tracker, playerId, narratorPlayerName) {
    const memo = tracker.currentMemo || '';
    const actors = memoActors(tracker).filter(a => a.tag !== 'COMBAT');
    const result = [];
    for (const tag of ['CHARACTER', 'PARTY', 'BENCHED PARTY']) {
        const block = memo.match(new RegExp('\\[' + tag + '\\]([\\s\\S]*?)\\[/' + tag + '\\]', 'i'));
        if (!block) continue;
        const body = block[1].trim();
        const lines = body.split('\n');
        const offset = block.index + tag.length + 2 + block[1].indexOf(body);
        const members = actors.filter(a => a.tag === tag);
        const player = tag === 'CHARACTER';
        if (player) members.splice(1);
        for (const [i, member] of members.entries()) {
            const id = player ? playerId : findMemoActorId(tracker.memoActorBindings, member.label);
            const entry = lines.slice(member.line, members[i + 1]?.line).join('\n');
            const xpBlock = player && memo.match(/\[XP\]([\s\S]*?)\[\/XP\]/i);
            const source = xpBlock ? xpBlock[1] : entry;
            const start = xpBlock ? xpBlock.index + 4 : offset + lines.slice(0, member.line).reduce((n, line) => n + line.length + 1, 0);
            const match = source.match(xpPattern);
            const earned = !match && source.match(earnedPattern);
            const digits = match?.[1] || match?.[2] || earned?.[1];
            const token = match || earned;
            const level = Number(source.match(levelPattern)?.[1] || entry.match(levelPattern)?.[1]);
            const label = player ? resolveCampaignPlayer(tracker).name || narratorPlayerName || member.label : member.label;
            result.push({ id, label, player, benched: tag === 'BENCHED PARTY', entry, level,
                xp: digits ? Number(digits.replaceAll(',', '')) : null,
                partial: !match, end: start + source.trimEnd().length,
                position: token ? start + token.index + token[0].lastIndexOf(digits) : null, digits });
        }
    }
    return result;
}

// Tracker output can describe an injury or relocation but has no authority to award XP.
export function preserveTrackedXp(tracker, memo) {
    const prior = progressionRoster(tracker);
    const actors = progressionRoster({ ...tracker, currentMemo: memo });
    for (const actor of actors.reverse()) {
        if (!actor.id || actor.player || actor.position === null) continue;
        const matches = prior.filter(other => other.id === actor.id && other.partial === actor.partial);
        const old = matches[0];
        if (matches.length !== 1 || !old.digits || old.digits === actor.digits) continue;
        memo = memo.slice(0, actor.position) + old.digits + memo.slice(actor.position + actor.digits.length);
    }
    return memo;
}

function suggestion(actor, level, config, rolls) {
    const entry = actor.entry;
    const mod = stat => {
        const value = entry.match(new RegExp('\\b' + stat + '(?: mod)?\\s*:?\\s*(?:\\d+\\s*\\()?([+-]\\d+)', 'i'));
        return value ? Number(value[1]) : undefined;
    };
    const hp = entry.match(/(\d+)\s*\/\s*(\d+)\s*HP\b/i);
    return suggestLevel({ level, hpMode: config.hpMode, rolls,
        contributions: entry.match(/Pre-CON HP:\s*(\d+(?:\s*,\s*\d+)*)/i)?.[1]?.split(',').map(Number),
        previousCon: Number(entry.match(/Previous CON mod:\s*([+-]?\d+)/i)?.[1]),
        archetype: entry.match(/Archetype:\s*([^|,\n]+)/i)?.[1],
        casting: entry.match(/Casting:\s*(full|half|third)/i)?.[1]?.toLowerCase(),
        int: mod('INT'), con: mod('CON'), dex: mod('DEX'), wis: mod('WIS'),
        hp: Number(hp?.[1]), maxHp: Number(hp?.[2]) }, secureRollDie);
}

/** Re-read the memo after each level without allocating another die roll. */
export function currentSuggestion(tracker, item) {
    if (!item.actorId || item.reverse) return item;
    const matches = progressionRoster(tracker, item.player ? item.actorId : undefined).filter(a => a.id === item.actorId);
    if (matches.length !== 1) return { ...item, advice: { rolls: item.advice?.rolls } };
    const actor = matches[0];
    const advice = suggestion(actor, item.newLevel, item, item.advice?.rolls || []);
    return { ...item, label: actor.label, advice };
}

function totals(awards) {
    const sums = {};
    for (const award of awards) {
        for (const [id, amount] of Object.entries(award.grants)) sums[id] = (sums[id] || 0) + amount;
    }
    return sums;
}

export function applyAwards(tracker, actors, awards, previous, variantId, messageId, config = {}) {
    const next = structuredClone(tracker);
    const old = totals(previous);
    const sums = totals(awards);
    const queue = next.progressionQueue || [];
    for (const item of queue) if (item.messageId === messageId) item.variantId = variantId;
    const completed = tracker.earnedLevels || {};
    for (const actor of actors.slice().sort((a, b) => b.end - a.end)) {
        const { id, player, label, level, position, digits } = actor;
        const delta = (sums[id] || 0) - (old[id] || 0);
        if (!id || !delta || actors.filter(a => a.id === id).length !== 1) continue;
        if (position === null) {
            // A missing baseline cannot establish eligibility. Keep the delta in the editable sheet.
            next.currentMemo = next.currentMemo.slice(0, actor.end) + '\nXP from awards: ' + delta + next.currentMemo.slice(actor.end);
            continue;
        }
        const xp = actor.xp + delta;
        if (!Number.isSafeInteger(xp) || xp < 0) throw new ChatStateError('Review the edited XP total.', 'XP_CONFLICT', 409);
        next.currentMemo = next.currentMemo.slice(0, position) + xp + next.currentMemo.slice(position + digits.length);
        if (actor.partial || !Number.isInteger(level) || level < 1 || level > 20) continue;
        const earned = target => xp >= getNextLevelXp(target - 1);
        for (let i = queue.length - 1; i >= 0; i--) {
            const pending = queue[i];
            if (pending.actorId !== id) continue;
            if (pending.reverse && !earned(pending.newLevel)) continue;
            if (pending.reverse || !earned(pending.newLevel)) {
                if (i === 0) next.pendingLevelUp = null;
                queue.splice(i, 1);
            } else pending.currentXp = pending.rolledXp = xp;
        }
        if (delta < 0) {
            for (const record of completed[id] || []) {
                if (earned(record.newLevel) || record.newLevel > level
                    || queue.some(item => item.actorId === id && item.newLevel === record.newLevel)) continue;
                queue.unshift({ ...record, label, player, actorId: id, messageId, variantId, reverse: true,
                    currentXp: xp, rolledXp: xp, xpThreshold: getNextLevelXp(record.previousLevel),
                    nextThreshold: getNextLevelXp(record.previousLevel) });
            }
        }
        for (let target = level + 1; target <= 20 && earned(target); target++) {
            if (queue.some(item => item.actorId === id && item.newLevel === target)) continue;
            queue.push({ actorId: id, player, label, variantId, messageId, previousLevel: target - 1, newLevel: target,
                currentXp: xp, rolledXp: xp, xpThreshold: getNextLevelXp(target - 1), nextThreshold: getNextLevelXp(target),
                hpMode: config.hpMode || 'fixed', advice: suggestion(actor, target, config) });
        }
    }
    if (queue.length || tracker.progressionQueue) next.progressionQueue = queue;
    return next;
}

// Called inside the owning chat mutation, after the outer response has been assembled.
export function commitAwards(db, { chatId, messageId, variantId, text, now, mutationId, returns = [], snapshot, edit = false }) {
    const chat = db.prepare('SELECT metadata_json, revision FROM chats WHERE id = ?').get(chatId);
    const origin = JSON.parse(chat.metadata_json).multihogProgression;
    if (origin?.version !== 1) return;
    const previous = readVariantEffect(db, variantId)?.progression;
    if (edit && !previous) return;
    const read = db.prepare('SELECT * FROM multihog_components WHERE scope_type = \'campaign\' AND scope_id = ? AND component_name = ?');
    const row = read.get(chatId, 'tracker');
    if (!row) return;
    const settings = read.get(chatId, 'campaign-config');
    if (hash(row.payload) !== row.checksum || (settings && hash(settings.payload) !== settings.checksum)) {
        throw new ChatStateError('Progression data failed verification.', 'CHECKSUM_MISMATCH', 503);
    }
    const components = snapshot?.components;
    const config = (components ? components['campaign-config']?.value : JSON.parse(settings?.payload || '{}'))?.progressionSettings || {};
    const tracker = JSON.parse(row.payload);
    const narratorPlayerName = snapshot?.player?.name || snapshot?.persona?.name;
    const actors = progressionRoster(tracker, origin.playerId, narratorPlayerName);
    const original = progressionRoster(components?.tracker?.value || tracker, origin.playerId, narratorPlayerName);
    const roster = previous?.roster || original.map(({ id, label, player, benched }) => ({ id, label, player, benched }));
    const mode = previous?.mode || config.distribution || 'shared';
    const awards = allocateAwards(text, roster, mode, previous?.awards);
    const bench = [...previous?.bench || []];
    for (const { timerId } of returns) {
        if (bench.some(entry => entry.timerId === timerId)) continue;
        const timer = db.prepare('SELECT member_id, roll_result_json FROM multihog_bench_timers WHERE chat_id = ? AND id = ?').get(chatId, timerId);
        const actor = actors.find(a => a.id === timer?.member_id);
        if (!actor || !timer?.roll_result_json) continue;
        const result = JSON.parse(timer.roll_result_json);
        const tier = { 'CRITICAL SUCCESS': 'criticalSuccess', SUCCESS: 'success', FAILURE: 'failure', 'CRITICAL FAILURE': 'criticalFailure' }[result.tier];
        bench.push({ timerId, grants: { [actor.id]: benchReward(actor.level, result.weight || 'standard', tier) } });
    }
    const next = applyAwards(tracker, actors, [...awards, ...bench], [...previous?.awards || [], ...previous?.bench || []], variantId, messageId, config);
    recordProgression(db, { chatId, variantId, now, progression: { roster, awards, mode, bench } });
    const payload = JSON.stringify(next);
    if (payload === row.payload) return;
    if (next.currentMemo !== tracker.currentMemo) recordTrackerHistory(db, chatId, tracker.currentMemo, now, HISTORY_RETENTION_BYTES);
    const updated = db.prepare(`UPDATE multihog_components SET payload = ?, checksum = ?, revision = revision + 1, mutation_id = ?, updated_at = ?
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'tracker' AND revision = ?`)
        .run(payload, hash(payload), mutationId, now, chatId, row.revision);
    if (!updated.changes) throw new ChatStateError('Tracker changed.', 'REVISION_CONFLICT', 409);
    recordComponentEffect(db, { chatId, variantId, component: 'tracker', before: tracker, after: next,
        paths: ['currentMemo', 'progressionQueue', 'pendingLevelUp'], now });
    recordLifecycleEvent(db, { type: 'campaign:changed', chatId, variantId, messageId, chatRevision: chat.revision + 1,
        componentRevisions: { tracker: row.revision + 1 }, mutationId, now });
    return row.revision + 1;
}
