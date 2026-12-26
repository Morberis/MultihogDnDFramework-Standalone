import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../popup.js', () => ({ Popup: vi.fn(), POPUP_RESULT: { AFFIRMATIVE: 1 }, POPUP_TYPE: { CONFIRM: 2 } }));
vi.mock('../../../multihog/agent-view-refresh.js', () => ({ refreshAgentManifestNow: vi.fn() }));
vi.mock('../../../multihog/image-file.js', () => ({ fileToDataUrl: vi.fn() }));
vi.mock('../../../multihog/lore-catalog.js', () => ({ readCampaignLoreCatalog: vi.fn() }));
vi.mock('../../../multihog/visual-reference-editor.js', () => ({ createVisualReferenceEditor: vi.fn() }));

import { createWorldImportControls, readWorldFiles, WORLD_IMPORT_LARGE_CHUNK_WARNING } from '../../../multihog/world-import-client.js';
import { WORLD_IMPORT_BOOK_LIMIT, WORLD_IMPORT_SOURCE_LIMIT } from '../../../multihog/world-import-limits.js';

function makeWorldInfoFile(name, entries) {
    const payload = {
        entries: Object.fromEntries(entries.map((entry, index) => [
            String(index),
            typeof entry === 'string' ? { uid: index, content: entry, disable: false } : entry,
        ])),
    };
    const text = JSON.stringify(payload);
    return {
        name,
        size: text.length,
        async text() { return text; },
    };
}

function makeCardFile(name, cardName) {
    const text = JSON.stringify({ spec: 'chara_card_v2', data: { name: cardName, description: 'A wandering sage.' } });
    return {
        name,
        size: text.length,
        async text() { return text; },
    };
}

function makeElement(initial = {}) {
    const listeners = new Map();
    const classes = new Set();
    return {
        style: {},
        disabled: false,
        hidden: false,
        value: '',
        textContent: '',
        files: [],
        classList: {
            add: cls => classes.add(cls),
            remove: cls => classes.delete(cls),
            contains: cls => classes.has(cls),
        },
        ...initial,
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        async dispatch(type) {
            for (const fn of listeners.get(type) || []) await fn();
        },
    };
}

function makeControlsRoot() {
    const browse = makeElement({ textContent: 'Choose files' });
    const clearBtn = makeElement({ style: { display: 'none' } });
    const file = makeElement({ click: vi.fn() });
    const source = makeElement();
    const sourceLabel = makeElement();
    const chunkTokens = makeElement({ value: '4000', valueAsNumber: 4000 });
    const instructions = makeElement();
    const estimate = makeElement({ hidden: true });
    const status = makeElement();
    const selectors = new Map([
        ['[data-browse]', browse],
        ['[data-clear]', clearBtn],
        ['input[type="file"]', file],
        ['[data-source]', source],
        ['[data-source-label]', sourceLabel],
        ['[data-chunk-tokens]', chunkTokens],
        ['[data-instructions]', instructions],
        ['[data-estimate]', estimate],
        ['[data-status]', status],
    ]);
    return {
        elements: { browse, clearBtn, file, source, sourceLabel, chunkTokens, instructions, estimate, status },
        root: {
            innerHTML: '',
            querySelector: selector => selectors.get(selector) || null,
        },
    };
}

describe('world import additive file selection', () => {
    it('appends newly read World Info books onto existingBooks', async () => {
        const first = await readWorldFiles([makeWorldInfoFile('folder-a.json', ['Ashford Keep'])]);
        const combined = await readWorldFiles(
            [makeWorldInfoFile('folder-b.json', ['Silverwood']), makeWorldInfoFile('folder-c.json', ['Iron Guild'])],
            first.worldBooks,
        );

        expect(combined.worldBooks).toEqual([
            { name: 'folder-a.json', entries: ['### Entry 0\nAshford Keep'] },
            { name: 'folder-b.json', entries: ['### Entry 0\nSilverwood'] },
            { name: 'folder-c.json', entries: ['### Entry 0\nIron Guild'] },
        ]);
    });

    it('enforces book count and byte size limits across combined selections', async () => {
        const existing = Array.from({ length: WORLD_IMPORT_BOOK_LIMIT }, (_, index) => ({
            name: `book-${index}.json`,
            entries: ['Lore'],
        }));
        await expect(readWorldFiles([makeWorldInfoFile('extra.json', ['Overflow'])], existing))
            .rejects.toThrow(`Choose up to ${WORLD_IMPORT_BOOK_LIMIT} World Info books.`);

        const largeText = 'x'.repeat(WORLD_IMPORT_SOURCE_LIMIT - 100);
        await expect(readWorldFiles(
            [makeWorldInfoFile('second.json', ['y'.repeat(200)])],
            [{ name: 'first.json', entries: [largeText] }],
        )).rejects.toThrow('World Info text exceeds 2 MB.');
    });

    it('rejects a character card when World Info books are already queued', async () => {
        await expect(readWorldFiles(
            [makeCardFile('hero.json', 'Aria')],
            [{ name: 'folder-a.json', entries: ['Ashford Keep'] }],
        )).rejects.toThrow('Select one character card or a set of World Info JSON files.');
    });

    it('accumulates World Info books across multiple selections in createWorldImportControls', async () => {
        const { root, elements } = makeControlsRoot();
        const onChange = vi.fn();
        const controls = createWorldImportControls(root, { onChange });

        elements.file.files = [makeWorldInfoFile('folder-a.json', ['Ashford Keep'])];
        await elements.file.dispatch('change');

        expect(controls.getValue().worldBooks).toEqual([{ name: 'folder-a.json', entries: ['### Entry 0\nAshford Keep'] }]);
        expect(elements.browse.textContent).toBe('Add files');
        expect(elements.status.textContent).toBe('Selected books (1) · folder-a.json');

        elements.file.files = [makeWorldInfoFile('folder-b.json', ['Silverwood'])];
        await elements.file.dispatch('change');

        expect(controls.getValue().worldBooks).toEqual([
            { name: 'folder-a.json', entries: ['### Entry 0\nAshford Keep'] },
            { name: 'folder-b.json', entries: ['### Entry 0\nSilverwood'] },
        ]);
        expect(controls.getValue().fileLabel).toBe('folder-a.json, folder-b.json');
        expect(elements.browse.textContent).toBe('Add files');
        expect(elements.status.textContent).toBe('Selected books (2) · folder-a.json, folder-b.json');

        // Selecting a character card while books are queued keeps the accumulated books.
        elements.file.files = [makeCardFile('hero.json', 'Aria')];
        await elements.file.dispatch('change');
        expect(controls.getValue().worldBooks).toHaveLength(2);
        expect(elements.status.textContent).toContain('Previous source kept.');

        controls.clear();
        expect(controls.getValue().worldBooks).toBeNull();
        expect(elements.browse.textContent).toBe('Choose files');
    });

    it('displays a live sequential LLM pass estimate and warns for large imports', async () => {
        const { root, elements } = makeControlsRoot();
        const controls = createWorldImportControls(root);

        expect(elements.estimate.hidden).toBe(true);
        expect(elements.estimate.textContent).toBe('');

        elements.source.value = 'A compact tavern setting.';
        await elements.source.dispatch('input');
        expect(elements.estimate.hidden).toBe(false);
        expect(elements.estimate.textContent).toContain('~1 sequential Lorebook Agent LLM pass');
        expect(elements.estimate.classList.contains('rt-world-import-estimate-warn')).toBe(false);

        const largeEntry = 'L'.repeat(200 * 1024);
        elements.file.files = [makeWorldInfoFile('huge.json', [largeEntry])];
        await elements.file.dispatch('change');
        expect(WORLD_IMPORT_LARGE_CHUNK_WARNING).toBe(12);
        expect(elements.estimate.hidden).toBe(false);
        expect(elements.estimate.classList.contains('rt-world-import-estimate-warn')).toBe(true);
        expect(elements.estimate.textContent).toContain('native SillyTavern World Info');

        elements.chunkTokens.value = '16000';
        elements.chunkTokens.valueAsNumber = 16000;
        await elements.chunkTokens.dispatch('input');
        expect(elements.estimate.classList.contains('rt-world-import-estimate-warn')).toBe(false);
        expect(elements.estimate.textContent).toContain((16000).toLocaleString());

        controls.clear();
        expect(elements.estimate.hidden).toBe(true);
        expect(elements.estimate.textContent).toBe('');
        expect(elements.estimate.classList.contains('rt-world-import-estimate-warn')).toBe(false);
    });
});
