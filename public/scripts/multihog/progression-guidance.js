import { spellSlotsAtLevel } from './progression.js';

const spellSlotRows = Array.from({ length: 20 }, (_, i) => {
    const level = i + 1;
    const counts = ['full', 'half', 'third'].map(track => spellSlotsAtLevel(track, level).join(', ') || '—');
    return `| ${level} | ${counts.join(' | ')} |`;
}).join('\n');

export const coreRules = {
    id: 'core', title: 'Multihog Core',
    content: `# Multihog Core

Apply these defaults where they fit the character's memo. Use explicit memo rules, personal guidance, and player choices where they differ. Keep established features, bonuses, and exceptions. For an existing character, apply the gains for the level being entered and preserve rewards from previous levels. For a new character starting above level 1, include the grants from every level through their starting level.

## Ability scores and modifiers

Calculate each default modifier as floor((score − 10) / 2). Round toward negative infinity, so 9 gives −1. Each even score begins a new band and the following odd score shares that modifier. Continue the formula beyond the table. There is no universal score cap.

| Score | Modifier | Score | Modifier |
| --- | --- | --- | --- |
| 1 | −5 | 16–17 | +3 |
| 2–3 | −4 | 18–19 | +4 |
| 4–5 | −3 | 20–21 | +5 |
| 6–7 | −2 | 22–23 | +6 |
| 8–9 | −1 | 24–25 | +7 |
| 10–11 | +0 | 26–27 | +8 |
| 12–13 | +1 | 28–29 | +9 |
| 14–15 | +2 | 30–31 | +10 |

On a standard sheet, write the score and signed modifier together, including +0. Example memo line:

\`Attr: STR 13 (+1), DEX 18 (+4), CON 14 (+2), INT 10 (+0), WIS 16 (+3), CHA 11 (+0)\`

An attribute point adds 1 to the chosen score. STR 13 → 14 raises its modifier from +1 to +2. DEX 18 → 19 leaves its modifier at +4. After a modifier changes, update the totals that use it and retain their other bonuses. An explicit custom modifier such as DEX 18 (+5) takes precedence. If the memo records a separate +1 situational bonus, keep the line at DEX 18 (+4) and add the +1 only where it applies.

## Archetype defaults

| Archetype | Hit die | BAB track | Strong saves | Base skill ranks per level |
| --- | --- | --- | --- | --- |
| Heavy Martial | d12 | Full | Fortitude | 2 |
| Martial | d10 | Full | Fortitude | 2 |
| Skirmisher | d8 | Moderate | Reflex | 4 |
| Hybrid | d8 | Moderate | Fortitude, Will | 2 |
| Specialist | d8 | Moderate | Reflex, Will | 6 |
| Spellcaster | d6 | Slow | Will | 2 |
| Noncombatant | d6 | Minimal | Will | 4 |

## Base attack bonus and attacks

| BAB track | BAB at level L | First level with BAB +8 |
| --- | --- | --- |
| Full | floor(L × 1.00) | 8 |
| Moderate | floor(L × 0.75) | 11 |
| Slow | floor(L × 0.50) | 16 |
| Minimal | floor(L × 0.15) | Beyond level 20 (BAB +3 at 20) |

- Primary attack total = BAB + ability modifier + that weapon's enhancement bonus + applicable attack bonuses. Use STR for melee, DEX for ranged, and DEX for finesse melee when it benefits the wielder. A mundane weapon has +0 enhancement.
- At BAB +8 or higher, add one attack with the primary weapon at 5 below its first attack total. The threshold uses BAB itself. Further BAB increases raise the totals while the number of primary attacks stays at two.
- When dual wielding, add one offhand attack using BAB − 5, the offhand attack's ability modifier, and the offhand weapon's own bonuses. Omit the ability modifier from offhand damage unless an explicit rule grants it. Cap the total at three attacks.
- For example, BAB +8 with STR +2 and a +1 primary weapon yields melee +11/+6. A mundane offhand weapon using STR adds a third attack at +5. Write the signed totals on the Combat line in attack order.
- For standard AC, base AC = 10 + DEX modifier. Total AC adds bonuses from equipped items and any applicable effects. Keep custom armor rules and DEX limits when specified.

## Saves

All saves outside the archetype's strong list use the weak base. Total save = base + listed ability modifier + any other applicable bonuses.

| Save | Ability modifier | Strong base | Weak base |
| --- | --- | --- | --- |
| Fortitude | CON | 2 + floor(level / 2) | floor(level / 3) |
| Reflex | DEX | 2 + floor(level / 2) | floor(level / 3) |
| Will | WIS | 2 + floor(level / 2) | floor(level / 3) |

A level 6 Skirmisher with CON +2, DEX +4, WIS +3 and no other bonuses has Fort +4 (2 + 2), Ref +9 (5 + 4), and Will +5 (2 + 3).

## Hit points

| Hit die | Level 1 value before CON | Fixed value per later level before CON |
| --- | --- | --- |
| d6 | 6 | 4 |
| d8 | 8 | 5 |
| d10 | 10 | 6 |
| d12 | 12 | 7 |

- Each level contributes max(1, that level's die value + CON modifier). At level 1 use the maximum die value. At later levels use the fixed value or the recorded result of the active HP method. Reuse recorded rolls.
- Preserve damage taken. If 19/26 HP becomes 34 maximum HP, 7 points of damage carry over and the result is 27/34 HP.
- When CON changes permanently, recalculate each previous level with the new modifier and a minimum of 1 HP per level. Apply the difference once and calculate the new level with final CON. For example, pre-CON values of 6 and 2 with CON −1 give 5 + 1 = 6 HP. With CON −2 they give 4 + 1 = 5 HP, so the prior levels lose 1 HP total.
- If previous levels' values are unavailable, estimate their change as (new CON modifier − old CON modifier) × number of previous levels. Add the new level's HP using the new modifier once.

## Advancement and skills

| Grant | Levels |
| --- | --- |
| Feature or upgrade | 1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20 |
| General feat | 1, 3, 6, 9, 12, 15, 18 |
| One attribute point | 4, 8, 12, 16, 20 |
| Skill rank budget | Every level, including level 1 |

- Grants stack when schedules overlap. For example, level 12 gives a feature or upgrade, a feat, one attribute point, and the usual skill rank budget.
- New skill ranks = max(1, archetype base + floor(INT modifier / 2)). INT 8 gives modifier −1 and a rank adjustment of −1. INT 10–13 gives adjustment +0. INT 14–17 gives adjustment +1.
- A permanent INT change affects future rank budgets only. Keep ranks the character already earned. Invested ranks in any one skill may reach character level. Ability modifiers and other bonuses can raise the displayed total above that cap.

## Spellcasting

Use the character's casting track independently of their combat archetype. The slot table uses the 2014 D&D 5e Wizard, Paladin, and Eldritch Knight progressions. Multihog's spells-known and cantrip grants are listed separately. There is no daily preparation and no bonus slot for a high casting score.

| Track | First casting level | Spells and cantrips at that level | New spells at later levels |
| --- | --- | --- | --- |
| Full | 1 | 4 spells, 3 cantrips | +2 each level |
| Half | 2 | 2 spells, 2 cantrips | +1 each level |
| Third | 3 | 2 spells, 2 cantrips | +1 at odd levels starting at 5 |

- Every track gains one extra cantrip at level 4 and another at level 10. Keep all previously learned spells, including those learned in play. New spells must be of a tier the actor can cast.
- Each slot row gives the new maximums in order from spell tier 1 upward. Omitted tiers have zero slots. For example, full casting at level 5 has 4 tier-1 slots, 3 tier-2 slots, and 2 tier-3 slots. A higher slot maximum does not replace known spells or imply a rest. Carry over expended slots unless a rule or event restores them.

| Character level | Full slots | Half slots | Third slots |
| --- | --- | --- | --- |
${spellSlotRows}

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
