/**
 * Default router module definitions (single source of truth for reset logic).
 * Instructions are deterministic factory text. Customized instructions require
 * an explicit committed context passed to their pure builders.
 */

import { buildNpcInstruction, buildLocInstruction, buildFacInstruction } from './module-instructions.js';

/**
 * Maps each stock module's prompt tag (used in [[TAG: ...]] agent output) to the
 * human-readable lorebook category, e.g. LOC → Locations. Kept alongside
 * DEFAULT_MODULES so the Modular Repertoire UI can show both side by side and
 * never mislead users about what their own lorebooks are actually named.
 */
export const MODULE_BOOK_CATEGORY = {
    npc: 'NPCs',
    loc: 'Locations',
    fac: 'Factions',
    quest: 'Quests',
    event: 'Events',
    lore: 'Lore',
    situation: 'Situations',
    world: 'World',
};

export const DEFAULT_MODULES = {
    npc: {
        enabled: true,
        tag: 'NPC',
        format: 'Name | Description | Keywords',
        instruction: buildNpcInstruction(),
    },
    loc: {
        enabled: true,
        tag: 'LOC',
        format: 'Name | Description | Keywords',
        instruction: buildLocInstruction(),
    },
    fac: {
        enabled: true,
        tag: 'FAC',
        format: 'Name | Status | Description | Keywords',
        instruction: buildFacInstruction(),
    },
    quest: { enabled: true, tag: 'QUEST', format: 'Name | Location | Description | Keywords', instruction: 'ONLY record a quest if the player unambiguously begins to pursue a quest. A quest being mentioned, offered, or entertained by the player is NOT enough.' },
    lore: { enabled: true, tag: 'WI', format: 'Name | Details | Keywords', instruction: 'Enduring setting facts such as laws, customs, agreements, inventions and beliefs. Explain how they work in standalone prose.' },
    situation: { enabled: true, tag: 'SITUATION', format: 'Name | Details | Keywords', instruction: 'An unresolved plan, dispute, threat or other developing circumstance. Summarize participants, stakes and current obstacles. Rewrite when materially changed.' },
    event: { enabled: true, tag: 'EVENT', format: 'Name | Details | Keywords', instruction: 'Only consequential historical changes. Use a short stable name and one undated summary of what happened and its lasting consequences.' },
    world: { enabled: false, tag: 'WORLD', format: 'Name | Details | Keywords', instruction: 'World Progression reports tracking location-scale conditions and wider currents. Name must be the time period (e.g. "Day 1", "Week 1 (Days 1-7)").' },
};
