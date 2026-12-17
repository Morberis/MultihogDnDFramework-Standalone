import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { MODULE_BOOK_CATEGORY, MODULE_DISPLAY_LABEL, DEFAULT_MODULES } from '../src/state/default-modules.js';

const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const panelBuilderSource = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
const controlsSource = readFileSync(new URL('../../../multihog/lore-definition-controls.js', import.meta.url), 'utf8');

describe('MODULE_BOOK_CATEGORY & MODULE_DISPLAY_LABEL', () => {
    it('maps every stock module id to the exact lorebook name suffix the router files entries into (without situation)', () => {
        // Must mirror router.js's catMap so the UI can never drift from what actually gets written.
        expect(MODULE_BOOK_CATEGORY).toEqual({
            npc: 'NPCs',
            loc: 'Locations',
            fac: 'Factions',
            quest: 'Quests',
            event: 'Events',
            lore: 'Lore',
            world: 'World',
        });
        expect(MODULE_DISPLAY_LABEL).toEqual({
            npc: 'NPCs',
            loc: 'Locations',
            fac: 'Factions',
            quest: 'Quests',
            event: 'Events & Threads',
            lore: 'Lore',
            world: 'World',
        });
    });

    it('has an entry for every key in DEFAULT_MODULES', () => {
        for (const id of Object.keys(DEFAULT_MODULES)) {
            expect(MODULE_BOOK_CATEGORY[id]).toBeTruthy();
            expect(MODULE_DISPLAY_LABEL[id]).toBeTruthy();
        }
        expect(DEFAULT_MODULES).not.toHaveProperty('situation');
    });
});

describe('Modular Repertoire UI shows real lorebook names, not just raw tags', () => {
    it('index.js threads MODULE_BOOK_CATEGORY into createPanel dependencies', () => {
        expect(indexSource).toContain('MODULE_BOOK_CATEGORY,');
    });

    it('the owning view labels stock module rows safely with the display label and the tag', () => {
        expect(panelBuilderSource).toContain('mountLoreDefinitionControls(agentPanel, { buildSlotBar })');
        expect(controlsSource).toContain('label.textContent = `${MODULE_DISPLAY_LABEL[id] || MODULE_BOOK_CATEGORY[id] || config.tag} (${config.tag})`');
    });

    it('custom tag rows show the acknowledged resulting lorebook name', () => {
        expect(controlsSource).toContain('preview.textContent = `→ ..._${tag.tag.charAt(0).toUpperCase()}${tag.tag.slice(1).toLowerCase()}`');
    });
});
