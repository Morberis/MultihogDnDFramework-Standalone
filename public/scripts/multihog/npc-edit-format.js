import { SILLYTAVERN_LORE_LABEL, SILLYTAVERN_LORE_PREFIX } from './sillytavern-card-data.js';

/** Format structured identity fields and narrative chronicle text for full-entry NPC editing. */
export function formatNpcEditBody(fields, content = '') {
    const list = Array.isArray(fields) ? fields : [];
    const core = list.length === 1 && list[0]?.key === SILLYTAVERN_LORE_LABEL
        ? `${SILLYTAVERN_LORE_PREFIX}${list[0].value}\n[/CORE]`
        : list.length
            ? `[CORE]\n${list.map(({ key, value }) => `${key}: ${value}`).join('\n')}\n[/CORE]`
            : '';
    const chronicle = String(content || '');
    if (!core) return chronicle;
    return [core, chronicle.trim()].filter(Boolean).join('\n\n');
}
