import { rendererSettings } from './renderer-fixture-state.js';
import './renderer-fixture.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testExtensionSettings } from './setup.js';

vi.mock('../portrait-storage.js', () => ({
    lookupCustomPortraitSrc: () => '',
}));

import { normalizeTrackerMemoXp } from '../../../multihog/level-up-contract.js';
import { blockToItems, renderBottomXpBar, renderMemoAsCards, renderTabModeView } from '../renderer.js';

const memo = `[XP]
Total: 1,200 / 2,700 XP (Level 3)
[/XP]

[TIME]
08:00 AM, Day 2
[/TIME]`;

beforeEach(() => {
    for (const key of Object.keys(testExtensionSettings)) delete testExtensionSettings[key];
    localStorage.clear();
});

describe('bottom XP bar', () => {
    it('reuses the normal XP row markup and animation attributes', () => {
        const html = renderBottomXpBar(memo);

        expect(html).toContain('class="rt-bottom-xp-content"');
        expect(html).toContain('class="rt-xp-row"');
        expect(html).toContain('data-xp-current="1200"');
        expect(html).toContain('data-xp-max="2700"');
        expect(html).toContain('data-xp-level="3"');
        expect(html).toContain('XP: <span class="rt-xp-current">1,200</span>');
    });

    it('shows player XP and level alongside Character status in both layouts', () => {
        const settings = rendererSettings;
        settings.blockOrder = ['XP', 'TIME'];
        expect(settings.xpBarAtBottom).toBe(true);
        settings.xpBarAtBottom = true;

        const characterMemo = `${memo}\n[CHARACTER]\nLiora Reed (Bard): 17/17 HP\nStatus: Healthy\n[/CHARACTER]`;
        for (const html of [renderMemoAsCards(characterMemo, null, {}), renderTabModeView(characterMemo, {}, null)]) {
            expect(html).not.toContain('data-tag="XP"');
            expect(html).toContain('class="rt-xp-row rt-unit-frame-xp" data-xp-current="1200"');
            expect(html).toContain('class="rt-unit-frame-level">Lv 3');
            expect(html).toContain('Status: <span>Healthy</span>');
        }
        expect(renderMemoAsCards(memo, null, {})).toContain('data-tag="XP"');
    });

    it('renders segment-based bar fill widths while preserving cumulative numeric labels', () => {
        const freshLevel4Legacy = renderBottomXpBar(normalizeTrackerMemoXp('[XP]\nLevel: 4 | XP: 0/6,500\n[/XP]'));
        expect(freshLevel4Legacy).toContain('width:0.0%');
        expect(freshLevel4Legacy).toContain('XP: <span class="rt-xp-current">2,700</span> / <span class="rt-xp-max">6,500</span>');

        const freshLevel4Total = renderBottomXpBar('[XP]\nTotal: 2,700 / 6,500 XP (Level 4)\n[/XP]');
        expect(freshLevel4Total).toContain('width:0.0%');
        expect(freshLevel4Total).toContain('XP: <span class="rt-xp-current">2,700</span> / <span class="rt-xp-max">6,500</span>');

        const midLevel4 = renderBottomXpBar('[XP]\nLevel: 4 | XP: 4,600/6,500\n[/XP]');
        expect(midLevel4).toContain('width:50.0%');

        const level1 = renderBottomXpBar('[XP]\nLevel: 1 | XP: 150/300\n[/XP]');
        expect(level1).toContain('width:50.0%');

        const overflow = renderBottomXpBar('[XP]\nLevel: 4 | XP: 7,500/6,500\n[/XP]');
        expect(overflow).toContain('width:100.0%');

        const underflow = renderBottomXpBar('[XP]\nLevel: 4 | XP: 2,000/6,500\n[/XP]');
        expect(underflow).toContain('width:0.0%');

        const maxLevel = renderBottomXpBar(normalizeTrackerMemoXp('[XP]\nLevel: 20 | XP: 360,000/64,000\n[/XP]'));
        expect(maxLevel).toContain('width:100.0%');
        expect(maxLevel).toContain('data-xp-current="360000"');
        expect(maxLevel).toContain('data-xp-max="355000"');

        const markerHtml = blockToItems('CUSTOM', '((XB)) Level 4: 4,600/6,500 XP').join('');
        expect(markerHtml).toContain('width:50.0%');
        expect(markerHtml).toContain('<span class="rt-xp-current">4,600</span>/<span class="rt-xp-max">6,500</span>');

        const customCurve = renderBottomXpBar('[XP]\nLevel: 4 | XP: 500/1,000\n[/XP]');
        expect(customCurve).toContain('width:50.0%');
    });
});
