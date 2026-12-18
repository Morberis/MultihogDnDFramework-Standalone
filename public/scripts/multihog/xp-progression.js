/** Cumulative XP required to reach each level (index 0 = Level 1). */
export const XP_LEVEL_THRESHOLDS = Object.freeze([
    0, 300, 900, 2_700, 6_500, 14_000, 23_000, 34_000, 48_000, 64_000,
    85_000, 100_000, 120_000, 140_000, 165_000, 195_000, 225_000, 265_000, 305_000, 355_000,
]);

export const MAX_XP_LEVEL = XP_LEVEL_THRESHOLDS.length;

export function clampXpLevel(level) {
    return Math.max(1, Math.min(MAX_XP_LEVEL, Number.parseInt(String(level), 10) || 1));
}

export function getXpFloorForLevel(level) {
    return XP_LEVEL_THRESHOLDS[clampXpLevel(level) - 1];
}

export function getNextLevelXp(level) {
    return XP_LEVEL_THRESHOLDS[Math.min(clampXpLevel(level), MAX_XP_LEVEL - 1)];
}

export function normalizeXpForLevel(level, rawXp) {
    const xp = Number(typeof rawXp === 'string' ? rawXp.replace(/,/g, '') : rawXp);
    return {
        xp: Math.max(Number.isFinite(xp) ? xp : 0, getXpFloorForLevel(level)),
        nextLevelXp: getNextLevelXp(level),
    };
}

export function formatXpTablePromptBlock(title = 'Cumulative XP by level (XP_TABLE)') {
    const entries = XP_LEVEL_THRESHOLDS.map((xp, index) => `Level ${index + 1}: ${xp.toLocaleString('en-US')}`);
    const rows = [];
    for (let index = 0; index < entries.length; index += 5) {
        rows.push(entries.slice(index, index + 5).join(' | '));
    }
    return `${title}\n${rows.join('\n')}`;
}
