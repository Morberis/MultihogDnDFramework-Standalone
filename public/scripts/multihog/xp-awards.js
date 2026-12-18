import { actorName } from './memo-actor-identity.js';

const tag = /\[XP:([^:|[\]\r\n]+):(\d+)\|([^[\]\r\n]+)\]/gi;

function validAward(target, amount, reason) {
    return target.trim() && reason.trim() && Number.isSafeInteger(amount) && amount > 0;
}

export function stripAwards(text) {
    return String(text).replace(tag, (source, target, amount, reason) =>
        validAward(target, Number(amount), reason) ? '' : source);
}

export function formatAwards(text) {
    // Keep model-supplied names and reasons literal through Markdown and HTML parsing.
    const literal = value => value.trim().replace(/[\p{P}\p{S}]/gu, char => `&#${char.codePointAt(0)};`);
    return text.replace(tag, (source, target, raw, reason) => {
        const amount = Number(raw);
        if (!validAward(target, amount, reason)) return source;
        const recipient = actorName(target) === 'party' ? 'the party' : literal(target);
        return `**+${amount.toLocaleString()} XP for ${recipient}** — ${literal(reason)}`;
    });
}

export function allocateAwards(text, roster, mode = 'shared', previous = []) {
    const awards = [];
    const remaining = previous.slice();
    const active = roster.filter(actor => !actor.benched);
    const eligible = active.filter(actor => actor.id && roster.filter(other => other.id === actor.id).length === 1);
    const softSplit = mode === 'split' || mode === 'individual';
    const playerOnly = mode === 'player-only';
    const partyRecipients = playerOnly ? eligible.filter(actor => actor.player) : eligible;
    for (const [, target, raw, detail] of String(text).matchAll(tag)) {
        const name = actorName(target);
        const reason = detail.trim();
        const amount = Number(raw);
        if (!validAward(name, amount, reason)) continue;
        const index = remaining.findIndex(entry => entry.name === name && entry.amount === amount && entry.reason === reason);
        if (index >= 0) {
            awards.push(...remaining.splice(index, 1));
            continue;
        }
        const party = name === 'party';
        let recipients = partyRecipients;
        if (!party) {
            const matches = active.filter(actor => {
                const label = actorName(actor.label);
                return label === name || (!actor.player && label.replace(/\s+\([^()]+\)$/, '') === name);
            });
            if (matches.length !== 1 || !partyRecipients.includes(matches[0])) continue;
            if (softSplit || playerOnly) recipients = matches;
        }
        if (!recipients.length) continue;
        const perRecipient = party && softSplit ? Math.max(1, Math.round(amount / Math.sqrt(recipients.length))) : amount;
        const grants = Object.fromEntries(recipients.map(actor => [actor.id, perRecipient]));
        awards.push({ name, reason, amount, grants });
    }
    return awards;
}
