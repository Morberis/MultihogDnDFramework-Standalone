import { actorName } from './memo-actor-identity.js';

const tag = /\[XP:([^:|\[\]\r\n]+):(\d+)\|([^\[\]\r\n]+)\]/gi;

export function stripAwards(text) {
    return String(text).replace(tag, (source, target, amount, reason) =>
        target.trim() && reason.trim() && Number.isSafeInteger(+amount) && +amount > 0 ? '' : source);
}

export function allocateAwards(text, roster, mode = 'shared', previous = []) {
    const awards = [];
    const remaining = previous.slice();
    for (const [, target, raw, detail] of String(text).matchAll(tag)) {
        const name = actorName(target);
        const reason = detail.trim();
        const amount = Number(raw);
        if (!name || !reason || !Number.isSafeInteger(amount) || amount <= 0) continue;
        const index = remaining.findIndex(entry => entry.name === name && entry.amount === amount && entry.reason === reason);
        if (index >= 0) {
            awards.push(...remaining.splice(index, 1));
            continue;
        }
        const party = name === 'party';
        const recipients = roster.filter(actor => !actor.benched && (party
            ? mode !== 'player-only' || actor.player : actorName(actor.label) === name));
        if (!recipients.length || (!party && recipients.length !== 1)) continue;
        const grants = {};
        for (const actor of recipients) {
            if (!actor.id || roster.filter(other => other.id === actor.id).length !== 1) continue;
            grants[actor.id] = party && mode === 'split' ? Math.floor(amount / recipients.length) : amount;
        }
        if (Object.keys(grants).length) awards.push({ name, reason, amount, grants });
    }
    return awards;
}
