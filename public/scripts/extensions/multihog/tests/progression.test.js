import { allocateAwards, stripAwards } from '../../../multihog/xp-awards.js';
import { memoActors, reconcileMemoActorBindings } from '../../../../../src/multihog/memo-actors.js';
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

it('binds a pasted companion once and retains grants through renames', () => {
    const currentMemo = '[PARTY]Name: Nimue Mortis | Level: 5 | XP: 0\nLore weaving ~ sapphire[/PARTY]';
    const bindings = reconcileMemoActorBindings({}, currentMemo);
    const [id] = Object.keys(bindings);
    const roster = memoActors({ currentMemo }).map(actor => ({ ...actor, id }));
    const text = '[XP: nimue   mortis :50|Lock]';
    const awards = allocateAwards(text, roster, 'player-only');
    expect(awards[0].grants).toEqual({ [id]: 50 });
    expect(allocateAwards(text, [], 'shared', awards)).toEqual(awards);
    expect(allocateAwards(text, [...roster, ...roster])).toEqual([]);
    expect(allocateAwards('[XP:Unknown:50|Lock]', roster)).toEqual([]);
    expect(allocateAwards('+50 XP [XP:PARTY:9007199254740992|Huge]', roster)).toEqual([]);
    expect(stripAwards(text + 'story')).toBe('story');
    expect(reconcileMemoActorBindings({ currentMemo, memoActorBindings: bindings },
        currentMemo.replaceAll('PARTY', 'BENCHED PARTY'))).toEqual(bindings);
});
