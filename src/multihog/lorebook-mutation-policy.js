import { CAMPAIGN_DATE_PATTERN } from '../../public/scripts/multihog/calendar-date.js';
import { MultihogStateError } from './errors.js';

const invalid = message => { throw new MultihogStateError(message, 'LOREBOOK_AGENT_INVALID_ACTION', 502); };
const protectedTag = /\[\/?(?:CORE|MAP)\]/i;

/** Automatic summary writes must replace a topic as a whole, without a session log. */
export function violatesLoreSummaryPolicy(action, item) {
    const prefix = new RegExp(String.raw`^\s*\[\s*(?:${CAMPAIGN_DATE_PATTERN}|\d{1,2}:\d{2}|\d{1,4}[/-]\d{1,2}[/-]\d{1,4})`, 'im');
    return action === 'update' || prefix.test(item.content || '') || prefix.test(item.label || '');
}

/** Generic lore tools own narrative chronicles, never structured field/map tables. */
export function validateLorebookRecord(content) {
    if (/\[\/?MAP\]/i.test(content)) invalid('Only the map service can create objective MAP data.');
    if (/\[\/?CORE\]/i.test(content)) invalid('Structured identity fields belong in fields, not [CORE] markers.');
    return content;
}

export function validateLorebookAppend(content) {
    if (protectedTag.test(content)) invalid('Append accepts narrative only; use explicit core-field or map tools.');
    return content;
}

export function prepareLorebookRewrite(_original, content) {
    if (protectedTag.test(String(content || ''))) {
        invalid('Generic rewrite cannot introduce CORE or MAP markers; identity fields and maps live in dedicated tables.');
    }
    return String(content || '');
}

/** Consolidation operates over chronicles only; structured fields and maps never sit in chronicle text. */
export function validateLorebookConsolidation(_survivor, targets) {
    for (const target of targets) {
        if (/\[\/?MAP\]/i.test(target)) invalid('Consolidation cannot remove a mapped entry.');
        if (/\[\/?CORE\]/i.test(target)) invalid('Consolidation cannot discard protected identity markers.');
    }
}
