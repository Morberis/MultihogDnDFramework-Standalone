import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { normalizeGmContent, unwrapManagedSectionContent } from '../src/state/sysprompt-content.js';
import { RT_PROMPTS } from '../constants.js';
import { DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT } from '../map-agent-classifier.js';

describe('system-prompt section content normalization', () => {
    const tag = 'homebrew_and_custom_classes';
    const rollPlacementRule = 'Put every attack, save, skill check, and damage roll on its own line. Leave a blank line before and after each roll; never place narration on the same line as a roll.';
    const corrupted = `<homebrew_and_custom_classes>
<homebrew_and_custom_classes>
<homebrew_and_custom_classes>
Non-standard/homebrew classes use thematic BAB progression.
</homebrew_and_custom_classes>
test
</homebrew_and_custom_classes>
test
</homebrew_and_custom_classes>`;

    it('repairs repeated editor wrappers without losing appended instructions', () => {
        expect(normalizeGmContent(tag, corrupted)).toBe(`<homebrew_and_custom_classes>
Non-standard/homebrew classes use thematic BAB progression.
test
test
</homebrew_and_custom_classes>`);
    });

    it('is idempotent across repeated saves', () => {
        const normalized = normalizeGmContent(tag, corrupted);
        expect(normalizeGmContent(tag, normalized)).toBe(normalized);
    });

    it('presents only the editable body when the outer tag is managed', () => {
        expect(unwrapManagedSectionContent(tag, `<${tag}>\nAdd one rule.\n</${tag}>`)).toBe('Add one rule.');
    });

    it('requires a new action after an out-of-range attack attempt', () => {
        const expectedBlock = `<spatial_and_entity_constraints>
Out-of-range attack attempt → note {{user}} couldn't attack due to range; ask for another action. Max active [PARTY] size = 5 + {{user}} (no more added); cap doesn't apply to [BENCHED PARTY].
</spatial_and_entity_constraints>`;
        const sources = [
            RT_PROMPTS['sysprompt.txt'],
            RT_PROMPTS['sysprompt_legacy.txt'],
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];

        for (const source of sources) expect(source.replaceAll('\r\n', '\n')).toContain(expectedBlock);
    });

    it('ships the travel random-event contract in every narrator prompt source', () => {
        const expectedBlock = `<random_events>
Occasionally during travel or time skips, roll an unmodified d20. ≥10 = event occurs. Only then roll again: ≤8 negative, 9–11 ambiguous, ≥12 favorable. Not used for rest interruption.

If the party is traveling through a dangerous area, you can narrate enemy encounters anyway, regardless of the random event roll. It is not the only source of enemies during travel.
</random_events>`;
        const sources = [
            RT_PROMPTS['sysprompt.txt'],
            RT_PROMPTS['sysprompt_legacy.txt'],
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];

        for (const source of sources) {
            expect(source.replaceAll('\r\n', '\n')).toContain(expectedBlock);
            expect(source).not.toContain('Batch both RollTheDice calls together');
        }
    });

    it('keeps combat roll placement consistent in the shipped narrator prompts', () => {
        const sources = [
            RT_PROMPTS['sysprompt.txt'],
            RT_PROMPTS['sysprompt_legacy.txt'],
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];
        for (const source of sources) expect(source).toContain(rollPlacementRule);
    });

    it('spells out damage types in every shipped combat prompt example', () => {
        const sources = [
            readFileSync(new URL('../constants.js', import.meta.url), 'utf8'),
            readFileSync(new URL('../index.js', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];
        const abbreviatedDamage = /\b\d+d\d+(?:[+-]\d+)?\s*[BPS]\b/i;

        for (const source of sources) expect(source).not.toMatch(abbreviatedDamage);
    });

    it('keeps every shipped mapping module synchronized with the root source text', () => {
        const normalize = (value) => String(value).replaceAll('\r\n', '\n');
        const mappingModule = (value) => normalize(value).match(
            /<dungeon_reality_and_hidden_mapping>[\s\S]*?<\/dungeon_reality_and_hidden_mapping>/,
        )?.[0];
        const source = mappingModule(readFileSync(new URL('../dungeon_reality_and_hidden_mapping.txt', import.meta.url), 'utf8'));

        expect(mappingModule(RT_PROMPTS['sysprompt.txt'])).toBe(source);
        expect(mappingModule(RT_PROMPTS['sysprompt_legacy.txt'])).toBe(source);
        expect(mappingModule(readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'))).toBe(source);
        expect(mappingModule(readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'))).toBe(source);
    });

    it('ships the compact read-only dungeon reality contract in narrator prompts and full schema rules in the Map Agent', () => {
        const sources = [
            RT_PROMPTS['sysprompt.txt'],
            RT_PROMPTS['sysprompt_legacy.txt'],
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];

        for (const source of sources) {
            expect(source).toContain('[DUNGEON_REALITY — INTERNAL GM CANON]');
            expect(source).toContain('Successful Perception checks reveal existing hidden assets/creatures in DUNGEON_REALITY—they never spawn new ones.');
            expect(source).toContain('external post-turn Map Agent handles all map creation');
            expect(source).toContain('Keep the Location footer coarse-to-fine');
            expect(source).not.toContain('CreateAreaMap');
            expect(source).not.toContain('<standalone_parent_maps>');
            expect(source).not.toContain('<sub_child_maps>');
            expect(source).not.toContain('<BUILDING_promotion>');
            expect(source).not.toContain('<map_assets>');
            expect(source).not.toContain('<field_rules>');
            expect(source).not.toContain('<div hidden data-dungeon-map>');
            expect(source).not.toContain('CreateDungeonMap');
            expect(source).not.toContain('Lorebook Agent');
        }

        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('<standalone_parent_maps>');
        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('<sub_child_maps>');
        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('<BUILDING_promotion>');
        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('<map_assets>');
        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('<field_rules>');
        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('nesting depth limit of 3');
        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('SETTLEMENT itself can never be nested');
        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('include: ["Exact Current SUB* Name"]');
        expect(DEFAULT_MAP_AGENT_CLASSIFIER_SYSTEM_PROMPT).toContain('LOCKED ROOM 1 CANON');
    });

    it('omits model-owned bench ETA rules and level_up_protocol in both stock prompts', () => {
        const prompts = [
            RT_PROMPTS['sysprompt.txt'],
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            RT_PROMPTS['sysprompt_legacy.txt'],
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];
        for (const source of prompts) {
            expect(source).not.toContain('<bench_ETA_system>');
            expect(source).not.toContain('<level_up_protocol>');
            expect(source).not.toContain('</level_up_protocol>');
            expect(source).toContain('<xp_system>');
            expect(source).toContain("Upon rejoin, don't declare stats again");
        }
    });
});
