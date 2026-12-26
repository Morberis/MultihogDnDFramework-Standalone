import { describe, expect, it } from 'vitest';
import { normalizeDungeonMapDocument } from '../dungeon-reality.js';
import {
    applyMapCompaction,
    extractPrivateSuffix,
    findCompactionCandidates,
} from '../map-compaction-lib.js';
import {
    applyLayeredThreadDigests,
    formatEvolutionThreadLine,
    partitionLayeredCompression,
} from '../map-evolution-lib.js';

function sampleMap() {
    const longProse = 'Thirteen goblins remain by the moved cave hearth after three days of rationing and arguing about the broken gate and the missing haulers. '.repeat(3);
    return normalizeDungeonMapDocument({
        version: 3,
        site: 'Goblin Stronghold',
        kind: 'DUNGEON',
        areas: [
            { id: 'gate', name: 'Gate', knowledge: 'UNREVEALED', geometry: [], connections: [] },
            { id: 'caves', name: 'Caves', knowledge: 'UNREVEALED', geometry: [], connections: [] },
        ],
        assets: [
            { id: 'residents', kind: 'GROUP', name: 'Residents', location: 'caves', state: 'ACTIVE', knowledge: 'UNREVEALED', count: 13, entity_id: 'ent-res',
                detail: `${longProse}[PRIVATE: DC 14 Perception reveals the loose slab.]` },
            { id: 'frozen-guard', kind: 'CREATURE', name: 'Frozen Guard', location: 'gate', state: 'ALERT', knowledge: 'KNOWN',
                detail: longProse },
            { id: 'old-plug', kind: 'OBJECT', name: 'Old Bramble Plug', location: 'caves', state: 'DEACTIVATED', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION', detail: 'Hauled aside.' },
            { id: 'open-plug', kind: 'OBJECT', name: 'Open-thread Plug', location: 'caves', state: 'DEACTIVATED', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION', detail: 'Still tracked.' },
            { id: 'known-sack', kind: 'LOOT', name: 'Known Empty Sack', location: 'caves', state: 'EXHAUSTED', knowledge: 'KNOWN', origin: 'MAP_EVOLUTION', detail: 'Party saw it.' },
            { id: 'init-prop', kind: 'OBJECT', name: 'Initial Prop', location: 'caves', state: 'EXHAUSTED', knowledge: 'UNREVEALED', origin: 'INITIAL_MAP', detail: 'Original map prop.' },
            { id: 'container-plug', kind: 'BUILDING', name: 'Container Plug', location: 'caves', state: 'DEACTIVATED', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION', detail: 'Holds cargo.' },
            { id: 'held-loot', kind: 'LOOT', name: 'Held Coin', location: 'container-plug', state: 'AVAILABLE', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION', detail: 'Inside.' },
            { id: 'gateway', kind: 'SUBDUNGEON', name: 'Undercroft', location: 'caves', state: 'OPEN', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION', detail: longProse },
        ],
    });
}

describe('map-compaction-lib & layered thread digests', () => {
    it('extracts [PRIVATE] and [PRIVATE: ...] suffixes verbatim', () => {
        expect(extractPrivateSuffix('Public text. [PRIVATE: DC 15]')).toEqual({
            publicPart: 'Public text.',
            privatePart: '[PRIVATE: DC 15]',
        });
        expect(extractPrivateSuffix('Public text.\n[PRIVATE]\nHidden lever.')).toEqual({
            publicPart: 'Public text.',
            privatePart: '[PRIVATE]\nHidden lever.',
        });
        expect(extractPrivateSuffix('Public only.')).toEqual({
            publicPart: 'Public only.',
            privatePart: '',
        });
    });

    it('filters bloated assets and prunable spent props with strict guardrails', () => {
        const candidates = findCompactionCandidates(sampleMap(), [{ subjectId: 'open-plug', status: 'open' }], {
            frozenAreaIds: ['gate'],
        });
        expect(candidates.bloatedAssets.map(a => a.id)).toEqual(['residents']);
        expect(candidates.prunableProps.map(a => a.id)).toEqual(['old-plug']);
        expect(candidates.mapDetailTokens).toBeGreaterThan(100);
    });

    it('distills detail preserving [PRIVATE] verbatim, skips longer rewrites, and prunes only eligible props', () => {
        const doc = sampleMap();
        const result = applyMapCompaction(doc, {
            detail_compactions: [
                // Omits [PRIVATE] intentionally — code must re-attach it verbatim!
                { asset_id: 'residents', detail: 'By the cave hearth on fixed rations.' },
                // Frozen asset must be skipped.
                { asset_id: 'frozen-guard', detail: 'Short.' },
                // Gateway must be skipped.
                { asset_id: 'gateway', detail: 'Short.' },
            ],
            prune_asset_ids: ['old-plug', 'open-plug', 'known-sack', 'init-prop', 'container-plug', 'frozen-guard'],
        }, { frozenAreaIds: ['gate'], openThreads: [{ subjectId: 'open-plug', status: 'open' }] });

        expect(result.changed).toBe(true);
        expect(result.compactedAssetIds).toEqual(['residents']);
        expect(result.prunedAssetIds).toEqual(['old-plug']);

        const residents = result.document.assets.find(a => a.id === 'residents');
        expect(residents.detail).toBe('By the cave hearth on fixed rations. [PRIVATE: DC 14 Perception reveals the loose slab.]');
        expect(residents.count).toBe(13);
        expect(residents.entity_id).toBe('ent-res');
        expect(residents.state).toBe('ACTIVE');
        expect(result.document.assets.some(a => a.id === 'old-plug')).toBe(false);
        expect(result.document.assets.some(a => a.id === 'open-plug')).toBe(true);
        expect(result.document.assets.some(a => a.id === 'known-sack')).toBe(true);
        expect(result.document.assets.some(a => a.id === 'init-prop')).toBe(true);
        expect(result.document.assets.some(a => a.id === 'container-plug')).toBe(true);
        expect(result.document.assets.find(a => a.id === 'frozen-guard').detail.length).toBeGreaterThan(240);

        // Longer rewrite is skipped.
        const longer = applyMapCompaction(result.document, {
            detail_compactions: [{ asset_id: 'residents', detail: 'A much longer paragraph than the current distilled thirty-four-character summary.' }],
        });
        expect(longer.changed).toBe(false);
    });

    it('partitions and applies layered digests while keeping recent closed tail and open threads verbatim', () => {
        const stored = [
            ...Array.from({ length: 6 }, (_, i) => ({
                id: `digest:l0:${i}`, at: `Day ${i + 1}`, status: 'transformed', op: 'DIGEST',
                compressed: true, layer: 0, cause: `Arc ${i}.`, summary: `Arc ${i} summary.`,
            })),
            ...Array.from({ length: 10 }, (_, i) => ({
                id: `closed:${i}`, at: `Day 7, 0${i}:00`, status: 'resolved', op: 'MOVE_ASSET',
                subjectId: `patrol-${i}`, cause: `Closed event ${i}.`,
            })),
            { id: 'open:1', at: 'Day 8, 00:00', status: 'open', op: 'SET_ASSET', subjectId: 'gate', cause: 'Still barred.' },
        ];
        const parts = partitionLayeredCompression(stored, { keepRecentClosed: 6, maxLayer0: 6 });
        expect(parts.open).toHaveLength(1);
        expect(parts.agingClosed).toHaveLength(4);
        expect(parts.retainedClosed).toHaveLength(6);
        expect(parts.promotingArcs).toHaveLength(3);
        expect(parts.keptArcDigests).toHaveLength(3);

        const next = applyLayeredThreadDigests({ 'LOC:1': stored }, 'LOC:1', {
            newEraDigests: [{ at: 'Day 1 – Day 3', summary: 'Early raids settled.' }],
            newArcDigests: [{ at: 'Day 7, 00:00 – 03:00', summary: 'Morning patrols quiet.' }],
            keptEraDigests: parts.eraDigests,
            keptArcDigests: parts.keptArcDigests,
            retainedClosed: parts.retainedClosed,
        });
        const list = next['LOC:1'];
        expect(formatEvolutionThreadLine(list[0])).toContain('ERA DIGEST (L1): Early raids settled.');
        expect(list.filter(item => item.compressed && item.layer === 1)).toHaveLength(1);
        expect(list.filter(item => item.compressed && item.layer === 0)).toHaveLength(4);
        expect(list.filter(item => !item.compressed && item.status !== 'open')).toHaveLength(6);
        expect(list.at(-1)).toMatchObject({ id: 'open:1', status: 'open' });
    });
});
