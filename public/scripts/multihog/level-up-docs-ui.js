import { generateUuid } from './uuid.js';
import { getChatIdentity } from '../chat-state-client.js';
import {
    readStateComponent,
    commitGlobalValues,
    commitCampaignValues,
} from '../extensions/multihog/src/state/sqlite-state-store.js';
import { invalidLevelUpReferenceDocs } from './level-up-contract.js';

const bindings = new WeakMap();

function stripExtension(name) {
    return String(name || '').replace(/\.(?:md|txt)$/i, '').trim() || 'Reference Document';
}

/**
 * Compact UI for managing Level-Up Reference Documents (Global & Campaign scopes).
 * Stored exclusively in SQLite and injected exclusively into the Level-Up Agent.
 */
export function bindLevelUpDocsControls(root = globalThis.document, {
    read = readStateComponent,
    commitGlobal = commitGlobalValues,
    commitCampaign = commitCampaignValues,
    identity = getChatIdentity,
    report = (error) => globalThis.toastr?.error(error.message || 'Could not save Level-Up reference document.', 'Level-Up Agent'),
} = {}) {
    if (!root) return null;
    const previous = bindings.get(root);
    if (previous) {
        previous.refresh();
        return previous;
    }

    const container = root.querySelector('#rpg_level_up_docs_container');
    if (!container) return null;

    const document = root.ownerDocument || root;
    const state = {
        busy: false,
        editing: null, // { id: string|null, scope: 'global'|'campaign', title: string, content: string, enabled: boolean }
    };

    function readAllDocs() {
        const global = read('global-config', { fields: ['levelUpReferenceDocs'] });
        const current = identity();
        const campaignLoaded = current.state === 'loaded' && Boolean(current.chatId);
        const campaign = campaignLoaded
            ? read('campaign-config', { chatId: current.chatId, fields: ['campaignLevelUpReferenceDocs'] })
            : { revision: 0, value: { campaignLevelUpReferenceDocs: [] } };
        return {
            campaignLoaded,
            chatId: current.chatId || '',
            globalRevision: global.revision,
            globalDocs: Array.isArray(global.value?.levelUpReferenceDocs) ? global.value.levelUpReferenceDocs : [],
            campaignRevision: campaign.revision,
            campaignDocs: Array.isArray(campaign.value?.campaignLevelUpReferenceDocs) ? campaign.value.campaignLevelUpReferenceDocs : [],
        };
    }

    async function saveDocsForScope(scope, nextDocs, snapshot) {
        const key = scope === 'campaign' ? 'campaignLevelUpReferenceDocs' : 'levelUpReferenceDocs';
        const errorMsg = invalidLevelUpReferenceDocs({ [key]: nextDocs }, [key]);
        if (errorMsg) throw new Error(errorMsg);
        if (scope === 'campaign') {
            if (!snapshot.campaignLoaded) throw new Error('Load a campaign chat before saving a campaign-scoped document.');
            await commitCampaign({ [key]: nextDocs }, {
                chatId: snapshot.chatId,
                component: 'campaign-config',
                expectedRevision: snapshot.campaignRevision,
                mutationId: generateUuid(),
            });
        } else {
            await commitGlobal({ [key]: nextDocs }, {
                expectedRevision: snapshot.globalRevision,
                mutationId: generateUuid(),
            });
        }
    }

    async function withLock(task) {
        if (state.busy) return;
        state.busy = true;
        refresh();
        try {
            await task();
        } catch (error) {
            report(error);
        } finally {
            state.busy = false;
            refresh();
        }
    }

    function createButton(text, className, onClick, { disabled = false, title = '' } = {}) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `menu_button interactable ${className}`.trim();
        btn.textContent = text;
        btn.disabled = disabled || state.busy;
        if (title) btn.title = title;
        btn.addEventListener('click', onClick);
        return btn;
    }

    function renderEditor(snapshot) {
        const wrap = document.createElement('div');
        wrap.className = 'rt-levelup-docs-editor';

        const row = document.createElement('div');
        row.className = 'rt-levelup-docs-editor-row';

        const titleInput = document.createElement('input');
        titleInput.type = 'text';
        titleInput.className = 'text_pole rt-levelup-doc-title-input';
        titleInput.placeholder = 'Document title (e.g., Pathfinder Fighter Progression)';
        titleInput.maxLength = 160;
        titleInput.value = state.editing.title;
        titleInput.disabled = state.busy;

        const scopeSelect = document.createElement('select');
        scopeSelect.className = 'text_pole rt-levelup-doc-scope-select';
        scopeSelect.disabled = state.busy || state.editing.id !== null;
        const optCampaign = document.createElement('option');
        optCampaign.value = 'campaign';
        optCampaign.textContent = 'This Campaign';
        optCampaign.disabled = !snapshot.campaignLoaded;
        const optGlobal = document.createElement('option');
        optGlobal.value = 'global';
        optGlobal.textContent = 'Global (All)';
        scopeSelect.append(optCampaign, optGlobal);
        scopeSelect.value = state.editing.scope === 'campaign' && snapshot.campaignLoaded ? 'campaign' : 'global';

        row.append(titleInput, scopeSelect);

        const textarea = document.createElement('textarea');
        textarea.className = 'text_pole rt-levelup-doc-content-input';
        textarea.rows = 5;
        textarea.placeholder = 'Paste progression tables, custom class features, feat lists, or build trajectories...';
        textarea.value = state.editing.content;
        textarea.disabled = state.busy;

        const actions = document.createElement('div');
        actions.className = 'rt-levelup-docs-actions';

        const saveBtn = createButton('Save Doc', 'rt-levelup-doc-save', () => {
            void withLock(async () => {
                const latest = readAllDocs();
                const targetScope = scopeSelect.value === 'campaign' ? 'campaign' : 'global';
                const docs = [...(targetScope === 'campaign' ? latest.campaignDocs : latest.globalDocs)];
                const title = titleInput.value.trim();
                const content = textarea.value;
                if (!title) throw new Error('Enter a title for the reference document.');
                const entry = {
                    id: state.editing.id || generateUuid(),
                    title,
                    content,
                    enabled: state.editing.enabled !== false,
                    updatedAt: Date.now(),
                };
                const existingIdx = docs.findIndex(item => item.id === entry.id);
                if (existingIdx >= 0) docs[existingIdx] = entry;
                else docs.push(entry);
                await saveDocsForScope(targetScope, docs, latest);
                state.editing = null;
            });
        });

        const cancelBtn = createButton('Cancel', 'rt-levelup-doc-cancel', () => {
            state.editing = null;
            refresh();
        });

        actions.append(saveBtn, cancelBtn);
        wrap.append(row, textarea, actions);
        return wrap;
    }

    function refresh() {
        const snapshot = readAllDocs();
        container.replaceChildren();

        const toolbar = document.createElement('div');
        toolbar.className = 'rt-levelup-docs-toolbar';

        const addBtn = createButton('+ Add Doc', 'rt-levelup-doc-add', () => {
            state.editing = {
                id: null,
                scope: snapshot.campaignLoaded ? 'campaign' : 'global',
                title: '',
                content: '',
                enabled: true,
            };
            refresh();
        });

        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = '.md,.txt,text/plain,text/markdown';
        fileInput.className = 'rt-levelup-doc-file-input';
        fileInput.style.display = 'none';
        fileInput.addEventListener('change', () => {
            const file = fileInput.files?.[0];
            if (!file) return;
            void withLock(async () => {
                const content = await file.text();
                const latest = readAllDocs();
                const scope = latest.campaignLoaded ? 'campaign' : 'global';
                const docs = [...(scope === 'campaign' ? latest.campaignDocs : latest.globalDocs)];
                docs.push({
                    id: generateUuid(),
                    title: stripExtension(file.name),
                    content,
                    enabled: true,
                    updatedAt: Date.now(),
                });
                await saveDocsForScope(scope, docs, latest);
            });
        });

        const uploadBtn = createButton('Upload .md / .txt', 'rt-levelup-doc-upload', () => {
            fileInput.click();
        }, { title: 'Import a plain text or markdown reference file into SQLite' });

        toolbar.append(addBtn, uploadBtn, fileInput);
        container.appendChild(toolbar);

        if (state.editing) {
            container.appendChild(renderEditor(snapshot));
        }

        const list = document.createElement('div');
        list.className = 'rt-levelup-docs-list';
        const combined = [
            ...snapshot.campaignDocs.map(doc => ({ doc, scope: 'campaign' })),
            ...snapshot.globalDocs.map(doc => ({ doc, scope: 'global' })),
        ];

        if (!combined.length) {
            const empty = document.createElement('div');
            empty.className = 'rt-levelup-docs-empty';
            empty.textContent = 'No Level-Up reference documents attached. Added docs are injected only into the Level-Up Agent.';
            list.appendChild(empty);
        } else {
            for (const { doc, scope } of combined) {
                const item = document.createElement('div');
                item.className = 'rt-levelup-doc-row';
                item.dataset.docId = doc.id;
                item.dataset.docScope = scope;

                const toggle = document.createElement('input');
                toggle.type = 'checkbox';
                toggle.className = 'rt-levelup-doc-toggle';
                toggle.checked = doc.enabled !== false;
                toggle.disabled = state.busy;
                toggle.title = 'Include this document in Level-Up Agent prompts';
                toggle.addEventListener('change', () => {
                    void withLock(async () => {
                        const latest = readAllDocs();
                        const docs = [...(scope === 'campaign' ? latest.campaignDocs : latest.globalDocs)]
                            .map(entry => entry.id === doc.id ? { ...entry, enabled: toggle.checked, updatedAt: Date.now() } : entry);
                        await saveDocsForScope(scope, docs, latest);
                    });
                });

                const badge = document.createElement('span');
                badge.className = 'rt-levelup-doc-scope';
                badge.textContent = scope === 'campaign' ? 'Campaign' : 'Global';

                const title = document.createElement('span');
                title.className = 'rt-levelup-doc-title';
                title.textContent = doc.title;

                const rowActions = document.createElement('div');
                rowActions.className = 'rt-levelup-doc-row-actions';
                const editBtn = createButton('Edit', 'rt-levelup-doc-edit', () => {
                    state.editing = {
                        id: doc.id,
                        scope,
                        title: doc.title,
                        content: doc.content,
                        enabled: doc.enabled !== false,
                    };
                    refresh();
                });
                const deleteBtn = createButton('Delete', 'rt-levelup-doc-delete', () => {
                    void withLock(async () => {
                        const latest = readAllDocs();
                        const docs = (scope === 'campaign' ? latest.campaignDocs : latest.globalDocs)
                            .filter(entry => entry.id !== doc.id);
                        await saveDocsForScope(scope, docs, latest);
                        if (state.editing?.id === doc.id) state.editing = null;
                    });
                });
                rowActions.append(editBtn, deleteBtn);

                item.append(toggle, badge, title, rowActions);
                list.appendChild(item);
            }
        }
        container.appendChild(list);
    }

    const binding = {
        refresh,
        dispose() {
            container.replaceChildren();
            bindings.delete(root);
        },
    };
    bindings.set(root, binding);
    refresh();
    return binding;
}

export function refreshLevelUpDocsControls(root = globalThis.document) {
    bindings.get(root)?.refresh();
}
