export const coreRules = {
    id: 'core', title: 'Multihog Core',
    content: `# Multihog Core

Use these defaults only where they fit the memo.

**Archetypes (Hit Die / BAB / Strong Saves — all other saves are weak):**
- Heavy Martial: d12, full, Fortitude
- Martial: d10, full, Fortitude
- Skirmisher: d8, moderate, Reflex
- Hybrid: d8, moderate, Fortitude/Will
- Specialist: d8, moderate, Reflex/Will
- Spellcaster: d6, slow, Will
- Noncombatant: d6, minimal, Will

**BAB & Attacks:**
- BAB = floor(level × track rate): full 100%, moderate 75%, slow 50%, minimal 15%.
- At BAB +8, gain one extra attack at -5. Higher BAB never grants a third attack.
- Dual wielding adds one offhand attack at -5 from base BAB, with no ability modifier to offhand damage unless granted.
- Cap total attacks at three.

**Saves:**
- Strong = 2 + floor(level / 2); weak = floor(level / 3).
- Add CON (Fortitude), DEX (Reflex), WIS (Will), plus applicable bonuses.

**Hit Points:**
- Level 1: maximum hit die + CON.
- Levels 2+: fixed die average rounded up (unless another HP method is active) + CON. Minimum 1 HP gained per level.
- Preserve existing damage taken and recorded rolls.
- Permanent CON changes: recalculate each level's contribution separately (min 1 HP/level), or adjust max HP by (CON modifier change × level) if past rolls are not recorded.

**Advancement & Skills:**
- Feature/upgrade: level 1 and every even level.
- General feat: level 1, 3, and every multiple of 3 (1, 3, 6, 9, 12, 15, 18).
- Attribute point: every 4th level (4, 8, 12, 16, 20). No universal attribute cap.
- Skill ranks per level (including level 1): 2 base (Skirmisher/Noncombatant 4, Specialist 6) + floor(INT modifier / 2), minimum 1.
- Permanent INT changes affect future ranks only. Cap invested ranks per skill at character level before bonuses.

**Spellcasting (independent of archetype):**
- Use 2014 D&D 5e slot tables only: Wizard (full), Paladin (half), Eldritch Knight (third). No daily preparation or casting-stat bonus slots.
- Full: 4 spells and 3 cantrips at 1, then +2 spells per level.
- Half: 2 spells and 2 cantrips at 2, then +1 spell per level.
- Third: 2 spells and 2 cantrips at 3, then +1 spell at odd levels from 5.
- All casters gain +1 cantrip at levels 4 and 10. Preserve spells learned through play as additional.

---`,
};

export function sharedProgressionDocIds(settings) {
    return settings.shared ?? [coreRules.id];
}

export function guidance(library = [], settings = {}, key = 'player') {
    const personal = settings.actors?.[key] || {};
    const shared = personal.optOut ? [] : sharedProgressionDocIds(settings);
    const ids = [...new Set([...(personal.docs || []), ...shared])];
    return ids.flatMap(id => {
        const doc = [coreRules, ...library].find(item => item.id === id);
        return doc?.content?.trim() ? [doc] : [];
    });
}

export function guidanceText(docs) {
    if (!docs.length) return '';
    return 'Optional guidance in priority order, personal first. Explicit memo facts and player choices take precedence.\n'
        + docs.map(doc => doc.title + '\n' + doc.content).join('\n\n');
}

/** Collect enabled party and individual guidance once for a manual instruction. */
export function enabledProgressionGuidance(library = [], settings = {}) {
    const available = [coreRules, ...library];
    const personal = Object.values(settings.actors || {}).flatMap(actor => actor.docs || []);
    const ids = [...new Set([...personal, ...sharedProgressionDocIds(settings)])];
    return ids.flatMap(id => {
        const doc = available.find(item => item.id === id);
        return doc?.content?.trim() ? [doc] : [];
    });
}
