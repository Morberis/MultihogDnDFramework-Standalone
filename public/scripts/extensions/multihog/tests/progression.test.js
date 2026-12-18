import { it, expect } from 'vitest';
import { suggestLevel, benchReward, conAdjustment } from '../../../multihog/progression.js';

it('suggests simultaneous rewards without changing inputs or rerolling', () => {
    const input = Object.freeze({ level: 12, archetype: 'Spellcaster', casting: 'full', int: 4, con: 1,
        hp: 18, maxHp: 28, hpMode: 'higher', memo: 'Curse freezes BAB at +2' });
    const advice = suggestLevel(input, () => 5);
    expect(advice).toMatchObject({ feat: true, attribute: true, feature: true, skillRanks: 4,
        rolls: [5, 5], hp: 24, maxHp: 34, slots: [4, 3, 3, 3, 2, 1] });
    expect(suggestLevel({ ...input, rolls: advice.rolls }, () => { throw Error(); })).toEqual(advice);
    expect(suggestLevel({ level: 12 })).not.toHaveProperty('bab');
});

it('floors each prior HP contribution and rounds bench rewards once', () => {
    expect(conAdjustment([6, 2], -1, -2)).toBe(-1);
    expect(conAdjustment([6, 2], -2, -1)).toBe(1);
    expect(benchReward(5, 'standard', 'success')).toBe(750);
    expect(benchReward(5, 'standard', 'failure')).toBe(187);
    expect(benchReward(20, 'major', 'criticalSuccess')).toBe(0);
});
