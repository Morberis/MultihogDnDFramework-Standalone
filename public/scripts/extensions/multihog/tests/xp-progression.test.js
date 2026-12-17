import { describe, expect, it } from 'vitest';
import {
    XP_LEVEL_THRESHOLDS, formatXpTablePromptBlock, getNextLevelXp, getXpFloorForLevel, normalizeXpForLevel,
} from '../../../multihog/xp-progression.js';
import { detectLevelUpTrigger, normalizeTrackerMemoXp } from '../../../multihog/level-up-contract.js';
import { computeXpBarPercentage } from '../constants.js';

describe('cumulative XP progression', () => {
    it('preserves the full strictly ascending progression and clamps floor and next-level lookups', () => {
        expect(XP_LEVEL_THRESHOLDS).toEqual([
            0, 300, 900, 2700, 6500, 14000, 23000, 34000, 48000, 64000,
            85000, 100000, 120000, 140000, 165000, 195000, 225000, 265000, 305000, 355000,
        ]);
        XP_LEVEL_THRESHOLDS.forEach((xp, index) => {
            expect(getXpFloorForLevel(index + 1)).toBe(xp);
            expect(getNextLevelXp(index + 1)).toBe(XP_LEVEL_THRESHOLDS[index + 1] ?? xp);
            if (index > 0) expect(xp).toBeGreaterThan(XP_LEVEL_THRESHOLDS[index - 1]);
        });
        expect(getXpFloorForLevel(0)).toBe(0);
        expect(getNextLevelXp(0)).toBe(300);
        expect(getXpFloorForLevel(21)).toBe(355000);
        expect(getNextLevelXp(21)).toBe(355000);
    });

    it('formats all 20 levels in order', () => {
        const entries = [...formatXpTablePromptBlock().matchAll(/Level (\d+): ([\d,]+)/g)];
        expect(entries.map(match => Number(match[1]))).toEqual(XP_LEVEL_THRESHOLDS.map((_, index) => index + 1));
        expect(entries.map(match => Number(match[2].replace(/,/g, '')))).toEqual(XP_LEVEL_THRESHOLDS);
    });

    it.each([
        [1, 0, 0, 300],
        [4, 0, 2700, 6500],
        [4, 500, 2700, 6500],
        [4, 3400, 3400, 6500],
        [20, 355000, 355000, 355000],
        [20, 360000, 360000, 355000],
    ])('normalizes Level %i with %i XP', (level, rawXp, xp, nextLevelXp) => {
        expect(normalizeXpForLevel(level, rawXp)).toEqual({ xp, nextLevelXp });
    });

    it('repairs opening memo XP and explicit party XP while preserving mid-level progress', () => {
        expect(normalizeTrackerMemoXp('[XP]((XB)) Level 4: 0/6,500 XP[/XP]')).toBe(
            '[XP]\nLevel: 4 | XP: 2,700/6,500\n[/XP]',
        );
        const memo = '[XP]\nLevel: 4 | XP: 0/300\n[/XP]\n\n[PARTY]\nLyra: 21/21 HP\nLevel: 4\nXP: 500/300\nNia: 20/20 HP\nLevel: 4 | XP: 3,400/6,500\n[/PARTY]';
        expect(normalizeTrackerMemoXp(memo)).toBe(
            '[XP]\nLevel: 4 | XP: 2,700/6,500\n[/XP]\n\n[PARTY]\nLyra: 21/21 HP\nLevel: 4\nXP: 2,700/6,500\nNia: 20/20 HP\nLevel: 4 | XP: 3,400/6,500\n[/PARTY]',
        );
    });

    it('fills the Level 20 bar and never retriggers a max-level character', () => {
        const memo = '[XP]\nLevel: 20 | XP: 360,000/355,000\n[/XP]';
        expect(computeXpBarPercentage(360000, getNextLevelXp(20), 20)).toBe(100);
        expect(detectLevelUpTrigger({ previousMemo: memo, nextMemo: memo })).toBeNull();
    });
});
