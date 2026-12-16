import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { buildSillyTavernLoreBlock, buildSillyTavernWorldSource, readSillyTavernCards, readSillyTavernLoreBlock, readSillyTavernPng, readSillyTavernWorldInfo }
    from '../../../multihog/sillytavern-card-data.js';
import { extractLibraryIdentityContent } from '../npc-library-lib.js';
import { splitEmbeddedCore } from '../../../../../src/lorebooks/entity-fields.js';

describe('SillyTavern verbatim import', () => {
    it('uses the V3 data fields once and includes only enabled lore text and keywords', () => {
        const description = 'She said "stay".\r\n  {{user}} stayed.\r\n\r\nA second paragraph.';
        const lore = 'A path to C:\\Woods.\r\n[CORE]\r\nFriendship/Rapport: an old feud.\r\n[/CORE]';
        const card = {
            spec: 'chara_card_v3', spec_version: '3.0', name: 'Root name',
            description, personality: 'Root personality', scenario: 'Root scenario',
            talkativeness: 0.5, extensions: { root: true },
            data: {
                name: '  Sera  ', description: ` ${description} \r\n`, personality: ' \r\n ',
                scenario: 'A rainy road.', first_mes: ' Hello. ', mes_example: 'Sera: "Good evening."',
                alternate_greetings: ['  One.\r\nTwo. ', '  ', false, ' Three. '],
                creator_notes: 'Author notes', system_prompt: 'System instructions',
                group_only_greetings: ['Group greeting'],
                character_book: { extensions: { engine: true }, entries: [
                    { id: 8, comment: 'The Woods', name: 'Other title', keys: ['Woods', 'Pine'],
                        enabled: true, content: lore, use_regex: true, insertion_order: 100,
                        extensions: { depth: 4, sticky: 2 } },
                    { name: 'Name fallback', content: 'Keep this.' },
                    { keys: ['Key fallback'], content: 'Keep this as well.' },
                    { content: 'Generic title.' },
                    { enabled: false, content: 'Disabled text.' },
                    { name: 'Blank entry', content: ' \r\n ' },
                ] },
            },
        };
        const expected = [
            'Name: Sera', `## Description\n${description.replaceAll('\r\n', '\n')}`,
            '## Scenario\nA rainy road.', '## First Message\nHello.',
            '## Alternate Greetings\nOne.\nTwo.\n\nThree.',
            '## Example Dialogue\nSera: "Good evening."',
            `## Embedded Lorebook\n### The Woods\nKeywords: Woods, Pine\n${lore.replaceAll('\r\n', '\n')}`,
            '### Name fallback\nKeep this.',
            '### Key fallback\nKeywords: Key fallback\nKeep this as well.',
            '### Entry\nGeneric title.',
        ].join('\n\n');
        const block = buildSillyTavernLoreBlock(card);
        expect(readSillyTavernLoreBlock(block)).toBe(expected);
        expect(block).not.toMatch(/extensions|spec_version|talkativeness|use_regex|insertion_order|creator_notes|character_book/);
        expect(extractLibraryIdentityContent(block)).toBe(block);
        expect(splitEmbeddedCore(block)).toEqual({
            hasCore: true, fields: [{ key: 'SillyTavern Lore', value: expected }], content: '',
        });
    });

    it('preserves SillyTavern Lore when chronicle text follows the block', () => {
        const block = '[CORE]\r\nSillyTavern Lore:\r\nName: Sera\r\n\r\n## Description\r\nQuiet miller.\r\n[/CORE]\r\n\r\n[Day 1, 11:00 AM] Met at the sluice.';
        expect(splitEmbeddedCore(block)).toEqual({
            hasCore: true,
            fields: [{ key: 'SillyTavern Lore', value: 'Name: Sera\n\n## Description\nQuiet miller.' }],
            content: '[Day 1, 11:00 AM] Met at the sluice.',
        });
    });

    it('formats V1 and V2 cards and omits empty optional sections', () => {
        const data = { name: 'Sera', personality: ' Patient. ', alternate_greetings: [' '], character_book: { entries: [{ enabled: false, content: 'Omit.' }] } };
        const v1 = buildSillyTavernLoreBlock(data);
        expect(readSillyTavernLoreBlock(v1)).toBe('Name: Sera\n\n## Personality\nPatient.');
        expect(buildSillyTavernLoreBlock({ spec: 'chara_card_v2', description: 'Omit root.', data })).toBe(v1);
    });

    it('imports only the narrative fields of a selected persona backup record', () => {
        const [persona] = readSillyTavernCards({
            personas: { 'portrait.png': 'Sera' },
            persona_descriptions: { 'portrait.png': { description: '  Quiet.\r\n  Careful. ', depth: 4, title: 'Metadata' } },
        }, 'persona');
        expect(readSillyTavernLoreBlock(buildSillyTavernLoreBlock(persona.verbatimPayload)))
            .toBe('Name: Sera\n\n## Description\nQuiet.\n  Careful.');
    });
});

describe('SillyTavern world source', () => {
    it('reads standalone World Info once from its UID-keyed entries with source metadata', () => {
        const entries = readSillyTavernWorldInfo({ entries: {
            3: { uid: 3, content: 'The north gate closes at dusk.', key: ['North Gate'], keysecondary: ['Night'], disable: true, order: 10 },
            9: { uid: 9, comment: 'Market', content: 'The market opens at dawn.', automationId: 'st-script' },
        }, originalData: { entries: [{ content: 'Duplicate content' }] } });
        expect(entries).toEqual([
            '### North Gate\nDisabled in source book.\nKeywords: North Gate\nSecondary filters: Night\nThe north gate closes at dusk.',
            '### Market\nThe market opens at dawn.',
        ]);
        expect(readSillyTavernWorldInfo({ data: { character_book: { entries: [] } } })).toBeNull();
    });

    it.each([['chara_card_v2', 'chara'], ['chara_card_v3', 'ccv3']])('extracts %s PNG world material', (spec, keyword) => {
        const card = { spec, data: { name: 'Ashford', scenario: 'The charter is in force.',
            group_only_greetings: ['The watch assembles.'], system_prompt: 'Fires are illegal.',
            character_book: { entries: [{ enabled: false, name: 'Watch', keys: ['City Watch'], secondary_keys: ['Ashford'],
                content: 'The watch patrols the walls.' }] } } };
        const metadata = Buffer.from(`${keyword}\0${Buffer.from(JSON.stringify(card)).toString('base64')}`);
        const chunk = Buffer.alloc(metadata.length + 12);
        chunk.writeUInt32BE(metadata.length);
        chunk.write('tEXt', 4);
        metadata.copy(chunk, 8);
        const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk,
            Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 0, 0, 0, 0])]);
        const source = buildSillyTavernWorldSource(readSillyTavernPng(png));
        expect(source).toContain('Name: Ashford');
        expect(source).toContain('The charter is in force.');
        expect(source).toContain('The watch assembles.');
        expect(source).toContain('Fires are illegal.');
        expect(source).toContain('### Watch\nDisabled in source card.\nKeywords: City Watch\nSecondary keywords: Ashford');
        expect(source).toContain('The watch patrols the walls.');
    });
});
