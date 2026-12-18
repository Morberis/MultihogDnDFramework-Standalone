export const coreRules = {
    id: 'core', title: 'Multihog Core',
    content: `Use these defaults only where they fit the memo. Heavy Martial d12 full Fortitude, Martial d10 full Fortitude, Skirmisher d8 moderate Reflex, Hybrid d8 moderate Fortitude/Will, Specialist d8 moderate Reflex/Will, Spellcaster d6 slow Will, Noncombatant d6 minimal Will.
Floor level times 100%, 75%, 50% or 15% for full, moderate, slow or minimal BAB. At +8 add one attack at -5. Dual wield adds one offhand attack at -5 without ability damage unless granted. Maximum three attacks. Strong saves 2 + floor(level/2), weak floor(level/3), plus CON/DEX/WIS respectively for Fortitude/Reflex/Will.
At level 1 maximize hit die. Add CON after each gain with minimum one HP per level. Preserve damage and rolls. Recalculate each old contribution separately for permanent CON changes. Grant a feature at level 1 and even levels, feat at 1, 3 and each multiple of 3, attribute point every fourth level. No universal attribute cap.
Each level including first grants 2 skill ranks (Skirmisher and Noncombatant 4, Specialist 6) plus floor(INT modifier/2), minimum one. INT changes affect future ranks only. Cap invested ranks at level before bonuses.
Casting is independent. Use 2014 Wizard, Paladin or Eldritch Knight slots only for full, half or third. No preparation or bonus slots. Full learns 4 spells and 3 cantrips at 1 then 2 spells per level. Half learns 2 spells and 2 cantrips at 2 then 1 spell per level. Third learns 2 spells and 2 cantrips at 3 then 1 spell at odd levels from 5. All gain a cantrip at 4 and 10. Preserve spells learned in play.`,
};

export function guidance(library = [], settings = {}, key = 'player') {
    const personal = settings.actors?.[key] || {};
    const shared = personal.optOut ? [] : settings.shared || [];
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
