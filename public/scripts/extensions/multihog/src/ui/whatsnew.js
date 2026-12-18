import { multihogFetch } from '../../../../multihog/api-fetch.js';

const notesUrl = new URL('../../whatsnew.md', import.meta.url);
const seenKey = 'multihog.lastSeenPatchId';
let notesPromise;
let latestPatchId = '';
let lastSeenPatchId = '';
let installed = false;
let opening = false;

export function getPatchId(markdown) {
    return /^\s*<!--\s*patch-id:\s*([^\s]+)\s*-->/i.exec(markdown)?.[1] || '';
}

export function hasUnreadNotes() {
    return Boolean(latestPatchId && latestPatchId !== lastSeenPatchId);
}

function updateIndicator() {
    document.querySelectorAll('.rt-whatsnew-indicator').forEach(button => {
        button.hidden = !hasUnreadNotes();
    });
}

function loadNotes() {
    notesPromise ??= multihogFetch(notesUrl, { cache: 'no-cache' }).then(async response => {
        if (!response.ok) throw new Error(`Could not load patch notes (${response.status})`);
        const markdown = await response.text();
        latestPatchId = getPatchId(markdown);
        updateIndicator();
        return markdown;
    }).catch(error => {
        notesPromise = undefined;
        throw error;
    });
    return notesPromise;
}

async function showNotes() {
    if (opening) return;
    opening = true;
    try {
        const markdown = await loadNotes();
        const converter = new globalThis.showdown.Converter({ tables: true, noHeaderId: true });
        const content = document.createElement('div');
        content.className = 'rt-whatsnew-content';
        content.innerHTML = globalThis.DOMPurify.sanitize(converter.makeHtml(markdown.replace(/^\s*<!--\s*patch-id:[\s\S]*?-->\s*/i, '')));
        content.querySelectorAll('img[src]').forEach(image => {
            image.src = new URL(image.getAttribute('src'), notesUrl).href;
        });
        const { Popup, POPUP_TYPE } = await import('../../../../popup.js');
        const popup = new Popup(content, POPUP_TYPE.TEXT, '', { leftAlign: true, allowVerticalScrolling: true, okButton: 'Close' });
        popup.dlg.classList.add('rt-whatsnew-popup');
        await popup.show();
        if (latestPatchId) {
            lastSeenPatchId = latestPatchId;
            try { localStorage.setItem(seenKey, lastSeenPatchId); } catch { /* UI preference storage may be unavailable. */ }
            updateIndicator();
        }
    } catch (error) {
        console.error('[Multihog] Could not open patch notes:', error);
        globalThis.toastr?.error?.('Could not load patch notes.', 'What’s New');
    } finally {
        opening = false;
    }
}

export function installWhatsNew() {
    if (installed) return;
    installed = true;
    try { lastSeenPatchId = localStorage.getItem(seenKey) || ''; } catch { /* UI preference storage may be unavailable. */ }
    document.addEventListener('click', event => {
        if (event.target instanceof Element && event.target.closest('.rt-whatsnew-open')) {
            event.preventDefault();
            void showNotes();
        }
    });
    void loadNotes().catch(error => console.warn('[Multihog] Could not preload patch notes:', error));
}
