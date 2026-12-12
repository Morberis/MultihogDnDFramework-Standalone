import { POPUP_RESULT, POPUP_TYPE, Popup } from '../popup.js';
import { refreshAgentManifestNow } from './agent-view-refresh.js';
import { fileToDataUrl } from './image-file.js';
import { readCampaignLoreCatalog, readCampaignLoreContext } from './lore-catalog.js';
import { captureLorebookTask } from './lorebook-actions.js';
import { buildSillyTavernWorldSource, readSillyTavernPng, readSillyTavernWorldInfo } from './sillytavern-card-data.js';
import { createVisualReferenceEditor } from './visual-reference-editor.js';
import { WORLD_IMPORT_BOOK_LIMIT, WORLD_IMPORT_DEFAULT_CHUNK_TOKENS, WORLD_IMPORT_MAX_CHUNK_TOKENS,
    WORLD_IMPORT_MIN_CHUNK_TOKENS, WORLD_IMPORT_SOURCE_LIMIT } from './world-import-limits.js';

const TITLE = 'Import World';
const FILE_LIMIT = 8 * 1024 * 1024;
const encoder = new TextEncoder();

async function readWorldFiles(files) {
    if (files.length > WORLD_IMPORT_BOOK_LIMIT) throw new Error(`Choose up to ${WORLD_IMPORT_BOOK_LIMIT} World Info books.`);
    const worldBooks = [];
    let bytes = 0;
    for (const upload of files) {
        try {
            if (upload.size > FILE_LIMIT) throw new Error('Choose a file up to 8 MB.');
            const png = /\.png$/i.test(upload.name);
            const payload = png ? readSillyTavernPng(new Uint8Array(await upload.arrayBuffer())) : JSON.parse(await upload.text());
            const entries = png ? null : readSillyTavernWorldInfo(payload);
            if (!entries) {
                if (files.length > 1) throw new Error('Select one character card or a set of World Info JSON files.');
                return { source: buildSillyTavernWorldSource(payload), artwork: png ? new Blob([upload], { type: 'image/png' }) : null };
            }
            bytes += encoder.encode(upload.name).length;
            for (const entry of entries) bytes += encoder.encode(entry).length;
            if (bytes > WORLD_IMPORT_SOURCE_LIMIT) throw new Error('World Info text exceeds 2 MB. Select fewer books per import.');
            worldBooks.push({ name: upload.name, entries });
        } catch (error) {
            const reason = error instanceof SyntaxError ? 'This file does not contain valid JSON.' : error.message;
            throw new Error(`${upload.name} · ${reason}`, { cause: error });
        }
    }
    return { worldBooks };
}

async function chooseWorldSource() {
    const root = document.createElement('div');
    root.innerHTML = `
        <h3>Create or Import World</h3>
        <p>Choose a SillyTavern character card, one or more World Info books, or type or paste setting text.</p>
        <div style="display:flex;flex-wrap:wrap;gap:8px">
            <button type="button" class="menu_button" data-browse style="width:max-content;white-space:nowrap">Choose files</button>
            <button type="button" class="menu_button" data-clear style="width:max-content;white-space:nowrap;display:none">Clear books</button>
        </div>
        <input type="file" accept=".png,.json" multiple hidden>
        <label class="rt-npc-form-label" data-source-label>World source
            <textarea class="text_pole" rows="10" data-source placeholder="Type or paste world text, setting details, or ideas here"></textarea>
        </label>
        <label class="rt-npc-form-label">Extra instructions (optional)
            <textarea class="text_pole" rows="3" maxlength="8000" data-instructions placeholder="For example, focus on locations and factions."></textarea>
        </label>
        <label class="rt-npc-form-label">Source tokens per chunk
            <input type="number" class="text_pole" data-chunk-tokens min="${WORLD_IMPORT_MIN_CHUNK_TOKENS}" max="${WORLD_IMPORT_MAX_CHUNK_TOKENS}"
                step="1" value="${WORLD_IMPORT_DEFAULT_CHUNK_TOKENS}" style="width:10ch">
        </label>
        <p>Books are processed one at a time. Each completed chunk is saved as it finishes.</p>
        <p data-status role="status"></p>`;
    const browse = root.querySelector('[data-browse]');
    const clear = root.querySelector('[data-clear]');
    const file = root.querySelector('input[type="file"]');
    const source = root.querySelector('[data-source]');
    const sourceLabel = root.querySelector('[data-source-label]');
    const chunkTokens = root.querySelector('[data-chunk-tokens]');
    const instructions = root.querySelector('[data-instructions]');
    const status = root.querySelector('[data-status]');
    let artwork = null;
    let worldBooks = null;
    const showBookSelection = () => {
        sourceLabel.style.display = worldBooks ? 'none' : '';
        clear.style.display = worldBooks ? '' : 'none';
    };
    clear.addEventListener('click', () => {
        worldBooks = null;
        file.value = '';
        status.textContent = '';
        showBookSelection();
    });
    browse.addEventListener('click', () => {
        file.value = '';
        file.click();
    });
    file.addEventListener('change', async () => {
        const files = Array.from(file.files);
        if (!files.length) return;
        browse.disabled = true;
        clear.disabled = true;
        source.disabled = true;
        status.textContent = 'Reading files…';
        try {
            const loaded = await readWorldFiles(files);
            worldBooks = loaded.worldBooks || null;
            artwork = loaded.artwork || null;
            source.value = loaded.source || '';
            showBookSelection();
            status.textContent = worldBooks ? `Selected books · ${worldBooks.map(book => book.name).join(', ')}`
                : `${files[0].name}${artwork ? ' · Artwork available after import' : ''}`;
        } catch (error) {
            status.textContent = worldBooks || source.value.trim() ? `${error.message} Previous source kept.` : error.message;
        } finally {
            browse.disabled = false;
            clear.disabled = false;
            source.disabled = false;
        }
    });
    const result = await new Popup(root, POPUP_TYPE.CONFIRM, '', {
        wide: true, okButton: TITLE, cancelButton: 'Cancel',
        onClosing: popup => {
            if (popup.result !== POPUP_RESULT.AFFIRMATIVE) return true;
            if (browse.disabled) return false;
            const value = source.value.trim();
            if (!worldBooks && !value) {
                status.textContent = 'Choose a card or World Info book, or enter world text.';
                return false;
            }
            if (encoder.encode(value).length > WORLD_IMPORT_SOURCE_LIMIT) {
                status.textContent = 'World text exceeds 2 MB. Shorten it or import it in sections.';
                return false;
            }
            if (!chunkTokens.value || !chunkTokens.checkValidity()) {
                status.textContent = `Choose a whole number from ${WORLD_IMPORT_MIN_CHUNK_TOKENS} to ${WORLD_IMPORT_MAX_CHUNK_TOKENS} tokens.`;
                return false;
            }
            return true;
        },
    }).show();
    return result === POPUP_RESULT.AFFIRMATIVE ? {
        source: source.value.trim(), extraInstructions: instructions.value.trim(), artwork, worldBooks, chunkTokens: chunkTokens.valueAsNumber,
    } : null;
}

async function attachCardArtwork(artwork, affectedIds, isCurrent) {
    const { entries } = await readCampaignLoreCatalog();
    if (!isCurrent()) return;
    const targets = entries.filter(row => affectedIds.has(row.id) && ['NPC', 'LOC'].includes(row.category));
    if (!targets.length) {
        toastr.info('PNG artwork needs an imported NPC or location to attach to.', TITLE);
        return;
    }

    const src = await fileToDataUrl(artwork);
    if (!isCurrent()) return;
    const root = document.createElement('div');
    root.innerHTML = `
        <h3>Attach Card Artwork</h3>
        <img alt="Card artwork" style="max-width:100%;max-height:180px;object-fit:contain">
        <label class="rt-npc-form-label">Apply this image to
            <select class="text_pole"><option value="">Choose an imported NPC or location</option></select>
        </label>
        <p data-status role="status"></p>`;
    root.querySelector('img').src = src;
    const select = root.querySelector('select');
    const status = root.querySelector('[data-status]');
    for (const row of targets) {
        select.add(new Option(row.category === 'LOC' ? `Location · ${row.path}` : `NPC · ${row.label}`, row.id));
    }
    let applying = false;
    const editors = new Map();
    await new Popup(root, POPUP_TYPE.CONFIRM, '', {
        okButton: 'Attach Image', cancelButton: 'Skip',
        onClosing: async popup => {
            if (applying) return false;
            if (popup.result !== POPUP_RESULT.AFFIRMATIVE || !isCurrent()) return true;
            const row = targets.find(target => target.id === select.value);
            if (!row) {
                status.textContent = 'Choose an NPC or location.';
                return false;
            }
            applying = true;
            select.disabled = true;
            status.textContent = 'Saving artwork…';
            try {
                const location = row.category === 'LOC';
                if (!editors.has(row.id)) editors.set(row.id, createVisualReferenceEditor({
                    field: location ? 'customLocationImages' : 'customPortraits',
                    key: location ? row.path : row.label,
                    selector: { kind: location ? 'location' : 'npc', entryId: row.id },
                }));
                await editors.get(row.id).apply(src);
                if (isCurrent()) {
                    toastr.success('Card artwork attached.', TITLE);
                    void refreshAgentManifestNow().catch(console.error);
                }
                return true;
            } catch (error) {
                status.textContent = error.message || 'The artwork could not be saved.';
                return !isCurrent();
            } finally {
                applying = false;
                select.disabled = false;
            }
        },
    }).show();
}

export async function showWorldImport() {
    const task = captureLorebookTask({ label: TITLE });
    const owner = readCampaignLoreContext();
    const isCurrent = () => task.isCurrent() && readCampaignLoreContext()?.scopeId === owner?.scopeId;
    try {
        if (!owner) return;
        const input = await chooseWorldSource();
        if (!input || !isCurrent()) return;
        toastr.info('Importing world lore. Follow progress in the Lorebook Agent terminal.', TITLE);
        const result = await task.run({ mode: 'world-import', instruction: input.source, extraInstructions: input.extraInstructions,
            worldBooks: input.worldBooks, chunkTokens: input.chunkTokens });
        if (!isCurrent() || result.detached) return;
        const affectedIds = new Set((result.jobResults || []).filter(job => job.kind === 'lorebook-agent')
            .flatMap(job => job.output?.affectedIds || []));
        if (!result.success) {
            if (affectedIds.size) {
                toastr.info(`Kept lore from completed chunks in ${affectedIds.size} campaign ${affectedIds.size === 1 ? 'entry' : 'entries'}.`, TITLE);
                void refreshAgentManifestNow().catch(console.error);
            }
            if (result.status !== 'failed' || !result.message) {
                const error = result.jobs?.find(job => job.kind === 'lorebook-agent' && job.error)?.error;
                toastr.warning(error?.message || 'The world import did not finish.', TITLE);
            }
            return;
        }
        if (!affectedIds.size) {
            toastr.info('The Lorebook Agent found no new world lore to import.', TITLE);
            return;
        }
        toastr.success(`Imported world lore into ${affectedIds.size} campaign ${affectedIds.size === 1 ? 'entry' : 'entries'}.`, TITLE);
        if (input.artwork) await attachCardArtwork(input.artwork, affectedIds, isCurrent);
    } catch (error) {
        if (isCurrent()) toastr.error(error.message || 'The world import could not be completed.', TITLE);
    }
}
