import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { configureStore, createSlice } from '@reduxjs/toolkit';
const emptyWorkspace = () => ({
    library: null,
    history: null,
    batches: null,
    tasks: [],
    progress: null,
    status: null,
    usage: null,
    lore: null,
    result: null,
});
const slice = createSlice({
    name: 'voyage',
    initialState: {
        section: 'overview',
        theme: 'midnight',
        settings: null,
        selected: '',
        busy: '',
        error: '',
        notice: '',
        workspace: emptyWorkspace(),
    },
    reducers: {
        section(s, a) {
            s.section = a.payload;
        },
        theme(s) {
            s.theme = s.theme === 'midnight' ? 'daylight' : 'midnight';
        },
        settings(s, a) {
            if (s.settings?.revision !== a.payload.revision) s.workspace = emptyWorkspace();
            s.settings = a.payload;
        },
        selected(s, a) {
            if (s.selected === a.payload) return;
            s.workspace = emptyWorkspace();
            s.error = '';
            s.notice = '';
            s.selected = a.payload;
        },
        busy(s, a) {
            s.busy = a.payload;
            s.error = '';
            s.notice = '';
        },
        error(s, a) {
            s.busy = '';
            s.error = a.payload;
            s.notice = '';
        },
        notice(s, a) {
            s.busy = '';
            s.error = '';
            s.notice = a.payload;
        },
        settled(s) {
            s.busy = '';
        },
        workspace(s, a) {
            let v = a.payload || {};
            for (let k of ['library', 'history', 'batches', 'status', 'usage', 'lore']) if (v[k] !== undefined) s.workspace[k] = v[k];
            if (v.tasks !== undefined) s.workspace.tasks = Array.isArray(v.tasks) ? v.tasks : [];
            if (v.progress !== undefined) s.workspace.progress = v.progress;
            else if (v.result?.progress !== undefined) s.workspace.progress = v.result.progress;
            s.workspace.result = v.result ?? null;
            s.busy = '';
            s.error = '';
        },
    },
});
const store = configureStore({ reducer: { app: slice.reducer } }),
    A = slice.actions,
    sub = (f) => store.subscribe(f),
    snap = () => store.getState();
function useApp() {
    return useSyncExternalStore(sub, snap, snap).app;
}
const str = (v, d = '') => (typeof v === 'string' ? v : d);
function models(list) {
    return Array.isArray(list)
        ? list
            .map((x) =>
                typeof x === 'string'
                    ? { id: x, label: x }
                    : {
                        id: str(x?.id || x?.name || x?.model),
                        label: str(x?.label || x?.name || x?.id || x?.model),
                    },
            )
            .filter((x) => x.id)
        : [];
}
const bindingKey = (b) => JSON.stringify([b.chatId, b.ownerKey, b.scenarioId]);
function bindLabel(b) {
    if (!b?.chatId) return 'Select a host-identified save';
    const verified = b.nativeDetailsAvailable === true;
    return [
        verified ? (b.characterName || b.ownerKey) : b.ownerKey,
        verified ? (b.scenarioName || b.scenarioId) : b.scenarioId,
        verified && b.chatName ? b.chatName : null,
        b.chatId,
    ].filter(Boolean).join(' · ');
}
function presetPrefs(current, preset) {
    const defaults = {
        economy: { model: 'voyage-context-4', memoryBudget: 400, rerankModel: '', dimensions: 1024, rerankTopK: 12, rerankTruncation: false },
        balanced: { model: 'voyage-context-4', memoryBudget: 1024, rerankModel: 'rerank-3-lite', dimensions: 1024, rerankTopK: 12, rerankTruncation: false },
        'high-recall': { model: 'voyage-context-4', memoryBudget: 4000, rerankModel: 'rerank-3', dimensions: 1024, rerankTopK: 12, rerankTruncation: false },
    };
    return { ...current, ...(defaults[preset] || {}), preset };
}
function downloadLocalJson(filename, value) {
    const content = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename.replace(/[^a-zA-Z0-9._-]/g, '-');
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
}

function exportPreferences(settings) {
    // Export the account defaults only. Never copy a credential draft, save identity or lookup result.
    const prices = Object.fromEntries(Object.entries(settings.prices?.byModel || {})
        .filter(([, rate]) => Number.isFinite(rate)));
    downloadLocalJson('voyage-preferences.json', { schema: 1, preferences: settingsPrefs(settings), prices });
}

function settingsPrefs(settings) {
    return {
        preset: str(settings?.options?.preset, 'balanced'),
        model: str(settings?.options?.model),
        memoryBudget: settings?.options?.memoryBudget ?? 1024,
        rerankModel: str(settings?.options?.rerankModel),
        dimensions: settings?.options?.dimensions ?? 1024,
        rerankTopK: settings?.options?.rerankTopK ?? 12,
        rerankTruncation: settings?.options?.rerankTruncation ?? false,
        timeoutsMs: settings?.timeoutsMs ?? { referencesMs: 1050, loreMs: 2000, rerankMs: 400 },
        defaultRecall: settings?.recallPreference ?? !!settings?.defaultRecall,
    };
}
function settingsSaveDraft(settings, binding) {
    if (!binding) return { mode: 'inherit', options: settings?.options || {} };
    const record = settings?.saves?.find((item) => bindingKey(item) === bindingKey(binding));
    const mode = record?.mode || (settings?.disabledChatIds?.includes(binding.chatId) ? 'off' : record ? 'custom' : 'inherit');
    const options = record?.options || record || settings?.options || {};
    return {
        mode,
        options: {
            preset: str(options.preset, 'balanced'),
            model: str(options.model, 'voyage-context-4'),
            memoryBudget: options.memoryBudget ?? 1024,
            rerankModel: str(options.rerankModel),
            dimensions: options.dimensions ?? 1024,
            rerankTopK: options.rerankTopK ?? 12,
            rerankTruncation: options.rerankTruncation ?? false,
        },
    };
}
function formattedBytes(value) {
    if (!Number.isFinite(value)) return 'Not reported';
    if (value < 1024) return value + ' B';
    if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
    return (value / (1024 * 1024)).toFixed(2) + ' MB';
}
function formattedRate(value) {
    return Number.isFinite(value) ? '$' + value.toFixed(4) + ' / 1M tokens' : 'Rate not configured';
}
function apiError(d, f) {
    let e = new Error('Request failed');
    e.safe = str(d?.message, f).slice(0, 320);
    return e;
}
function errorText(e) {
    return str(e?.safe, 'The request could not be completed. Refresh settings if they may have changed.');
}
async function readJson(r) {
    try {
        return await r.json();
    } catch {
        return {};
    }
}
function percent(v) {
    if (typeof v === 'number' && Number.isFinite(v)) {
        let n = Math.max(0, Math.min(100, v <= 1 ? v * 100 : v));
        return { value: n, label: Math.round(n) + '%' };
    }
    if (v && typeof v === 'object') {
        let p = Number(v.percent),
            c = Number(v.current ?? v.completed ?? v.done),
            t = Number(v.total);
        if (Number.isFinite(p)) return { value: Math.max(0, Math.min(100, p)), label: Math.round(p) + '%' };
        if (Number.isFinite(c) && Number.isFinite(t) && t > 0) {
            let n = Math.max(0, Math.min(100, (c / t) * 100));
            return { value: n, label: c + ' of ' + t };
        }
    }
    return null;
}
function Progress({ value }) {
    let p = percent(value),
        label =
            typeof value === 'string'
                ? value
                : str(value?.message || value?.phase || value?.label || value?.status);
    return !p && !label ? (
        <p className="muted">No progress reported.</p>
    ) : (
        <div className="progress">
            <div>
                <span>{label || 'Progress'}</span>
                {p && <b>{p.label}</b>}
            </div>
            {p && <progress value={p.value} max="100" aria-label={label || 'Progress'} />}
        </div>
    );
}
function Notice({ s }) {
    return s.busy ? (
        <div className="notice working" role="status">
            <i className="spinner" /> {s.busy}
        </div>
    ) : s.error ? (
        <div className="notice error" role="alert">
            {s.error}
        </div>
    ) : s.notice ? (
        <div className="notice success" role="status">
            {s.notice}
        </div>
    ) : null;
}
function Empty({ title, detail }) {
    return (
        <div className="empty">
            <span>✳</span>
            <h3>{title}</h3>
            <p>{detail}</p>
        </div>
    );
}
function Heading({ over, title, detail, action }) {
    return (
        <header className="heading">
            <div>
                <small>{over}</small>
                <h1>{title}</h1>
                {detail && <p>{detail}</p>}
            </div>
            {action}
        </header>
    );
}
const ask = (message) => window.confirm(message);
function App() {
    const s = useApp(),
        w = s.workspace,
        settings = s.settings,
        lib = w.library,
        hist = w.history,
        bindings = Array.isArray(settings?.bindings) ? settings.bindings : [],
        binding = bindings.find((x) => bindingKey(x) === s.selected) || null;
    const docs = Array.isArray(lib?.documents) ? lib.documents : [],
        images = Array.isArray(lib?.images) ? lib.images : [],
        jobs = Array.isArray(w.batches?.jobs) ? w.batches.jobs : [],
        files = Array.isArray(w.batches?.files) ? w.batches.files : [];
    const tm = models(lib?.models?.text),
        vm = models(lib?.models?.visual),
        hm = models(hist?.models),
        rm = models(settings?.rerankModels);
    const [key, setKey] = useState(''),
        [prefs, setPrefs] = useState({ preset: 'balanced', model: '', memoryBudget: 1024, rerankModel: '', defaultRecall: false }),
        [priceDraft, setPriceDraft] = useState({}),
        [saveDraft, setSaveDraft] = useState({ mode: 'inherit', options: {} }),
        [saveDraftDirty, setSaveDraftDirty] = useState(false),
        [loreDraft, setLoreDraft] = useState([]),
        [loreDirty, setLoreDirty] = useState(false),
        [recentContext, setRecentContext] = useState(''),
        [includeRecentContext, setIncludeRecentContext] = useState(false),
        [draftDirty, setDraftDirty] = useState(false),
        [settingsConflict, setSettingsConflict] = useState(null),
        [settingsLoading, setSettingsLoading] = useState(false),
        [testResult, setTestResult] = useState(null),
        [connectionTesting, setConnectionTesting] = useState(false);
    const settingsReadId = useRef(0), settingsWriteId = useRef(0), workspaceRequestId = useRef(0),
        draftDirtyRef = useRef(false), draftBaseRevision = useRef(null), draftRef = useRef({ prefs, key, prices: priceDraft, saveDraft }),
        saveDraftDirtyRef = useRef(false), saveDraftRef = useRef(saveDraft), loreDirtyRef = useRef(false);
    const [doc, setDoc] = useState({ id: '', title: '', kind: 'lore', text: '', active: true }),
        [q, setQ] = useState(''),
        [vq, setVq] = useState(''),
        [tq, setTq] = useState(''),
        [cm, setCm] = useState('off');
    const [image, setImage] = useState(null),
        [it, setIt] = useState(''),
        [imageOk, setImageOk] = useState(false),
        [preview, setPreview] = useState(null),
        [bm, setBm] = useState(''),
        [batchOk, setBatchOk] = useState(false),
        [deleteIds, setDeleteIds] = useState([]),
        [opened, setOpened] = useState(false);
    useEffect(() => {
        if (settings && !draftDirtyRef.current && !settingsConflict) {
            const next = settingsPrefs(settings);
            const prices = settings.prices?.byModel || {};
            const priceValues = Object.fromEntries(Object.entries(prices).map(([name, value]) => [name, value == null ? '' : String(value)]));
            const selectedSave = settingsSaveDraft(settings, binding);
            setPrefs(next); setKey(''); setPriceDraft(priceValues);
            draftRef.current = { prefs: next, key: '', prices: priceValues, saveDraft: selectedSave };
            draftBaseRevision.current = settings.revision;
        }
        if (settings && !saveDraftDirtyRef.current) {
            const next = settingsSaveDraft(settings, binding);
            setSaveDraft(next); saveDraftRef.current = next;
        }
    }, [settings?.revision, s.selected]);
    useEffect(() => {
        if (w.lore && !loreDirtyRef.current) setLoreDraft(Array.isArray(w.lore.selected) ? w.lore.selected : []);
    }, [w.lore?.version, w.lore?.selected?.join('|'), s.selected]);
    useEffect(() => {
        if (!cm && rm.length) setCm(rm[0].id);
    }, [rm.map((x) => x.id).join('|')]);
    useEffect(() => {
        if (!bm && tm.some((item) => item.id === 'voyage-4')) setBm('voyage-4');
    }, [tm.map((x) => x.id).join('|')]);
    function updatePrefs(next) {
        if (!draftDirtyRef.current) draftBaseRevision.current = store.getState().app.settings?.revision ?? null;
        draftDirtyRef.current = true;
        setDraftDirty(true);
        draftRef.current = { ...draftRef.current, prefs: next };
        setPrefs(next);
    }
    function updateKey(next) {
        if (!draftDirtyRef.current) draftBaseRevision.current = store.getState().app.settings?.revision ?? null;
        draftDirtyRef.current = true;
        setDraftDirty(true);
        draftRef.current = { ...draftRef.current, key: next };
        setKey(next);
    }
    function globalChange(draft = draftRef.current) {
        return {
            defaultRecall: !!draft.prefs?.defaultRecall,
            options: {
                preset: str(draft.prefs?.preset, 'custom'),
                model: str(draft.prefs?.model),
                memoryBudget: Number(draft.prefs?.memoryBudget),
                rerankModel: draft.prefs?.rerankModel || null,
                dimensions: Number(draft.prefs?.dimensions ?? 1024),
                rerankTopK: Number(draft.prefs?.rerankTopK ?? 12),
                rerankTruncation: draft.prefs?.rerankTruncation === true,
            },
            timeoutsMs: { referencesMs: Number(draft.prefs?.timeoutsMs?.referencesMs ?? 1050),
                loreMs: Number(draft.prefs?.timeoutsMs?.loreMs ?? 2000), rerankMs: Number(draft.prefs?.timeoutsMs?.rerankMs ?? 400) },
            prices: { byModel: Object.fromEntries(Object.entries(draft.prices || {}).map(([name, value]) => [name, value === '' || value == null ? null : Number(value)])) },
            ...(str(draft.key).trim() ? { key: str(draft.key).trim() } : {}),
        };
    }
    function updatePrices(next) {
        if (!draftDirtyRef.current) draftBaseRevision.current = store.getState().app.settings?.revision ?? null;
        draftDirtyRef.current = true; setDraftDirty(true);
        draftRef.current = { ...draftRef.current, prices: next };
        setPriceDraft(next);
    }
    function updateSaveDraft(next) {
        if (!saveDraftDirtyRef.current) draftBaseRevision.current = store.getState().app.settings?.revision ?? null;
        saveDraftDirtyRef.current = true; setSaveDraftDirty(true);
        saveDraftRef.current = next;
        draftRef.current = { ...draftRef.current, saveDraft: next };
        setSaveDraft(next);
    }
    function discardSaveDraft() {
        const next = settingsSaveDraft(store.getState().app.settings, binding);
        saveDraftDirtyRef.current = false; setSaveDraftDirty(false);
        saveDraftRef.current = next; setSaveDraft(next);
        draftRef.current = { ...draftRef.current, saveDraft: next };
    }
    function updateLoreDraft(next) {
        loreDirtyRef.current = true; setLoreDirty(true); setLoreDraft(next);
    }
    async function readLatestSettings() {
        const r = await fetch('./v1/settings', { credentials: 'same-origin', cache: 'no-store' });
        const d = await readJson(r);
        if (!r.ok || !Number.isSafeInteger(d.revision)) throw apiError(d, 'Settings could not be refreshed.');
        return d;
    }
    function retainConflict({ baseRevision, latest, pending, mode = 'operation', message }) {
        if (mode === 'global') { draftDirtyRef.current = true; setDraftDirty(true); }
        setSettingsConflict({ baseRevision, latest, pending, mode, draft: draftRef.current, message });
    }
    async function reload(initial = false) {
        const id = ++settingsReadId.current;
        setSettingsLoading(true);
        try {
            const d = await readLatestSettings();
            if (id !== settingsReadId.current) return null;
            const current = store.getState().app.settings;
            if (current && Number.isSafeInteger(current.revision) && current.revision > d.revision) return current;
            if ((draftDirtyRef.current || saveDraftDirtyRef.current) && draftBaseRevision.current !== d.revision) {
                store.dispatch(A.settings(d));
                retainConflict({
                    baseRevision: draftBaseRevision.current,
                    latest: d,
                    pending: saveDraftDirtyRef.current
                        ? { setSave: { ...binding, mode: saveDraftRef.current.mode, ...(saveDraftRef.current.mode === 'custom' ? { options: saveDraftRef.current.options } : {}) } }
                        : globalChange(),
                    mode: saveDraftDirtyRef.current ? 'operation' : 'global',
                    message: 'Settings changed while your edits were open. Review both versions before reapplying.',
                });
                store.dispatch(A.error('Settings changed on the server. Your edits are still here for review.'));
                return d;
            }
            store.dispatch(A.settings(d));
            let old = store.getState().app.selected;
            if (old && !d.bindings?.some((x) => bindingKey(x) === old)) store.dispatch(A.selected(''));
            if (!initial) store.dispatch(A.notice('Settings refreshed from the local connector.'));
            return d;
        } catch (e) {
            if (id === settingsReadId.current) store.dispatch(A.error(errorText(e)));
            return null;
        } finally {
            if (id === settingsReadId.current) setSettingsLoading(false);
        }
    }
    useEffect(() => {
        void reload(true);
    }, []);
    useEffect(() => {
        setDoc({ id: '', title: '', kind: 'lore', text: '', active: true });
        setQ('');
        setVq('');
        setTq('');
        setImage(null);
        setIt('');
        setRecentContext('');
    }, [s.selected]);
    useEffect(() => {
        // Refreshing permissions invalidates prior results and confirmations. Keep this save's unfinished drafts.
        setImageOk(false);
        setPreview(null);
        setOpened(false);
        setDeleteIds([]);
        setBatchOk(false);
        loreDirtyRef.current = false; setLoreDirty(false); setLoreDraft([]);
        setIncludeRecentContext(false);
    }, [s.selected, settings?.revision]);
    async function csrf() {
        let r = await fetch('/csrf-token', { credentials: 'same-origin', cache: 'no-store' }),
            d = await readJson(r);
        if (!r.ok || typeof d.token !== 'string' || !d.token)
            throw Object.assign(new Error(), {
                safe: 'The security token is unavailable. Refresh and try again.',
            });
        return d.token;
    }
    async function saveSettings(change, { mode = 'operation' } = {}) {
        let current = store.getState().app.settings;
        if (!current || !Number.isSafeInteger(current.revision)) {
            store.dispatch(A.error('Load settings before saving changes.'));
            return null;
        }
        const baseRevision = current.revision, id = ++settingsWriteId.current;
        store.dispatch(A.busy('Saving settings…'));
        try {
            let t = await csrf(),
                r = await fetch('./v1/settings', {
                    method: 'POST', credentials: 'same-origin', cache: 'no-store',
                    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': t },
                    body: JSON.stringify({ revision: baseRevision, ...change }),
                }),
                d = await readJson(r);
            if (r.status === 409) {
                let latest;
                try { latest = await readLatestSettings(); } catch { latest = store.getState().app.settings; }
                if (id !== settingsWriteId.current) return null;
                if (!latest || !Number.isSafeInteger(latest.revision)) {
                    store.dispatch(A.error('Settings changed, but current settings could not be loaded. Your draft remains here. Refresh before reapplying.'));
                    return null;
                }
                const visible = store.getState().app.settings;
                if (!visible || visible.revision <= latest.revision) store.dispatch(A.settings(latest));
                latest = store.getState().app.settings;
                retainConflict({
                    baseRevision, latest, pending: change, mode,
                    message: str(d.message, 'Settings changed on the server. No changes were retried.'),
                });
                store.dispatch(A.error('Settings changed on the server. Review the current values, then choose whether to reapply your draft.'));
                return null;
            }
            if (!r.ok) throw apiError(d, 'Settings were not saved.');
            const visible = store.getState().app.settings;
            if (id !== settingsWriteId.current) return null;
            if (visible?.revision !== baseRevision || !Number.isSafeInteger(d.revision) || d.revision <= baseRevision) {
                retainConflict({
                    baseRevision, latest: visible, pending: change, mode,
                    message: 'A newer settings read arrived before this save response. The response was not allowed to replace it.',
                });
                store.dispatch(A.error('A newer settings version is already visible. Review the current values before reapplying.'));
                return null;
            }
            store.dispatch(A.settings({ ...current, priceWarning: null, ...d, bindings: Array.isArray(d.bindings) ? d.bindings : current.bindings }));
            if (['key', 'enable', 'defaultRecall', 'setSave'].some(key => Object.hasOwn(change, key))) {
                try {
                    localStorage.setItem('voyage-recall:settings-saved', '1');
                    localStorage.removeItem('voyage-recall:settings-saved');
                } catch {
                    // Restricted storage leaves the next native chat event as the trigger.
                }
            }
            if (mode === 'operation' && change.setSave) {
                saveDraftDirtyRef.current = false; setSaveDraftDirty(false);
                const next = settingsSaveDraft({ ...current, ...d }, binding);
                saveDraftRef.current = next; setSaveDraft(next);
                draftRef.current = { ...draftRef.current, saveDraft: next };
                draftBaseRevision.current = d.revision;
            }
            if (mode === 'global') {
                const next = settingsPrefs({ ...current, ...d });
                setPrefs(next); setKey('');
                const prices = d.priceWarning ? draftRef.current.prices : (d.prices?.byModel || {});
                const priceValues = Object.fromEntries(Object.entries(prices).map(([name, value]) => [name, value == null ? '' : String(value)]));
                setPriceDraft(priceValues);
                draftRef.current = { prefs: next, key: '', prices: priceValues, saveDraft: saveDraftRef.current };
                draftDirtyRef.current = Boolean(d.priceWarning); setDraftDirty(Boolean(d.priceWarning));
                draftBaseRevision.current = d.revision;
            }
            setSettingsConflict(null);
            store.dispatch(d.priceWarning ? A.error(d.priceWarning) : A.notice('Settings saved on this server.'));
            return d;
        } catch (e) {
            if (id === settingsWriteId.current) store.dispatch(A.error(errorText(e)));
            return null;
        }
    }
    async function call(action, data = {}) {
        let current = store.getState().app,
            conf = current.settings,
            b = conf?.bindings?.find((x) => bindingKey(x) === current.selected);
        if (!b) {
            store.dispatch(A.error('Choose a save from the host-provided list before opening its workspace.'));
            return null;
        }
        if (!Number.isSafeInteger(conf.revision)) {
            store.dispatch(A.error('Refresh settings before using this workspace.'));
            return null;
        }
        const requestId = ++workspaceRequestId.current;
        store.dispatch(A.busy('Working on the selected save…'));
        try {
            let t = await csrf(),
                body = {
                    action,
                    binding: b,
                    revision: conf.revision,
                    version: current.workspace.library?.version ?? null,
                    ...(action.startsWith('history.')
                        ? { historyVersion: current.workspace.history?.version ?? null }
                        : {}),
                    ...data,
                },
                r = await fetch('./v1/workspace', {
                    method: 'POST',
                    credentials: 'same-origin',
                    cache: 'no-store',
                    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': t },
                    body: JSON.stringify(body),
                }),
                d = await readJson(r);
            if (!r.ok) throw apiError(d, 'The workspace action was not completed.');
            const latest = store.getState().app;
            if (requestId !== workspaceRequestId.current) return null;
            if (latest.selected !== current.selected || latest.settings?.revision !== conf.revision) {
                store.dispatch(A.notice('The result was ignored because the selected save or settings changed. Refresh the selected save to continue.'));
                return null;
            }
            store.dispatch(A.workspace(d));
            store.dispatch(
                A.notice(
                    data.background
                        ? 'Background work requested. Refresh the task to check its result.'
                        : action === 'view'
                            ? 'Selected save workspace refreshed.'
                            : 'Workspace action completed.',
                ),
            );
            return d;
        } catch (e) {
            if (requestId === workspaceRequestId.current) store.dispatch(A.error(errorText(e)));
            return null;
        }
    }
    async function open() {
        let r = await call('view');
        if (r) {
            setOpened(true);
            store.dispatch(A.section('overview'));
        }
    }
    async function submitPrefs(e) {
        e.preventDefault();
        let budget = Number(prefs.memoryBudget);
        if (!prefs.model || !Number.isInteger(budget) || budget < 100 || budget > 4000) {
            store.dispatch(A.error('Choose a model and enter a whole-number budget from 100 to 4,000.'));
            return;
        }
        const invalidRate = Object.entries(priceDraft).some(([, raw]) => raw !== '' && (!Number.isFinite(Number(raw)) || Number(raw) < 0 || Number(raw) > 100000));
        if (invalidRate) {
            store.dispatch(A.error('Each provider rate must be empty or a number from 0 to 100,000 USD per million tokens.'));
            return;
        }
        await saveSettings(globalChange({ prefs, key, prices: priceDraft }), { mode: 'global' });
    }
    async function testConnection() {
        const current = store.getState().app.settings;
        if (!current?.hasKey) {
            store.dispatch(A.error('Save a provider key on this server before testing the connection.'));
            return;
        }
        if (draftDirtyRef.current) {
            store.dispatch(A.error('Save or discard the settings draft before testing the stored provider connection.'));
            return;
        }
        const disclosure = 'Send exactly one synthetic query ("STCS Voyage connection check") through the stored key to Voyage using voyage-4? No save, chat, library, lorebook or recent-context data is included. This provider request may incur a charge.';
        if (!ask(disclosure)) return;
        setTestResult(null);
        setConnectionTesting(true);
        try {
            const token = await csrf();
            const response = await fetch('./v1/test', {
                method: 'POST', credentials: 'same-origin', cache: 'no-store',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
                body: JSON.stringify({ revision: current.revision, confirmed: true }),
            });
            const result = await readJson(response);
            if (response.status === 409) {
                const latest = await readLatestSettings();
                const visible = store.getState().app.settings;
                if (!visible || visible.revision <= latest.revision) store.dispatch(A.settings(latest));
                setTestResult({ status: 'failed', code: 'settings_changed', message: 'Settings changed before the test started. Review the current settings, then test again.' });
                return;
            }
            if (!response.ok || result.status !== 'passed') {
                setTestResult({ status: 'failed', code: str(result.code, 'test_failed'), message: str(result.message, 'The connection test did not pass.') });
                return;
            }
            setTestResult(result);
        } catch (error) {
            setTestResult({ status: 'failed', code: 'unavailable', message: errorText(error) });
        } finally {
            setConnectionTesting(false);
        }
    }
    async function clearKey() {
        if (draftDirtyRef.current || saveDraftDirtyRef.current) {
            store.dispatch(A.error('Save or discard the open settings draft before clearing the stored key.'));
            return;
        }
        if (
            settings?.hasKey &&
            ask(
                'Remove the API key stored on this server? Provider-backed operations remain unavailable until another key is saved.',
            )
        )
            await saveSettings({ key: null });
    }
    async function saveSaveOverride() {
        if (!binding) return;
        if (draftDirtyRef.current) { store.dispatch(A.error('Save or discard global settings before saving this save override.')); return; }
        const options = saveDraft.options || {};
        const budget = Number(options.memoryBudget);
        if (saveDraft.mode === 'custom' && (!str(options.model) || !Number.isInteger(budget) || budget < 100 || budget > 4000)) {
            store.dispatch(A.error('Choose a custom model and a whole-number budget from 100 to 4,000.'));
            return;
        }
        const setSave = {
            ...binding,
            mode: saveDraft.mode,
            ...(saveDraft.mode === 'custom' ? { options: { preset: options.preset || 'custom', model: options.model, memoryBudget: budget,
                rerankModel: options.rerankModel || null, dimensions: Number(options.dimensions ?? 1024),
                rerankTopK: Number(options.rerankTopK ?? 12), rerankTruncation: options.rerankTruncation === true } } : {}),
        };
        if (await saveSettings({ setSave }, { mode: 'operation' })) {
            saveDraftDirtyRef.current = false; setSaveDraftDirty(false);
            const next = settingsSaveDraft(store.getState().app.settings, binding);
            saveDraftRef.current = next; setSaveDraft(next);
            draftRef.current = { ...draftRef.current, saveDraft: next };
        }
    }
    async function clearMismatchedGrant() {
        if (!binding) return;
        if (!ask('Remove the inert saved grant attached to a different owner or scenario for this chat ID? This will not transfer its authorization.')) return;
        await saveSettings({ disable: binding.chatId });
    }
    async function reapplySettingsConflict() {
        const conflict = settingsConflict;
        if (!conflict) return;
        const change = conflict.mode === 'global' ? globalChange(draftRef.current) : conflict.pending;
        const saved = await saveSettings(change, { mode: conflict.mode });
        if (saved && conflict.mode === 'operation' && change.setSave) {
            saveDraftDirtyRef.current = false; setSaveDraftDirty(false);
            const next = settingsSaveDraft({ ...store.getState().app.settings, ...saved }, binding);
            saveDraftRef.current = next; setSaveDraft(next);
            draftRef.current = { ...draftRef.current, saveDraft: next };
        }
    }
    function discardSettingsConflict() {
        const latest = settingsConflict?.latest || store.getState().app.settings;
        if (latest) {
            const next = settingsPrefs(latest), prices = latest.prices?.byModel || {};
            const priceValues = Object.fromEntries(Object.entries(prices).map(([name, value]) => [name, value == null ? '' : String(value)]));
            const save = settingsSaveDraft(latest, binding);
            setPrefs(next); setKey(''); setPriceDraft(priceValues); setSaveDraft(save);
            draftRef.current = { prefs: next, key: '', prices: priceValues, saveDraft: save };
            saveDraftRef.current = save; draftBaseRevision.current = latest.revision;
        }
        draftDirtyRef.current = false; setDraftDirty(false); saveDraftDirtyRef.current = false; setSaveDraftDirty(false); setSettingsConflict(null);
    }
    function configureDoc(item, change) {
        return call('text.put', { id: item.id, title: item.title, kind: item.kind, text: item.text, active: change.active ?? item.active !== false, priority: Number(change.priority ?? item.priority ?? 0), version: lib?.version ?? null });
    }
    async function saveLoreSelection() {
        const lore = store.getState().app.workspace.lore;
        if (!binding || !lore) return;
        const chosen = [...new Set(loreDraft)];
        if (chosen.length && !lore.available) {
            store.dispatch(A.error(str(lore.message, 'The current save cannot verify lorebook scope.')));
            return;
        }
        const disclosure = chosen.length
            ? `MultiHog already supplies active lore locally. Leave this off for ordinary play. Enable only to search ${chosen.length} selected book(s) by meaning. Titles, eligible text and future changes go to Voyage on Send and can incur charges. Selection changes resync on Send. Removing books stops future use. Continue?`
            : 'Remove lorebook search selection for this save? Future Send requests will stop using those selected lorebooks. Existing local library records and native MultiHog lorebooks remain unchanged.';
        if (!ask(disclosure)) return;
        const result = await call('lore.select', { version: lore.version, bookIds: chosen });
        if (result) {
            loreDirtyRef.current = false; setLoreDirty(false);
            const selected = result.lore?.selected;
            setLoreDraft(Array.isArray(selected) ? selected : chosen);
        }
    }
    async function configureImage(image, change) {
        const active = change.active ?? image.active !== false;
        const priority = Number(change.priority ?? image.priority ?? 0);
        await call('visual.configure', { id: image.id, active, priority, version: lib?.version ?? null });
    }
    async function downloadIndex(kind) {
        const result = await call(kind + '.export', { version: lib?.version ?? null, includeIndex: true });
        if (!result) return;
        const data = result.result ?? result;
        if (data.content === undefined) {
            store.dispatch(A.error('The selected index export did not include file content.'));
            return;
        }
        downloadLocalJson(str(data.filename, 'voyage-' + kind + '-index.json'), data.content);
    }
    async function clearIndex(kind) {
        if (!ask(`Clear this save's derived ${kind} index? Local source records and originals remain stored.`)) return;
        await call(kind + '.clear', { confirmed: true, version: lib?.version ?? null });
    }
    async function putDoc(e) {
        e.preventDefault();
        if (!doc.title.trim() || !doc.text.trim()) {
            store.dispatch(A.error('Enter a title and text for this record.'));
            return;
        }
        let r = await call('text.put', {
            ...(doc.id ? { id: doc.id, version: doc.baseVersion } : {}),
            title: doc.title.trim(),
            kind: doc.kind,
            text: doc.text,
            active: !!doc.active,
            priority: Number(doc.priority || 0),
        });
        if (r) setDoc({ id: '', title: '', kind: 'lore', text: '', active: true, priority: 0 });
    }
    async function removeDoc(x) {
        if (ask('Remove “' + str(x.title, 'this record') + '” from the library?'))
            await call('text.remove', { id: x.id });
    }
    function editDoc(x) {
        setDoc({
            id: x.id, baseVersion: lib?.version,
            title: str(x.title),
            kind: str(x.kind, 'lore'),
            text: str(x.text),
            active: x.active !== false,
            priority: x.priority ?? 0,
        });
        store.dispatch(A.section('library'));
        document.getElementById('doc-title')?.focus();
    }
    async function search(kind, e) {
        e.preventDefault();
        const query = (kind === 'text' ? q : vq).trim();
        if (!query) return;
        const label = kind === 'visual' ? 'selected visual index' : 'selected text index';
        if (!ask(`Send this query to Voyage to search the ${label} for this save? Charges may apply. Source records stay local.`)) return;
        await call(kind + '.search', { query, confirmed: true });
    }
    async function putImage(e) {
        e.preventDefault();
        if (!image || !it.trim() || !imageOk) {
            store.dispatch(A.error('Choose an image, add a title, and confirm the upload.'));
            return;
        }
        if (!image.type.startsWith('image/')) {
            store.dispatch(A.error('Choose an image file.'));
            return;
        }
        store.dispatch(A.busy('Reading local image…'));
        let reader = new FileReader();
        reader.onerror = () => store.dispatch(A.error('The image could not be read.'));
        reader.onload = async () => {
            const now = store.getState().app;
            if (now.selected !== s.selected || now.settings?.revision !== settings?.revision) {
                store.dispatch(A.error('Save or settings changed. Choose the image again.'));
                return;
            }
            if (typeof reader.result !== 'string' || !reader.result.startsWith('data:image/')) {
                store.dispatch(A.error('The image data URL was invalid.'));
                return;
            }
            let r = await call('visual.put', { title: it.trim(), image: reader.result, confirmed: true });
            if (r) {
                setImage(null);
                setIt('');
                setImageOk(false);
                let input = document.getElementById('visual-file');
                if (input) input.value = '';
            }
        };
        reader.readAsDataURL(image);
    }
    async function removeImage(x) {
        if (ask('Remove “' + str(x.title, 'this image') + '” from the library?'))
            await call('visual.remove', { id: x.id });
    }
    async function previewImage(x) {
        let r = await call('visual.read', { id: x.id }),
            src = r?.result?.image ?? r?.image;
        if (typeof src === 'string' && src.startsWith('data:image/'))
            setPreview({ src, title: str(r?.result?.title || r?.title, x.title) });
        else store.dispatch(A.error('No local image preview was returned.'));
    }
    async function migrate(kind, model, dimensions) {
        const transfer =
            kind === 'visual'
                ? 'This sends images from this save to Voyage for indexing.'
                : kind === 'history'
                    ? 'This sends conversation passages from this save to Voyage.'
                    : 'This sends active text records from this save to Voyage.';
        if (model === '__resume__') {
            if (ask('Resume ' + kind + ' indexing in the background? ' + transfer))
                await call(kind + '.resume', { background: true });
            return;
        }
        if (model === '__rollback__') {
            if (ask('Roll back ' + kind + ' index to its previous model?'))
                await call(kind + '.rollback', { confirmed: true });
            return;
        }
        if (!model) return;
        const dimensionDetail = kind === 'history' ? ' at ' + (dimensions ?? 1024) + ' dimensions (history only)' : '';
        if (!ask('Rebuild or migrate the ' + kind + ' index to ' + model + dimensionDetail + ' in the background? ' + transfer))
            return;
        await call(kind + '.migrate', { model, ...(kind === 'history' ? { dimensions: dimensions ?? 1024 } : {}), confirmed: true, background: true });
    }
    async function resumeHistory() {
        if (
            ask(
                'Resume history indexing in the background? This sends conversation passages from this save to Voyage.',
            )
        )
            await call('history.resume', { background: true });
    }
    async function rollback() {
        if (ask('Restore the previous history model? Updated passages may be sent to Voyage for indexing.'))
            await call('history.rollback', { confirmed: true });
    }
    async function compare(e) {
        e.preventDefault();
        if (!tq.trim() || !cm) return;
        const includesRecent = includeRecentContext && recentContext.trim();
        const detail = includesRecent
            ? 'The request sends your query, selected-save passages, and the manually entered recent context to Voyage.'
            : 'The request sends your query and selected-save passages to Voyage.';
        if (!ask(detail + ' Provider charges may apply. This comparison does not change Send or host acceptance. Continue?')) return;
        await call('compare', {
            query: tq.trim(), rerankModel: cm === 'off' ? null : cm,
            ...(includesRecent ? { includeRecentContext: true, recentContext: recentContext.trim() } : { includeRecentContext: false }),
            confirmed: true,
        });
    }
    async function startBatch() {
        if (!bm || !batchOk) {
            store.dispatch(A.error('Choose a text model and confirm before starting a batch.'));
            return;
        }
        if (await call('batch.start', { confirmed: true, model: bm })) setBatchOk(false);
    }
    async function batchAction(action, job) {
        if (action === 'batch.cancel' && !ask('Cancel batch “' + str(job.id) + '”?')) return;
        await call(action, { id: job.id });
    }
    async function fileAction(action, file) {
        if (action === 'file.delete' && !ask('Delete remote file “' + str(file.id) + '”?')) return;
        let r = await call(action, { id: file.id });
        if (action === 'file.download' && r) {
            let c = r.result?.content ?? r.content;
            if (c === undefined) {
                store.dispatch(A.error('The server returned no file content.'));
                return;
            }
            let blob = new Blob([typeof c === 'string' ? c : JSON.stringify(c, null, 2)], {
                    type: 'application/octet-stream',
                }),
                url = URL.createObjectURL(blob),
                a = document.createElement('a');
            a.href = url;
            a.download = String(file.id || 'voyage-file').replace(/[^a-zA-Z0-9._-]/g, '-') + '.jsonl';
            document.body.append(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
        }
    }
    async function deleteFiles() {
        if (
            deleteIds.length &&
            ask('Delete ' + deleteIds.length + ' selected remote file(s)?') &&
            (await call('file.deleteMany', { ids: deleteIds }))
        )
            setDeleteIds([]);
    }
    async function cancelTask(t) {
        if (ask('Cancel the ' + t.layer + ' background task?')) await call('task.cancel', { layer: t.layer });
    }
    const nav = [
            ['overview', '◈', 'Overview'],
            ['library', '▤', 'Library'],
            ['history', '↗', 'History'],
            ['operations', '⌁', 'Operations'],
            ['settings', '⚙', 'Settings'],
        ],
        res = Array.isArray(w.result?.results) ? w.result.results : [],
        comp =
            w.result &&
            (Array.isArray(w.result.baseline) || Array.isArray(w.result.ranked) || Array.isArray(w.result.fitted))
                ? w.result
                : null;
    return (
        <div className="voyage" data-theme={s.theme}>
            <a className="skip" href="#main">
                Skip to content
            </a>
            <header className="top">
                <a className="brand" href="#main">
                    <span>✦</span>
                    <b>
                        Voyage<small>LOCAL MEMORY STUDIO</small>
                    </b>
                </a>
                <div className="top-actions">
                    <span>● Local connector</span>
                    <button className="round" onClick={() => store.dispatch(A.theme())} aria-label="Change theme">
                        {s.theme === 'midnight' ? '☼' : '☾'}
                    </button>
                    <button className="button quiet" onClick={() => void reload()} disabled={!!s.busy}>
                        Refresh settings
                    </button>
                </div>
            </header>
            <div className="frame">
                <aside className="sidebar">
                    <small className="side-label">WORKSPACE</small>
                    <nav aria-label="Main navigation">
                        {nav.map((n, i) => (
                            <button
                                key={n[0]}
                                className={'nav-item ' + (s.section === n[0] ? 'active' : '')}
                                aria-current={s.section === n[0] ? 'page' : undefined}
                                onClick={() => store.dispatch(A.section(n[0]))}
                            >
                                <span>{n[1]}</span>
                                {n[2]}
                                {i === 0 && <small>01</small>}
                                {n[0] === 'operations' && jobs.length > 0 && <small>{jobs.length}</small>}
                            </button>
                        ))}
                    </nav>
                    <div className="side-spacer" />
                    <p className="side-note">
                        Provider actions are explicit. Local edits remain here until you choose an operation.
                    </p>
                    <small className="side-footer">● PRIVATE WORKSPACE</small>
                </aside>
                <main id="main" className="main">
                    <Notice s={s} />
                    {w.progress && (
                        <div className="global-progress">
                            <Progress value={w.progress} />
                        </div>
                    )}
                    {w.tasks.length > 0 && (
                        <TaskPanel
                            tasks={w.tasks}
                            busy={!!s.busy}
                            refresh={() => void call('view')}
                            cancel={cancelTask}
                        />
                    )}
                    {s.section === 'overview' && (
                        <Overview
                            settings={settings}
                            status={w.status}
                            usage={w.usage}
                            library={lib}
                            binding={binding}
                            opened={opened}
                            docs={docs}
                            images={images}
                            jobs={jobs}
                            history={hist}
                            open={open}
                            go={(id) => store.dispatch(A.section(id))}
                        />
                    )}
                    {s.section === 'settings' && (
                        <Settings
                            settings={settings}
                            bindings={bindings}
                            binding={binding}
                            selected={s.selected}
                            keyValue={key}
                            prefs={prefs}
                            busy={!!s.busy}
                            onKey={updateKey}
                            onPrefs={updatePrefs}
                            submit={submitPrefs}
                            clearKey={clearKey}
                            select={(id) => { if (saveDraftDirtyRef.current) { store.dispatch(A.error('Save or discard this save override before changing the selected save.')); return; } store.dispatch(A.selected(id)); }}
                            saveDraft={saveDraft}
                            saveDirty={saveDraftDirty}
                            onSaveDraft={updateSaveDraft}
                            discardSaveDraft={discardSaveDraft}
                            saveOverride={saveSaveOverride}
                            clearMismatchedGrant={clearMismatchedGrant}
                            workspaceStatus={w.status}
                            open={open}
                            reload={() => void reload()}
                            settingsLoading={settingsLoading}
                            settingsConflict={settingsConflict}
                            reapplyConflict={reapplySettingsConflict}
                            discardConflict={discardSettingsConflict}
                            priceDraft={priceDraft}
                            onPrices={updatePrices}
                            testResult={testResult}
                            connectionTesting={connectionTesting}
                            testConnection={testConnection}
                            draftDirty={draftDirty}
                        />
                    )}
                    {s.section === 'library' && (
                        <Library
                            library={lib}
                            binding={binding}
                            status={w.status}
                            usage={w.usage}
                            lore={w.lore}
                            loreDraft={loreDraft}
                            loreDirty={loreDirty}
                            setLoreDraft={updateLoreDraft}
                            saveLore={saveLoreSelection}
                            history={hist}
                            docs={docs}
                            images={images}
                            tm={tm}
                            vm={vm}
                            rm={rm}
                            doc={doc}
                            q={q}
                            vq={vq}
                            tq={tq}
                            cm={cm}
                            results={res}
                            comp={comp}
                            image={image}
                            it={it}
                            imageOk={imageOk}
                            preview={preview}
                            busy={!!s.busy}
                            setDoc={setDoc}
                            putDoc={putDoc}
                            configureDoc={configureDoc}
                            editDoc={editDoc}
                            removeDoc={removeDoc}
                            setQ={setQ}
                            search={(e) => void search('text', e)}
                            setVq={setVq}
                            searchVisual={(e) => void search('visual', e)}
                            setImage={setImage}
                            setIt={setIt}
                            setImageOk={setImageOk}
                            putImage={putImage}
                            removeImage={removeImage}
                            configureImage={configureImage}
                            downloadIndex={downloadIndex}
                            clearIndex={clearIndex}
                            previewImage={previewImage}
                            closePreview={() => setPreview(null)}
                            migrate={migrate}
                            setTq={setTq}
                            setCm={setCm}
                            compare={compare}
                            recentContext={recentContext}
                            setRecentContext={setRecentContext}
                            includeRecentContext={includeRecentContext}
                            setIncludeRecentContext={setIncludeRecentContext}
                        />
                    )}
                    {s.section === 'history' && (
                        <History
                            result={comp}
                            history={hist}
                            lastLookup={w.status?.lastLookup}
                            onPreference={(historyKey, choice) => void call('history.preference', {
                                historyKey, choice, preferenceRevision: hist.preferences.revision,
                            })}
                            library={lib}
                            models={hm}
                            rerank={rm}
                            busy={!!s.busy}
                            migrate={migrate}
                            resume={resumeHistory}
                            rollback={rollback}
                            query={tq}
                            setQuery={setTq}
                            model={cm}
                            setModel={setCm}
                            compare={compare}
                            recentContext={recentContext}
                            setRecentContext={setRecentContext}
                            includeRecentContext={includeRecentContext}
                            setIncludeRecentContext={setIncludeRecentContext}
                        />
                    )}
                    {s.section === 'operations' && (
                        <Operations
                            opened={opened}
                            result={w.result}
                            jobs={jobs}
                            files={files}
                            batches={w.batches}
                            models={tm.filter((item) => item.id === 'voyage-4')}
                            model={bm}
                            setModel={setBm}
                            confirmed={batchOk}
                            setConfirmed={setBatchOk}
                            start={startBatch}
                            call={call}
                            batchAction={batchAction}
                            fileAction={fileAction}
                            deleteIds={deleteIds}
                            selectFile={(id, on) =>
                                setDeleteIds((a) => (on ? [...new Set([...a, id])] : a.filter((x) => x !== id)))
                            }
                            deleteFiles={deleteFiles}
                            busy={!!s.busy}
                        />
                    )}
                    <footer className="footer">
                        <span>Connector data and provider operations are managed on this server.</span>
                        <b>VOYAGE · LOCAL</b>
                    </footer>
                </main>
            </div>
        </div>
    );
}
function TaskPanel({ tasks, busy, refresh, cancel }) {
    return (
        <section className="task-panel" aria-labelledby="task-title">
            <header>
                <div>
                    <small>BACKGROUND INDEXING</small>
                    <h2 id="task-title">Task status</h2>
                </div>
                <button className="button outline" onClick={refresh} disabled={busy}>
                    Refresh
                </button>
            </header>
            {tasks.map((t, i) => (
                <article className="task-row" key={t.layer || i}>
                    <div>
                        <b>{str(t.layer, 'Index')} index</b>
                        <span className={'task-status ' + str(t.status, 'unknown')}>
                            {str(t.status, 'unknown')}
                        </span>
                        <p>{str(t.message, 'No status message.')}</p>
                    </div>
                    {t.status === 'running' && (
                        <button className="mini danger" onClick={() => cancel(t)} disabled={busy}>
                            Cancel
                        </button>
                    )}
                </article>
            ))}
            <p className="muted">Refresh is manual. There is no timer or polling.</p>
        </section>
    );
}
function Overview({ settings, status: workspaceStatus, usage, library, binding, opened, docs, images, jobs, history, open, go }) {
    let status = !binding
        ? 'No save selected'
        : settings?.disabledChatIds?.includes(binding.chatId)
            ? 'Explicitly off'
            : settings?.saves?.some((x) => x.chatId === binding.chatId)
                ? 'Enabled for this save'
                : settings?.defaultRecall
                    ? 'Using connector default'
                    : 'Off by default';
    return (
        <>
            <section className="hero">
                <div>
                    <small className="overline">PRIVATE RECALL CONTROL</small>
                    <h1>
                        Memory, with
                        <br />
                        <em>room to think.</em>
                    </h1>
                    <p>
                        Review the local library, inspect indexing progress, and choose when a provider-backed
                        operation runs.
                    </p>
                    <div className="actions">
                        <button className="button primary" onClick={open} disabled={!binding}>
                            {opened ? 'Refresh selected save' : 'Open selected save'} ↗
                        </button>
                        <button className="link" onClick={() => go('settings')}>
                            Manage settings →
                        </button>
                    </div>
                </div>
                <div className="hero-art" aria-hidden="true">
                    <i />
                    <i />
                    <b>
                        V<span>·</span>
                    </b>
                    <small>01 / 04{'\u3000'} LOCAL INDEX</small>
                </div>
            </section>
            <SetupGuide settings={settings} binding={binding} status={workspaceStatus} opened={opened} go={go} />
            <RuntimeDashboard status={workspaceStatus} usage={usage} library={library} binding={binding} />
            {workspaceStatus?.lastLookup && <LastLookup outcome={workspaceStatus.lastLookup} />}
            {opened && (!docs.length && !images.length && !(history?.count > 0)) && (
                <section className="panel empty-guidance">
                    <small>NOTHING INDEXED FOR THIS SAVE YET</small>
                    <h2>Choose a starting point</h2>
                    <p>Add a local text record or image, then confirm an index rebuild. For conversation recall, enable a save and use Send, then refresh this workspace to inspect the connector's reported state.</p>
                    <div className="actions"><button className="button outline" onClick={() => go('library')}>Add local material</button><button className="button quiet" onClick={() => go('settings')}>Review save settings</button></div>
                </section>
            )}
            <section className="selected">
                <span>⌂</span>
                <div>
                    <small>CURRENT SAVE</small>
                    <b>{bindLabel(binding)}</b>
                    <p>{status} · Selection comes from the host.</p>
                </div>
                <button className="button outline" onClick={() => go('settings')}>
                    {binding ? 'Change save' : 'Choose save'}
                </button>
            </section>
            <div className="metrics">
                <button onClick={() => go('library')}>
                    <small>TEXT LIBRARY</small>
                    <b>{opened ? docs.length : '—'}</b>
                    <span>{opened ? 'local records' : 'Open save to view'}</span>
                </button>
                <button onClick={() => go('library')}>
                    <small>VISUAL REFERENCES</small>
                    <b>{opened ? images.length : '—'}</b>
                    <span>{opened ? 'local images' : 'Open save to view'}</span>
                </button>
                <button onClick={() => go('history')}>
                    <small>ACTIVE HISTORY MODEL</small>
                    <b>{opened ? str(history?.model, 'Not reported') : '—'}</b>
                    <span>{opened ? (history?.count ?? 0) + ' cached passages' : 'Open save to view'}</span>
                </button>
                <button onClick={() => go('operations')}>
                    <small>ACTIVE BATCHES</small>
                    <b>{jobs.length}</b>
                    <span>provider operations</span>
                </button>
            </div>
            <div className="lower">
                <article className="panel feature">
                    <small>INDEXING, MADE VISIBLE</small>
                    <h2>
                        Know what is active
                        <br />
                        before you change it.
                    </h2>
                    <p>
                        New-save defaults and existing index models are separate. Rebuilds are confirmed background
                        operations.
                    </p>
                    <button className="link" onClick={() => go('history')}>
                        Review index state →
                    </button>
                </article>
                <article className="panel model-card">
                    <small>NEW-SAVE DEFAULT</small>
                    <b>{str(settings?.options?.model, 'Not reported')}</b>
                    <p>This default does not migrate an existing history index.</p>
                    <hr />
                    <small>ACTIVE HISTORY MODEL</small>
                    <b>{opened ? str(history?.model, 'Not reported') : 'Open a save to inspect'}</b>
                    <button className="link" onClick={() => go('history')}>
                        View history →
                    </button>
                </article>
            </div>
        </>
    );
}
function SetupGuide({ settings, binding, status, opened, go }) {
    const steps = [
        { done: !!settings?.hasKey, title: 'Save a provider key', detail: 'Stored on the local connector server.', section: 'settings' },
        { done: status?.connection === 'connected', title: 'Check the connection', detail: 'Optional, synthetic and separately confirmed.', section: 'settings' },
        { done: status?.eligibility === 'enabled', title: 'Configure this save', detail: 'Choose Inherit, Off or Custom. No save is enabled automatically.', section: 'settings' },
        { done: opened, title: 'Open and refresh the workspace', detail: 'Review actual status before manual provider actions.', section: 'overview' },
    ];
    if (steps.every((step) => step.done)) return null;
    return <section className="panel setup-guide" aria-label="First-run setup">
        <div className="panel-head"><span>✦</span><div><small>OPTIONAL SETUP</small><h2>Start with clear boundaries</h2><p>Nothing is enabled automatically. Saving settings makes no provider request.</p></div></div>
        <ol>{steps.map((step, index) => <li key={step.title} className={step.done ? 'done' : ''}><span>{step.done ? '✓' : String(index + 1).padStart(2, '0')}</span><div><b>{step.title}</b><small>{step.detail}</small></div><button className="mini" onClick={() => go(step.section)}>{step.done ? 'Review' : 'Open'}</button></li>)}</ol>
        {binding && <small>Current host binding · {bindLabel(binding)}</small>}
    </section>;
}
function displayMetric(value, suffix = '') { return Number.isFinite(value) ? String(value) + suffix : 'Not reported'; }
function operationTokens(usage, predicate) {
    if (usage?.available !== true || !usage?.operations) return null;
    const rows = Object.values(usage.operations).filter(row => predicate(row.operation));
    if (rows.length && !rows.some(row => row.requests > row.unknownTokenRequests)) return null;
    return rows.reduce((sum, row) => sum + (Number.isSafeInteger(row.tokens) ? row.tokens : 0), 0);
}
function RuntimeDashboard({ status, usage, library, binding }) {
    const stateLabel = status?.connection === 'connected' ? 'Connected' : status?.connection === 'disconnected' ? 'Disconnected' : 'Unknown';
    const eligibility = status?.eligibility || 'unknown';
    const effective = status?.effective || {};
    const storage = library?.storage || {};
    const estimate = Number.isFinite(usage?.estimatedCostUsd) ? '$' + usage.estimatedCostUsd.toFixed(8)
        : Number.isFinite(usage?.knownCostUsd) ? '$' + usage.knownCostUsd.toFixed(8) + ' (partial estimate)' : 'Not estimated';
    const embeddingTokens = operationTokens(usage, operation => ['embeddings', 'contextualized embeddings', 'multimodal embeddings'].includes(operation));
    const rerankTokens = operationTokens(usage, operation => operation === 'rerank');
    const reuse = status?.lastDiagnostic?.cache?.reuseRate;
    const diagnostic = status?.lastDiagnostic;
    const coverage = (index) => Number.isFinite(index?.indexCoverage) ? Math.round(index.indexCoverage * 100) + '%' : 'Not reported';
    return <section className="panel runtime-dashboard" aria-label="Selected save runtime and usage">
        <div className="panel-head"><span>◎</span><div><small>SELECTED SAVE · VERIFIED HOST IDENTIFIERS</small><h2>{binding ? bindLabel(binding) : 'No save selected'}</h2><p>Runtime status is shown only for the selected binding. Unknown values stay unknown.</p></div><span className={'status-pill ' + stateLabel.toLowerCase()}>{stateLabel}</span></div>
        <div className="dashboard-grid">
            <div><small>RECALL ELIGIBILITY</small><b>{eligibility}</b><span>Mode · {str(status?.mode, 'unknown')}</span></div>
            <div><small>EFFECTIVE MODEL</small><b>{str(effective.model, 'Not reported')}</b><span>{str(effective.preset, 'Preset unknown')} · {Number.isFinite(effective.memoryBudget) ? effective.memoryBudget + ' tokens' : 'budget unknown'} · {Number.isFinite(effective.dimensions) ? effective.dimensions + ' configured history dimensions' : 'dimensions unknown'}</span></div>
            <div><small>RERANKER</small><b>{str(effective.rerankModel, 'Off or unknown')}</b><span>From current selected-save settings</span></div>
            <div><small>HOST ACCEPTANCE</small><b>Not observed here</b><span>The connector cannot confirm whether the host accepted or used returned passages.</span></div>
            <div><small>PROVIDER USAGE</small><b>{displayMetric(usage?.requests, ' requests')}</b><span>Reported tokens · {displayMetric(embeddingTokens)} embedding · {displayMetric(rerankTokens)} rerank</span><span>{displayMetric(usage?.unknownTokenRequests, ' requests without usage')} · {displayMetric(usage?.failures, ' failures')}</span></div>
            <div><small>ESTIMATED COST</small><b>{estimate}</b><span>User-configured rates · {displayMetric(usage?.unpricedRequests, ' requests without prices')}</span><span>{displayMetric(usage?.latencyMs, ' ms')} aggregate latency · last lookup group reuse {percent(reuse)?.label || 'not reported'}</span></div>
            <div><small>LAST LOOKUP DIAGNOSTIC</small><b>{str(diagnostic?.code, 'Not reported')}</b><span>Configured budget {displayMetric(diagnostic?.configuredBudget)} · allowed budget {displayMetric(diagnostic?.allowedBudget)} · returned {displayMetric(diagnostic?.returnedPassages)} passages · {displayMetric(diagnostic?.returnedTokens)} formatted tokens</span><span>Stage {str(diagnostic?.stage, 'unknown')} · history {displayMetric(diagnostic?.stageMs?.history, ' ms')} · references {displayMetric(diagnostic?.stageMs?.references, ' ms')} · lore {displayMetric(diagnostic?.stageMs?.lore, ' ms')} · rerank {displayMetric(diagnostic?.stageMs?.rerank, ' ms')}</span><span>{displayMetric(diagnostic?.fittedPassages, ' fitted')} · {displayMetric(diagnostic?.retrievedCandidates, ' candidates')} · {displayMetric(diagnostic?.deduplicatedCandidates, ' duplicates')} · {displayMetric(diagnostic?.cappedCandidates, ' pool cutoff')}</span></div>
            <div><small>TEXT INDEX STORAGE</small><b>{formattedBytes(storage.text?.indexBytes)}</b><span>{formattedBytes(storage.text?.sourceBytes)} sources · {coverage(storage.text)} coverage</span></div>
            <div><small>VISUAL INDEX STORAGE</small><b>{formattedBytes(storage.visual?.indexBytes)}</b><span>{formattedBytes(storage.visual?.sourceBytes)} sources · {coverage(storage.visual)} coverage</span></div>
        </div>
    </section>;
}
function LastLookup({ outcome }) {
    const rows = Array.isArray(outcome.returnedPassages) ? outcome.returnedPassages : [];
    return <section className="panel lookup-result" aria-label="Latest connector lookup outcome"><small>LATEST IN-MEMORY OUTCOME · {str(outcome.status, 'unknown')}</small><p>{str(outcome.message, 'No detail was reported.')}</p><p className="muted">Voyage returned these passages to MultiHog. The host does not report which it used. Open History to prioritize or exclude individual chat passages.</p>{rows.length > 0 ? <details><summary>Inspect {rows.length} returned passage{rows.length === 1 ? '' : 's'}</summary>{rows.map((row, index) => <article key={row.id || index}><b>{str(row.title, 'Untitled')} · {str(row.sourceType, 'source')}</b><small>{str(row.id)}</small><p>{str(row.text).slice(0, 1000)}</p></article>)}</details> : <small>No returned passages are available in this in-memory outcome.</small>}</section>;
}
function ConflictReview({ conflict, onReapply, onDiscard }) {
    if (!conflict) return null;
    const draft = conflict.draft?.prefs || {}, current = conflict.latest || {}, options = current.options || {}, pendingSave = conflict.pending?.setSave;
    return (
        <section className="panel conflict-review" role="region" aria-label="Settings conflict review">
            <div className="panel-head">
                <span>!</span>
                <div>
                    <h2>Review changed settings</h2>
                    <p>No automatic retry was sent. Compare the current server values with your retained draft.</p>
                </div>
            </div>
            <div className="conflict-columns">
                <div>
                    <b>Your unsaved settings</b>
                    <dl>
                        <dt>Preset</dt><dd>{str(draft.preset, 'Not changed')}</dd>
                        <dt>Model</dt><dd>{str(draft.model, 'Not changed')}</dd>
                        <dt>Memory budget</dt><dd>{draft.memoryBudget ?? 'Not changed'}</dd>
                        <dt>Reranking</dt><dd>{draft.rerankModel || (draft.preset ? 'Off' : 'Not changed')}</dd>
                        <dt>Provider key</dt><dd>{conflict.draft?.key ? 'Replacement pending · value hidden' : 'No key change'}</dd>
                    </dl>
                </div>
                <div>
                    <b>Current server settings</b>
                    <dl>
                        <dt>Revision</dt><dd>{current.revision ?? 'Unavailable'}</dd>
                        <dt>Preset</dt><dd>{str(options.preset, 'Not reported')}</dd>
                        <dt>Model</dt><dd>{str(options.model, 'Not reported')}</dd>
                        <dt>Memory budget</dt><dd>{options.memoryBudget ?? 'Not reported'}</dd>
                        <dt>Reranking</dt><dd>{str(options.rerankModel, 'Off')}</dd>
                        <dt>Provider key</dt><dd>{current.hasKey ? 'Stored on server' : 'Not stored'}</dd>
                    </dl>
                </div>
            </div>
            {pendingSave && <div className="pending-save"><b>Pending selected-save change</b><p>{bindLabel(pendingSave)} · {pendingSave.mode}{pendingSave.options ? ' · ' + str(pendingSave.options.preset, 'custom') + ' · ' + str(pendingSave.options.model) + ' · ' + (pendingSave.options.memoryBudget ?? '—') + ' tokens · ' + str(pendingSave.options.rerankModel, 'reranking off') : ''}</p></div>}
            {conflict.message && <p className="muted">{conflict.message}</p>}
            <div className="actions">
                <button className="button primary" onClick={onReapply} disabled={!Number.isSafeInteger(current.revision)}>
                    Reapply pending changes
                </button>
                <button className="button quiet" onClick={onDiscard}>Discard local draft</button>
            </div>
        </section>
    );
}
function ConnectionTestCard({ hasKey, busy, draftDirty, testing, result, prices, onTest }) {
    const tokens = result?.usage?.totalTokens;
    const rate = result?.model && prices?.byModel?.[result.model];
    const estimate = Number.isFinite(tokens) && Number.isFinite(rate) ? (tokens * rate / 1000000).toFixed(6) : null;
    return (
        <section className="confirm-card connection-test" aria-labelledby="connection-test-title">
            <small>OPTIONAL PROVIDER TEST</small>
            <h3 id="connection-test-title">Test the stored connection</h3>
            <p>This sends one fixed synthetic query with the saved key using Voyage model <b>voyage-4</b>. It includes no save, transcript, library, lorebook or recent context. A provider charge may apply.</p>
            <blockquote>“STCS Voyage connection check”</blockquote>
            {rate == null && <p className="muted">No test price is configured, so the cost estimate is unavailable.</p>}
            <button className="button outline" type="button" onClick={onTest} disabled={!hasKey || busy || testing || draftDirty}>
                {testing ? 'Testing…' : 'Test connection'}
            </button>
            {!hasKey && <small className="muted">Save a key first. The browser never receives the stored key.</small>}
            {draftDirty && <small className="muted">Save or discard settings edits before testing the stored connection.</small>}
            {result?.status === 'passed' && (
                <p className="test-result success" role="status">
                    Provider request succeeded · {str(result.model)} · {Number.isFinite(result.elapsedMs) ? Math.round(result.elapsedMs) + ' ms' : 'time not reported'} · {Number.isFinite(tokens) ? tokens + ' tokens' : 'usage not reported'}{estimate != null ? ' · estimated $' + estimate : ''}
                </p>
            )}
            {result?.status === 'failed' && <p className="test-result failed" role="alert">{str(result.message, 'The connection test failed.')}</p>}
        </section>
    );
}
function Settings({
    settings,
    bindings,
    binding,
    selected,
    keyValue,
    prefs,
    busy,
    onKey,
    onPrefs,
    submit,
    clearKey,
    select,
    open,
    reload,
    settingsLoading = false,
    settingsConflict,
    reapplyConflict,
    discardConflict,
    testResult,
    connectionTesting = false,
    testConnection,
    draftDirty = false,
    priceDraft = {},
    onPrices = () => {},
    saveDraft = { mode: 'inherit', options: {} },
    saveDirty = false,
    onSaveDraft = () => {},
    discardSaveDraft = () => {},
    saveOverride = () => {},
    clearMismatchedGrant = () => {},
    workspaceStatus = null,
}) {
    let ms = models(settings?.models),
        rs = models(settings?.rerankModels),
        grant = binding && settings?.saves?.find((x) => bindingKey(x) === bindingKey(binding)),
        bindingMismatch = !!binding && (grant?.mode === 'binding-mismatch' || workspaceStatus?.eligibility === 'binding-mismatch' || (settings?.saves || []).some((x) => x.chatId === binding.chatId && bindingKey(x) !== bindingKey(binding))),
        off = !!binding && saveDraft.mode === 'off',
        enabled = !!binding && !bindingMismatch && saveDraft.mode !== 'off' && (saveDraft.mode === 'custom' || !!settings?.defaultRecall);
    return (
        <>
            <Heading
                over="CONTROL ROOM"
                title="Settings & access"
                detail="The credential is written to the local server and never read back."
                action={
                    <button className="button quiet" onClick={reload} disabled={settingsLoading}>
                        {settingsLoading ? 'Refreshing…' : 'Refresh current settings'}
                    </button>
                }
            />
            <ConflictReview conflict={settingsConflict} onReapply={reapplyConflict} onDiscard={discardConflict} />
            <section className="panel privacy-note">
                {settings?.pricesAvailable === false && <p className="warning">{settings.priceWarning || 'Saved prices are unavailable. Verify rates before relying on estimates.'}</p>}
                <b>Before you connect</b>
                <p>Voyage is an external provider. Embedding, reranking and indexing requests may incur charges at the rates you configure below. Saving a key or settings sends no provider request.</p>
                <p>Only the selected save and the passages shown in each operation are eligible for transfer. The key stays on this server and is never read back to the browser.</p>
                <button type="button" className="button quiet" disabled={!settings || settingsLoading}
                    onClick={() => exportPreferences(settings)}>Export saved preferences</button>
                <small>Includes saved defaults and prices. Credentials, unsaved edits, save choices and memories stay here.</small>
            </section>
            <div className="settings-grid">
                <section className="panel">
                    <div className="panel-head">
                        <span>01</span>
                        <div>
                            <h2>Provider connection</h2>
                            <p>Blank key leaves the saved value unchanged. Use the explicit test below when you are ready.</p>
                        </div>
                    </div>
                    <form className="stack" onSubmit={submit}>
                        <label>
                            Voyage API key <small>{settings?.hasKey ? 'OPTIONAL UPDATE' : 'OPTIONAL'}</small>
                            <input
                                type="password"
                                autoComplete="new-password"
                                value={keyValue}
                                disabled={saveDirty}
                                onChange={(e) => onKey(e.target.value)}
                                placeholder={
                                    settings?.hasKey
                                        ? 'Saved on server · enter replacement if needed'
                                        : 'Enter key to save on server'
                                }
                            />
                        </label>
                        <p className="key-state">
                            <i className={settings?.hasKey ? 'connected' : ''} />
                            {settings?.hasKey
                                ? 'A key is stored on this server.'
                                : 'No key is stored on this server.'}
                            {settings?.hasKey && (
                                <button
                                    type="button"
                                    className="link danger-text"
                                    onClick={clearKey}
                                    disabled={busy || draftDirty || saveDirty}
                                >
                                    Clear key
                                </button>
                            )}
                        </p>
                        <label>
                            New-save retrieval preset
                            <select value={prefs.preset || 'balanced'} disabled={saveDirty} onChange={(e) => onPrefs(presetPrefs(prefs, e.target.value))}>
                                <option value="economy">Economy · 400 tokens · reranking off</option>
                                <option value="balanced">Balanced · 1,024 tokens · rerank-3-lite</option>
                                <option value="high-recall">High Recall · 4,000 tokens · rerank-3</option>
                                <option value="custom">Custom settings</option>
                            </select>
                        </label>
                        <div className="field-grid">
                            <label>
                                New-save default model
                                <select
                                    value={prefs.model}
                                    disabled={saveDirty}
                                    onChange={(e) => onPrefs({ ...prefs, preset: 'custom', model: e.target.value })}
                                >
                                    {ms.length ? (
                                        ms.map((m) => (
                                            <option key={m.id} value={m.id}>
                                                {m.label}
                                            </option>
                                        ))
                                    ) : (
                                        <option value={prefs.model}>{prefs.model || 'No model list'}</option>
                                    )}
                                </select>
                            </label>
                            <label>
                                Memory budget
                                <input
                                    type="number"
                                    value={prefs.memoryBudget}
                                    min="100"
                                    max="4000"
                                    step="1"
                                    disabled={saveDirty}
                                    onChange={(e) => onPrefs({ ...prefs, preset: 'custom', memoryBudget: e.target.value })}
                                />
                            </label>
                        </div>
                        <label>
                            New-save reranking model
                            <select
                                value={prefs.rerankModel}
                                disabled={saveDirty}
                                onChange={(e) => onPrefs({ ...prefs, preset: 'custom', rerankModel: e.target.value })}
                            >
                                <option value="">Disabled</option>
                                {rs.map((m) => (
                                    <option key={m.id} value={m.id}>
                                        {m.label}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label>New-save history embedding dimensions
                            <select value={prefs.dimensions ?? 1024} disabled={saveDirty} onChange={(e) => onPrefs({ ...prefs, preset: 'custom', dimensions: Number(e.target.value) })}>
                                {[256, 512, 1024, 2048].map((dimension) => <option key={dimension} value={dimension}>{dimension} dimensions</option>)}
                            </select>
                            <small>Applies only to conversation history. Changing an existing index requires a confirmed History rebuild; reference and lore indexes keep their existing geometry.</small>
                        </label>
                        <div className="field-grid">
                            <label>Rerank top_k
                                <select value={prefs.rerankTopK ?? 12} disabled={saveDirty} onChange={(e) => onPrefs({ ...prefs, preset: 'custom', rerankTopK: Number(e.target.value) })}>
                                    {[4, 8, 12].map((count) => <option key={count} value={count}>{count} results</option>)}
                                </select>
                                <small>Sent as Voyage’s supported top_k parameter.</small>
                            </label>
                            <label className="check"><input type="checkbox" checked={prefs.rerankTruncation === true} disabled={saveDirty} onChange={(e) => onPrefs({ ...prefs, preset: 'custom', rerankTruncation: e.target.checked })} />Allow reranker document truncation<small>Sent as Voyage’s supported truncation flag. Off preserves the current full-document request behavior.</small></label>
                        </div>
                        <fieldset className="field-grid">
                            <legend>Operation subdeadlines · milliseconds</legend>
                            <label>Reference search<input type="number" min="25" max="2000" step="1" value={prefs.timeoutsMs?.referencesMs ?? 1050} disabled={saveDirty} onChange={(e) => onPrefs({ ...prefs, timeoutsMs: { ...prefs.timeoutsMs, referencesMs: Number(e.target.value) } })} /><small>Default 1,050 ms; clamped to the host turn deadline.</small></label>
                            <label>Lore search<input type="number" min="25" max="2000" step="1" value={prefs.timeoutsMs?.loreMs ?? 2000} disabled={saveDirty} onChange={(e) => onPrefs({ ...prefs, timeoutsMs: { ...prefs.timeoutsMs, loreMs: Number(e.target.value) } })} /><small>Default uses up to the 2,000 ms outer window.</small></label>
                            <label>Reranking<input type="number" min="25" max="2000" step="1" value={prefs.timeoutsMs?.rerankMs ?? 400} disabled={saveDirty} onChange={(e) => onPrefs({ ...prefs, timeoutsMs: { ...prefs.timeoutsMs, rerankMs: Number(e.target.value) } })} /><small>Default 400 ms; clamped to remaining host time.</small></label>
                        </fieldset>
                        <small>Each value must be a whole number from 25 to 2,000 ms. These do not extend the host’s outer deadline.</small>
                        <label className="toggle">
                            <span>
                                <b>Default recall for configured saves</b>
                                <small>
                                    Applies to existing and future saves. Explicitly disabled saves stay off.
                                </small>
                            </span>
                            <input
                                type="checkbox"
                                checked={prefs.defaultRecall}
                                disabled={saveDirty}
                                onChange={(e) => onPrefs({ ...prefs, defaultRecall: e.target.checked })}
                            />
                        </label>
                        <div className="actions">
                            <button className="button primary" disabled={busy || saveDirty}>
                                Save settings ↗
                            </button>
                            <small>No provider request is sent by saving settings.</small>
                        </div>
                        {saveDirty && <p className="muted">Save or discard the per-save draft before saving global settings.</p>}
                        {draftDirty && <p className="muted">Save or discard global settings before saving a per-save override.</p>}
                    </form>
                    <ConnectionTestCard
                        hasKey={settings?.hasKey}
                        busy={busy}
                        draftDirty={draftDirty}
                        testing={connectionTesting}
                        result={testResult}
                        prices={settings?.prices}
                        onTest={testConnection}
                    />
                </section>
                <section className="panel">
                    <div className="panel-head">
                        <span>02</span>
                        <div>
                            <h2>Choose a save</h2>
                            <p>Identity comes from the host. No editable chat ID field.</p>
                        </div>
                    </div>
                    {bindings.length ? (
                        <>
                            <label>
                                Host-identified save
                                <select disabled={busy || saveDirty} value={selected} onChange={(e) => select(e.target.value)}>
                                    <option value="">Select a save…</option>
                                    {bindings.map((x) => (
                                        <option key={bindingKey(x)} value={bindingKey(x)}>
                                            {bindLabel(x)}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            {binding ? (
                                <div className="chosen">
                                    <small>SELECTED SAVE</small>
                                    <b>{bindLabel(binding)}</b>
                                    <p>
                                        {off
                                            ? 'Explicitly off for this save.'
                                            : grant
                                                ? 'Enabled with its stored model.'
                                                : settings?.defaultRecall
                                                    ? 'Using connector default.'
                                                    : 'Off by default.'}
                                    </p>
                                    {bindingMismatch ? <div className="warning binding-warning"><b>Binding mismatch · no access is transferred</b><p>A saved grant for this chat ID belongs to a different owner or scenario. It is inert for the selected binding. Clear the stale grant explicitly before configuring this save.</p><button type="button" className="button outline" onClick={clearMismatchedGrant} disabled={busy}>Clear stale grant</button></div> : <>
                                        <p className="muted">Current state · {off ? 'explicitly off' : grant ? 'per-save configuration exists' : settings?.defaultRecall ? 'global default applies' : 'off by default'}.</p>
                                        <label>Per-save retrieval mode
                                            <select value={saveDraft.mode} disabled={busy || draftDirty} onChange={(e) => onSaveDraft({ ...saveDraft, mode: e.target.value })}>
                                                <option value="inherit">Inherit global default</option><option value="off">Off for this save</option><option value="custom">Custom for this save</option>
                                            </select>
                                        </label>
                                        {saveDraft.mode === 'custom' && <div className="save-options stack">
                                            <label>Preset<select value={saveDraft.options?.preset || 'custom'} onChange={(e) => onSaveDraft({ ...saveDraft, options: presetPrefs(saveDraft.options || prefs, e.target.value) })}>
                                                <option value="economy">Economy · context-4 · 400 · rerank off</option><option value="balanced">Balanced · context-4 · 1,024 · rerank-3-lite</option><option value="high-recall">High Recall · context-4 · 4,000 · rerank-3</option><option value="custom">Custom</option>
                                            </select></label>
                                            <div className="field-grid"><label>Model<select value={saveDraft.options?.model || prefs.model} onChange={(e) => onSaveDraft({ ...saveDraft, options: { ...saveDraft.options, preset: 'custom', model: e.target.value } })}>{ms.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select></label>
                                                <label>Memory budget<input type="number" min="100" max="4000" step="1" value={saveDraft.options?.memoryBudget ?? 1024} onChange={(e) => onSaveDraft({ ...saveDraft, options: { ...saveDraft.options, preset: 'custom', memoryBudget: e.target.value } })} /></label></div>
                                            <label>Reranking model<select value={saveDraft.options?.rerankModel || ''} onChange={(e) => onSaveDraft({ ...saveDraft, options: { ...saveDraft.options, preset: 'custom', rerankModel: e.target.value } })}><option value="">Disabled</option>{rs.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select></label>
                                            <label>History embedding dimensions<select value={saveDraft.options?.dimensions ?? 1024} onChange={(e) => onSaveDraft({ ...saveDraft, options: { ...saveDraft.options, preset: 'custom', dimensions: Number(e.target.value) } })}>{[256, 512, 1024, 2048].map((dimension) => <option key={dimension} value={dimension}>{dimension} dimensions</option>)}</select><small>Changing an existing index requires a confirmed History rebuild. Reference and lore indexes keep their existing geometry.</small></label>
                                            <label>Rerank top_k<select value={saveDraft.options?.rerankTopK ?? 12} onChange={(e) => onSaveDraft({ ...saveDraft, options: { ...saveDraft.options, preset: 'custom', rerankTopK: Number(e.target.value) } })}>{[4, 8, 12].map((count) => <option key={count} value={count}>{count} results</option>)}</select><small>Sent to the provider when reranking is enabled.</small></label>
                                            <label className="check"><input type="checkbox" checked={saveDraft.options?.rerankTruncation === true} onChange={(e) => onSaveDraft({ ...saveDraft, options: { ...saveDraft.options, preset: 'custom', rerankTruncation: e.target.checked } })} />Allow reranker document truncation<small>Sent as the provider truncation flag.</small></label>
                                        </div>}
                                        <p className="muted">{saveDraft.mode === 'off' ? 'This opt-out persists when global defaults change.' : saveDraft.mode === 'custom' ? 'This configuration applies only to the selected save. A stored key is required before provider access.' : 'This save follows global settings. No per-save model is inferred.'}</p>
                                        <div className="actions"><button className="button primary" type="button" onClick={saveOverride} disabled={busy || !saveDirty || draftDirty}>{saveDirty ? 'Save save override' : 'No override changes'}</button>{saveDirty && <button className="button quiet" type="button" onClick={discardSaveDraft} disabled={busy}>Discard override edits</button>}</div>
                                        <button className="button quiet" onClick={open} disabled={busy || draftDirty || saveDirty || !settings?.hasKey || !enabled}>Open workspace</button>
                                        {saveDirty && <small className="muted">Review the mode and values before saving. Saving does not send a provider request.</small>}
                                    </>}
                                </div>
                            ) : (
                                <Empty
                                    title="Choose a save"
                                    detail="Select a host-provided save to review its state."
                                />
                            )}
                        </>
                    ) : (
                        <Empty
                            title="No saves available"
                            detail="The host has not supplied a save list. Settings remain available."
                        />
                    )}
                </section>
            </div>
            <aside className="tip">
                <b>ⓘ</b>
                <p>
                    <strong>Explicit off stays explicit.</strong> Per-save opt-outs persist when defaults change.
                    Saving a default model does not migrate an existing index.
                </p>
            </aside>
            <details className="panel advanced-prices">
                <summary><b>Advanced · provider price estimates</b><small>Optional user-entered rates. No rates are sourced automatically.</small></summary>
                <p>Enter USD per 1,000,000 provider-reported tokens. Blank means unknown. Estimates appear only when provider token usage and a rate are both available. Prices are saved with the global settings revision.</p>
                <div className="price-grid">{Object.keys(settings?.prices?.byModel || {}).sort().map((model) => <label key={model}>{model}<input type="number" min="0" max="100000" step="0.000001" disabled={saveDirty} value={priceDraft[model] ?? ''} placeholder="Unknown" onChange={(e) => onPrices({ ...priceDraft, [model]: e.target.value })} /><small>{formattedRate(priceDraft[model] === '' ? null : Number(priceDraft[model]))}</small></label>)}</div>
            </details>
        </>
    );
}
function Migration({ kind, title, model, progress, models, busy, onMigrate }) {
    let [target, setTarget] = useState('');
    useEffect(() => {
        if (!target || !models.some((x) => x.id === target))
            setTarget(progress?.model || model || models[0]?.id || '');
    }, [models.map((x) => x.id).join('|'), model, progress?.model]);
    return (
        <section className="panel migration">
            <header>
                <small>{title.toUpperCase()}</small>
                <b>{str(model, 'No active model')}</b>
            </header>
            <p className="muted">Active model · staging model {str(progress?.model, 'not reported')}</p>
            <Progress value={progress} />
            <label>
                Rebuild or migrate model
                <select value={target} onChange={(e) => setTarget(e.target.value)}>
                    {!models.length && <option value="">No models returned</option>}
                    {models.map((x) => (
                        <option key={x.id} value={x.id}>
                            {x.label}
                        </option>
                    ))}
                </select>
            </label>
            <div className="actions">
                <button
                    className="button outline"
                    disabled={busy || !target}
                    onClick={() => onMigrate(kind, target)}
                >
                    Rebuild / migrate
                </button>
                <button className="button quiet" disabled={busy} onClick={() => onMigrate(kind, '__resume__')}>
                    Resume
                </button>
                <button className="button quiet" disabled={busy} onClick={() => onMigrate(kind, '__rollback__')}>
                    Rollback
                </button>
            </div>
            <p className="muted">Runs in the background. Same-model rebuild makes local edits searchable.</p>
        </section>
    );
}
function Compare({ query, model, models, result, busy, onQuery, onModel, onSubmit, recentContext = '', setRecentContext = () => {}, includeRecentContext = false, setIncludeRecentContext = () => {} }) {
    let groups = [
        ['Baseline', result?.baseline],
        ['Ranked', result?.ranked],
        ['Fitted preview', result?.fitted],
    ];
    return (
        <section className="compare">
            <small>ON-DEMAND COMPARISON</small>
            <h2>Compare retrieval</h2>
            <p>Sends the query and selected-save passages to Voyage only after confirmation. Recent context is excluded unless you explicitly provide it below. Fitted is a conservative UTF-8 estimate. This comparison does not alter Send.</p>
            <form className="stack" onSubmit={onSubmit}>
                <label className="check"><input type="checkbox" checked={includeRecentContext} onChange={(e) => setIncludeRecentContext(e.target.checked)} />Compare with manually supplied recent context</label>
                {includeRecentContext && <label>Recent context to include<input value={recentContext} onChange={(e) => setRecentContext(e.target.value)} placeholder="Paste only the context you intend to send" /><small>The management UI cannot read the host transcript. This field stays local until you submit.</small></label>}
                <label>
                    Test query
                    <input
                        value={query}
                        onChange={(e) => onQuery(e.target.value)}
                        placeholder="What should be recalled?"
                    />
                </label>
                <label>
                    Reranking model
                    <select value={model} onChange={(e) => onModel(e.target.value)}>
                        <option value="off">Off · baseline without reranking</option>
                        {models.map((x) => (
                            <option key={x.id} value={x.id}>
                                {x.label}
                            </option>
                        ))}
                    </select>
                </label>
                <button className="button light" disabled={busy || !query.trim() || !model}>
                    Run comparison
                </button>
            </form>
            {result && (
                <div className="compare-result">
                    <header>
                        <b>Comparison complete</b>
                        <span>
                            {Number.isFinite(result.rankingMs)
                                ? 'Ranking ' + Math.round(result.rankingMs) + ' ms'
                                : ''}
                            {Number.isFinite(result.elapsedMs)
                                ? ' · Total ' + Math.round(result.elapsedMs) + ' ms'
                                : ''}
                            {result.rerankTokens != null ? ' · ' + result.rerankTokens + ' tokens' : ''}
                            {Number.isSafeInteger(result.previewBytes) ? ' · UTF-8 preview ' + result.previewBytes + ' bytes' : ''}
                        </span>
                    </header>
                    <p className="muted">{displayMetric(result.baseline?.length, ' baseline candidates')} · {displayMetric(result.ranked?.length, ' ranked')} · {displayMetric(result.fitted?.length, ' fitted preview')} · {displayMetric(result.deduplicatedCandidates, ' exact-text duplicates')} · {displayMetric(result.cappedCandidates, ' pool cap cutoff')} · top_k {displayMetric(result.rerankTopK)} · truncation {result.rerankTruncation === true ? 'on' : result.rerankTruncation === false ? 'off' : 'not used'}</p>
                    {result.warning && <p className="warning">{str(result.warning)}</p>}
                    <div className="compare-cols">
                        {groups.map(([name, rows]) => (
                            <div key={name}>
                                <small>{name}</small>
                                {(Array.isArray(rows) ? rows : []).slice(0, 4).map((x, i) => (
                                    <p key={x.id || i}>{str(x.title, str(x.text).slice(0, 90) || 'Untitled')}</p>
                                ))}
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </section>
    );
}
function LorebookPanel({ lore, draft, dirty, setDraft, save }) {
    if (!lore) return null;
    const selected = new Set(draft);
    const alreadySelected = new Set(Array.isArray(lore.selected) ? lore.selected : []);
    return <section className="panel lore-panel">
        <div className="panel-head"><span>✧</span><div><small>OPTIONAL · THIS SAVE</small><h2>Lorebook meaning search</h2><p>MultiHog already supplies active lore locally. Leave this off for ordinary play. Enable only to search selected books by meaning. Titles, eligible text and future changes go to Voyage and can incur charges.</p></div></div>
        <p className="muted">Voyage selection status · {str(lore.status, lore.available ? 'available' : 'scope unavailable')} · {Number.isFinite(lore.indexed) ? lore.indexed + ' indexed entries' : 'index count not reported'}</p>
        {!lore.available && <div className="warning">{str(lore.message, 'Active lorebook scope cannot currently be verified. Selection is unavailable until it can be checked.')}</div>}
        {Array.isArray(lore.books) && lore.books.length > 0 ? <div className="lore-books">{lore.books.map((book) => <label className="lore-book" key={book.id}><input type="checkbox" checked={selected.has(book.id)} disabled={!lore.available && !alreadySelected.has(book.id)} onChange={(e) => setDraft(e.target.checked ? [...new Set([...draft, book.id])] : draft.filter((id) => id !== book.id))} /><span><b>{str(book.name, 'Unnamed book')}</b><small>{Number.isFinite(book.count) ? book.count + ' entries' : 'entry count unknown'} · {selected.has(book.id) ? 'selected in this draft' : 'not selected'}</small></span></label>)}</div> : <Empty title="No eligible books reported" detail={str(lore.message, 'The local library remains available independently.')} />}
        <div className="actions"><button className="button outline" disabled={!dirty || (!lore.available && draft.some((id) => !alreadySelected.has(id)))} onClick={save}>{dirty ? 'Review and save selection' : 'No selection changes'}</button><button className="button quiet" disabled={!dirty} onClick={() => setDraft(Array.isArray(lore.selected) ? lore.selected : [])}>Discard selection edits</button></div>
        <small>Selection is opt-in, scoped to this verified save, and resynced on Send. Removing a book stops its future use. This does not alter the ordinary local lore library.</small>
    </section>;
}
function IndexStorage({ library, busy, download, clear }) {
    const rows = ['text', 'visual'].map((kind) => [kind, library?.storage?.[kind] || {}]);
    return <section className="panel index-storage"><div className="panel-head"><span>⌑</span><div><small>LOCAL INDEX MANAGEMENT</small><h2>Storage, export and reset</h2><p>Exports contain this save’s private source records, including excluded records, and matching active embeddings. Clearing removes the derived index and keeps the source records. When you include an excluded image again, rebuild its index to make it searchable.</p></div></div>
        {rows.map(([kind, data]) => <article key={kind}><div><b>{kind === 'text' ? 'Text' : 'Visual'} index</b><small>File {formattedBytes(data.fileBytes)} · source {formattedBytes(data.sourceBytes)} · index {formattedBytes(data.indexBytes)}</small><small>{Number.isFinite(data.sourceCount) ? data.sourceCount + ' sources' : 'sources unknown'} · {Number.isFinite(data.indexedSources) ? data.indexedSources + ' indexed' : 'indexed count unknown'} · {Number.isFinite(data.activeSources) ? data.activeSources + ' active' : 'active count unknown'} · {Number.isFinite(data.excludedSources) ? data.excludedSources + ' excluded' : 'excluded count unknown'}</small></div><div className="actions"><button className="mini" disabled={busy} onClick={() => void download(kind)}>Export selected index</button><button className="mini danger" disabled={busy} onClick={() => void clear(kind)}>Clear derived index</button></div></article>)}
    </section>;
}
function Library({
    library,
    binding,
    status,
    usage,
    lore,
    loreDraft = [],
    loreDirty = false,
    setLoreDraft = () => {},
    saveLore = () => {},
    history,
    docs,
    images,
    tm,
    vm,
    rm,
    doc,
    q,
    vq,
    tq,
    cm,
    results,
    comp,
    image,
    it,
    imageOk,
    preview,
    busy,
    setDoc,
    putDoc,
    configureDoc = () => {},
    editDoc,
    removeDoc,
    setQ,
    search,
    setVq,
    searchVisual,
    setImage,
    setIt,
    setImageOk,
    putImage,
    removeImage,
    configureImage = () => {},
    downloadIndex = () => {},
    clearIndex = () => {},
    previewImage,
    closePreview,
    migrate,
    setTq,
    setCm,
    compare,
    recentContext = '',
    setRecentContext = () => {},
    includeRecentContext = false,
    setIncludeRecentContext = () => {},
}) {
    if (!library)
        return (
            <>
                <Heading
                    over="LOCAL KNOWLEDGE"
                    title="Library"
                    detail="Manage local text and visual references."
                />
                <Empty title="No workspace open" detail="Choose a host save in Settings and open its workspace." />
                <LorebookPanel lore={lore} draft={loreDraft} dirty={loreDirty} setDraft={setLoreDraft} save={saveLore} />
            </>
        );
    return (
        <>
            <Heading
                over="LOCAL KNOWLEDGE"
                title="Library"
                detail="Local edits are stored here. Use an index rebuild, including a same-model rebuild, to make them searchable or available for recall."
            />
            <RuntimeDashboard status={status} usage={usage} library={library} binding={binding} />
            {status?.lastLookup && <LastLookup outcome={status.lastLookup} />}
            <div className="summary">
                <div>
                    <small>LIBRARY VERSION</small>
                    <b>{String(library.version ?? '—')}</b>
                </div>
                <div>
                    <small>TEXT RECORDS</small>
                    <b>{docs.length}</b>
                </div>
                <div>
                    <small>VISUAL REFERENCES</small>
                    <b>{images.length}</b>
                </div>
                <div>
                    <small>ACTIVE HISTORY MODEL</small>
                    <b>{str(history?.model, 'Not reported')}</b>
                </div>
            </div>
            <div className="library-grid">
                <section className="panel">
                    <div className="panel-head">
                        <span>A</span>
                        <div>
                            <h2>Text records</h2>
                            <p>Saved locally until an index rebuild runs. Excluded records stay local.</p>
                        </div>
                    </div>
                    <form className="stack" onSubmit={putDoc}>
                        <label>
                            Title
                            <input
                                id="doc-title"
                                value={doc.title}
                                onChange={(e) => setDoc({ ...doc, title: e.target.value })}
                                placeholder="A recognizable name"
                            />
                        </label>
                        <label>
                            Type
                            <select value={doc.kind} onChange={(e) => setDoc({ ...doc, kind: e.target.value })}>
                                {['lore', 'character', 'ability', 'location', 'item', 'reference'].map((x) => (
                                    <option key={x}>{x}</option>
                                ))}
                            </select>
                        </label>
                        <label>
                            Text
                            <textarea
                                rows="6"
                                value={doc.text}
                                onChange={(e) => setDoc({ ...doc, text: e.target.value })}
                                placeholder="Write the reference text…"
                            />
                        </label>
                        <label>Retrieval admission priority<select value={doc.priority ?? 0} onChange={(e) => setDoc({ ...doc, priority: Number(e.target.value) })}><option value="0">Normal</option><option value="1">Tier 1</option><option value="2">Tier 2</option><option value="3">Tier 3</option></select><small>Priority affects admission to the shortlist. Semantic and reranker scores can still reorder admitted passages.</small></label>
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={doc.active}
                                onChange={(e) => setDoc({ ...doc, active: e.target.checked })}
                            />
                            Include in active library
                        </label>
                        <div className="actions">
                            <button className="button primary" disabled={busy}>
                                {doc.id ? 'Save changes' : 'Add local record'} ↗
                            </button>
                            {doc.id && (
                                <button
                                    type="button"
                                    className="button quiet"
                                    onClick={() =>
                                        setDoc({ id: '', title: '', kind: 'lore', text: '', active: true })
                                    }
                                >
                                    Cancel edit
                                </button>
                            )}
                        </div>
                    </form>
                    <hr />
                    <small className="list-title">SAVED RECORDS · {docs.length}</small>
                    {docs.map((x) => (
                        <article className="doc-row" key={x.id}>
                            <i>{str(x.kind, 're').slice(0, 2).toUpperCase()}</i>
                            <div>
                                <b>{str(x.title, 'Untitled')}</b>
                                <small>
                                    {str(x.kind)} · {x.active === false ? 'excluded' : 'active'} · admission tier {x.priority ?? 0}
                                </small>
                                <div className="inline-controls"><label className="check"><input type="checkbox" checked={x.active !== false} onChange={(e) => void configureDoc(x, { active: e.target.checked })} />Include</label><label>Admission priority<select value={x.priority ?? 0} onChange={(e) => void configureDoc(x, { priority: Number(e.target.value) })}><option value="0">Normal</option><option value="1">Tier 1</option><option value="2">Tier 2</option><option value="3">Tier 3</option></select></label></div>
                                <p>
                                    {str(x.text).slice(0, 160)}
                                    {str(x.text).length > 160 ? '…' : ''}
                                </p>
                            </div>
                            <div className="row-actions">
                                <button className="mini" onClick={() => editDoc(x)}>
                                    Edit
                                </button>
                                <button className="mini danger" onClick={() => removeDoc(x)}>
                                    Remove
                                </button>
                            </div>
                        </article>
                    ))}
                </section>
                <div className="library-side">
                    <section className="panel">
                        <div className="panel-head">
                            <span>B</span>
                            <div>
                                <h2>Search library</h2>
                                <p>Each search runs on submit.</p>
                            </div>
                        </div>
                        <form className="stack" onSubmit={search}>
                            <label>
                                Text query
                                <input
                                    value={q}
                                    onChange={(e) => setQ(e.target.value)}
                                    placeholder="What should recall find?"
                                />
                            </label>
                            <button className="button primary" disabled={busy || !q.trim()}>
                                Search text
                            </button>
                        </form>
                        <form className="stack secondary" onSubmit={searchVisual}>
                            <label>
                                Visual query
                                <input
                                    value={vq}
                                    onChange={(e) => setVq(e.target.value)}
                                    placeholder="Describe the visual reference"
                                />
                            </label>
                            <button className="button outline" disabled={busy || !vq.trim()}>
                                Search images
                            </button>
                        </form>
                        {results.length > 0 && (
                            <div className="results">
                                <small>RESULTS</small>
                                {results.slice(0, 8).map((x, i) => (
                                    <article key={x.id || i}>
                                        <b>{str(x.title, 'Untitled')}</b>
                                        {typeof x.score === 'number' && <span>{x.score.toFixed(3)}</span>}
                                        {x.text && <p>{str(x.text).slice(0, 230)}</p>}
                                    </article>
                                ))}
                            </div>
                        )}
                    </section>
                    <section className="panel">
                        <div className="panel-head">
                            <span>C</span>
                            <div>
                                <h2>Visual references</h2>
                                <p>Upload is local. Rebuild the visual index to make additions searchable.</p>
                            </div>
                        </div>
                        <form className="stack" onSubmit={putImage}>
                            <label>
                                Title
                                <input
                                    value={it}
                                    onChange={(e) => setIt(e.target.value)}
                                    placeholder="Describe this image"
                                />
                            </label>
                            <label className="file">
                                Select image
                                <input
                                    id="visual-file"
                                    type="file"
                                    accept="image/*"
                                    onChange={(e) => setImage(e.target.files?.[0] || null)}
                                />
                                <small>
                                    {image
                                        ? image.name + ' · ' + Math.ceil(image.size / 1024) + ' KB'
                                        : 'Not uploaded until confirmed and submitted'}
                                </small>
                            </label>
                            <label className="check confirm">
                                <input
                                    type="checkbox"
                                    checked={imageOk}
                                    onChange={(e) => setImageOk(e.target.checked)}
                                />
                                I confirm this image should be sent to local connector storage.
                            </label>
                            <button className="button primary" disabled={busy || !image || !it.trim() || !imageOk}>
                                Confirm and add image
                            </button>
                        </form>
                        {images.map((x) => (
                            <div className="image-row" key={x.id}>
                                <span>◉</span>
                                <div>
                                    <b>{str(x.title, 'Visual reference')}</b>
                                    <small>{str(x.id)}</small>
                                </div>
                                <label className="check"><input type="checkbox" checked={x.active !== false} onChange={(e) => void configureImage(x, { active: e.target.checked })} />Include</label>
                                <label>Admission priority<select value={x.priority ?? 0} onChange={(e) => void configureImage(x, { priority: Number(e.target.value) })}><option value="0">Normal</option><option value="1">Tier 1</option><option value="2">Tier 2</option><option value="3">Tier 3</option></select></label>
                                <button className="mini" onClick={() => previewImage(x)}>
                                    Preview
                                </button>
                                <button className="mini danger" onClick={() => removeImage(x)}>
                                    Remove
                                </button>
                            </div>
                        ))}
                        {preview && (
                            <figure className="preview">
                                <button className="mini" onClick={closePreview}>
                                    Close
                                </button>
                                <img src={preview.src} alt={preview.title} />
                                <figcaption>{preview.title}</figcaption>
                            </figure>
                        )}
                    </section>
                    <LorebookPanel lore={lore} draft={loreDraft} dirty={loreDirty} setDraft={setLoreDraft} save={saveLore} />
                    <Compare
                        query={tq}
                        model={cm}
                        models={rm}
                        result={comp}
                        busy={busy}
                        onQuery={setTq}
                        onModel={setCm}
                        onSubmit={compare}
                        recentContext={recentContext}
                        setRecentContext={setRecentContext}
                        includeRecentContext={includeRecentContext}
                        setIncludeRecentContext={setIncludeRecentContext}
                    />
                    <Migration
                        kind="text"
                        title="Text index"
                        model={library.text?.model}
                        progress={library.text?.progress}
                        models={tm}
                        busy={busy}
                        onMigrate={migrate}
                    />
                    <IndexStorage library={library} busy={busy} download={downloadIndex} clear={clearIndex} />
                    <Migration
                        kind="visual"
                        title="Visual index"
                        model={library.visual?.model}
                        progress={library.visual?.progress}
                        models={vm}
                        busy={busy}
                        onMigrate={migrate}
                    />
                </div>
            </div>
        </>
    );
}
function PassagePreferences({ preferences, lastLookup, comparison, busy, onPreference }) {
    if (!preferences) return null;
    const saved = new Map(preferences.items.map(item => [item.historyKey, item]));
    const passages = new Map();
    for (const row of [...(lastLookup?.returnedPassages ?? []), ...(comparison?.ranked ?? [])]) {
        if (row.historyKey && !passages.has(row.historyKey)) passages.set(row.historyKey, row);
    }
    const action = (key, choice, label) => (
        <button type="button" className="button outline" disabled={busy}
            onClick={() => onPreference(key, choice)}>{label}</button>
    );
    return (
        <section className="panel lookup-result" aria-label="Chat memory preferences">
            <h2>Chat memories</h2>
            <p>Exclude a passage from future Voyage results and reranking, or give it priority when relevant.
                The original chat, ordinary context and embedding requests stay unchanged.</p>
            {saved.size > 0 && <h3>Saved choices</h3>}
            {[...saved.values()].map(item => (
                <article key={item.historyKey}>
                    <b>Message {item.sourceIndex + 1} · Part {item.part + 1}</b>
                    <small>{item.choice === 'priority' ? 'Prioritized' : 'Excluded'} · {item.active
                        ? 'In the latest index' : 'No longer in the latest index'}</small>
                    {passages.has(item.historyKey) && <p>{passages.get(item.historyKey).text}</p>}
                    <div className="actions">{action(item.historyKey, 'default', 'Undo')}</div>
                </article>
            ))}
            <details>
                <summary>Inspect chat passages ({passages.size})</summary>
                <p className="muted">From the last lookup and current comparison. Run a comparison to find another passage.
                    A saved choice applies to that exact version in this save.</p>
                {[...passages.values()].map(row => (
                    <article key={row.historyKey}>
                        <b>{row.title}</b>
                        <p>{row.text}</p>
                        <div className="actions">
                            {saved.has(row.historyKey)
                                ? <small>See saved choices above</small>
                                : <>{action(row.historyKey, 'priority', 'Prioritize')}{action(row.historyKey, 'exclude', 'Exclude')}</>}
                        </div>
                    </article>
                ))}
            </details>
        </section>
    );
}

function History({
    result,
    lastLookup,
    onPreference,
    history,
    library,
    models,
    rerank,
    busy,
    migrate,
    resume,
    rollback,
    query,
    setQuery,
    model,
    setModel,
    compare,
    recentContext = '',
    setRecentContext = () => {},
    includeRecentContext = false,
    setIncludeRecentContext = () => {},
}) {
    if (!history)
        return (
            <>
                <Heading
                    over="INDEX STATE"
                    title="History & migration"
                    detail="Existing history indexes are separate from new-save defaults."
                />
                <Empty
                    title="No history index loaded"
                    detail="Open a selected save workspace to inspect cached older-chat history."
                />
            </>
        );
    return (
        <>
            <Heading
                over="INDEX STATE"
                title="History & migration"
                detail="Active model, staging progress and background tasks are reported separately."
            />
            <PassagePreferences preferences={history.preferences} lastLookup={lastLookup}
                comparison={result} busy={busy} onPreference={onPreference} />
            <div className="history-grid">
                <section className="panel history-hero">
                    <header>
                        <small>ACTIVE HISTORY INDEX</small>
                        <b>CURRENT</b>
                    </header>
                    <h2>{str(history.model, 'Not reported')}</h2>
                    <div className="history-stats">
                        <div>
                            <small>CACHED PASSAGES</small>
                            <b>{history.count ?? '—'}</b>
                        </div>
                        <div>
                            <small>LIBRARY VERSION</small>
                            <b>{String(library?.version ?? '—')}</b>
                        </div>
                        <div>
                            <small>HISTORY VERSION</small>
                            <b>{String(history.version ?? '—')}</b>
                        </div>
                    </div>
                    <p className="muted">Previous model · {str(history.previous, 'none reported')}</p>
                    <Progress value={history.progress} />
                </section>
                <section className="panel">
                    <div className="panel-head">
                        <span>01</span>
                        <div>
                            <h2>Migrate history</h2>
                            <p>Confirmed background operation. Same-model rebuild is available.</p>
                        </div>
                    </div>
                    <HistoryMigration model={history.model} dimensions={history.dimensions} configuredDimensions={history.configuredDimensions} models={models} busy={busy} onMigrate={migrate} />
                    <div className="confirm-card">
                        <h3>Resume indexing</h3>
                        <p>Continue an incomplete history task in the background.</p>
                        <button className="button outline" onClick={resume} disabled={busy}>
                            Resume history
                        </button>
                    </div>
                    <div className="confirm-card">
                        <h3>Rollback</h3>
                        <p>Restore the previous history model when rollback is available.</p>
                        <button className="button outline" onClick={rollback} disabled={busy}>
                            Rollback index
                        </button>
                    </div>
                </section>
                <Compare
                    query={query}
                    model={model}
                    models={rerank}
                    result={result}
                    busy={busy}
                    onQuery={setQuery}
                    onModel={setModel}
                    onSubmit={compare}
                    recentContext={recentContext}
                    setRecentContext={setRecentContext}
                    includeRecentContext={includeRecentContext}
                    setIncludeRecentContext={setIncludeRecentContext}
                />
            </div>
        </>
    );
}
function HistoryMigration({ model, dimensions, configuredDimensions, models, busy, onMigrate }) {
    let [target, setTarget] = useState('');
    let [targetDimensions, setTargetDimensions] = useState(configuredDimensions ?? dimensions ?? 1024);
    useEffect(() => {
        if (!target || !models.some((x) => x.id === target)) setTarget(model || models[0]?.id || '');
    }, [models.map((x) => x.id).join('|'), model]);
    useEffect(() => setTargetDimensions(configuredDimensions ?? dimensions ?? 1024), [configuredDimensions, dimensions]);
    return (
        <>
            <label>
                Migration model
                <select value={target} onChange={(e) => setTarget(e.target.value)}>
                    {!models.length && <option value="">No models returned</option>}
                    {models.map((x) => (
                        <option key={x.id} value={x.id}>
                            {x.label}
                        </option>
                    ))}
                </select>
            </label>
            <label>History dimensions
                <select value={targetDimensions} onChange={(e) => setTargetDimensions(Number(e.target.value))}>
                    {[256, 512, 1024, 2048].map((dimension) => <option key={dimension} value={dimension}>{dimension} dimensions</option>)}
                </select>
                <small>Active · {dimensions ?? 1024} dimensions. A changed value is staged and published only by this confirmed rebuild.</small>
            </label>
            <button
                className="button primary"
                disabled={busy || !target}
                onClick={() => onMigrate('history', target, targetDimensions)}
            >
                Rebuild / migrate ↗
            </button>
        </>
    );
}
function Operations({
    opened,
    result,
    jobs,
    files,
    batches,
    models,
    model,
    setModel,
    confirmed,
    setConfirmed,
    start,
    call,
    batchAction,
    fileAction,
    deleteIds,
    selectFile,
    deleteFiles,
    busy,
}) {
    if (!opened)
        return (
            <Empty title="No workspace open" detail="Choose a save in Settings and open its workspace first." />
        );
    return (
        <>
            <Heading
                over="REMOTE OPERATIONS"
                title="Batches & files"
                detail="Provider work never starts automatically. Review the model and confirm every batch submission."
            />
            <section className="panel batch-start">
                <div>
                    <small>EXPLICIT SUBMISSION</small>
                    <h2>Start a text-library batch</h2>
                    <p>Sends eligible text through the selected model. Visual references are not included.</p>
                </div>
                <div className="stack">
                    <label>
                        Text model
                        <select value={model} onChange={(e) => setModel(e.target.value)}>
                            {!models.length && <option value="">No models returned</option>}
                            {models.map((x) => (
                                <option key={x.id} value={x.id}>
                                    {x.label}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label className="check confirm">
                        <input
                            type="checkbox"
                            checked={confirmed}
                            onChange={(e) => setConfirmed(e.target.checked)}
                        />
                        I reviewed the model and confirm this batch should be sent.
                    </label>
                    <button className="button primary" onClick={start} disabled={busy || !model || !confirmed}>
                        Confirm and start batch ↗
                    </button>
                </div>
            </section>
            <div className="ops-toolbar">
                <div>
                    <small>REMOTE QUEUE</small>
                    <h2>Track provider work</h2>
                </div>
                <div className="actions">
                    <button className="button outline" onClick={() => void call('batch.list')} disabled={busy}>
                        Refresh batches
                    </button>
                    <button className="button outline" onClick={() => void call('file.list')} disabled={busy}>
                        Refresh files
                    </button>
                </div>
            </div>
            <section className="panel">
                {Array.isArray(result?.data) && ['files', 'batches'].includes(result.kind) && (
                    <div className="remote-page">
                        <h3>Remote {result.kind} for this save</h3>
                        {result.data.length === 0 && <p>No matching records on this page.</p>}
                        {result.data.map((row) => (
                            <p key={row.id}>
                                {row.id} · {row.status || 'Status unavailable'}
                            </p>
                        ))}
                        {result.after && (
                            <button
                                className="button outline"
                                disabled={busy}
                                onClick={() =>
                                    void call(result.kind === 'files' ? 'file.list' : 'batch.list', {
                                        after: result.after,
                                    })
                                }
                            >
                                Next provider page
                            </button>
                        )}
                    </div>
                )}
                {result?.file && (
                    <p role="status">
                        File details · {result.file.role} · {result.file.filename || result.file.id} ·{' '}
                        {result.file.bytes ?? 'Unknown'} bytes · {result.file.status}
                    </p>
                )}
                <small className="list-title">BATCH JOBS · {jobs.length}</small>
                {jobs.length ? (
                    <div className="table-wrap">
                        <table>
                            <thead>
                                <tr>
                                    <th>Batch ID</th>
                                    <th>Status</th>
                                    <th>Model</th>
                                    <th>Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {jobs.map((j) => (
                                    <tr key={j.id}>
                                        <td className="mono">{str(j.id)}</td>
                                        <td>
                                            <span className={'status ' + str(j.status, 'unknown')}>
                                                {str(j.status, 'unknown')}
                                            </span>
                                        </td>
                                        <td>{str(j.model, 'Not reported')}</td>
                                        <td>
                                            <div className="row-actions">
                                                <button
                                                    className="mini"
                                                    onClick={() => batchAction('batch.status', j)}
                                                    disabled={busy}
                                                >
                                                    Status
                                                </button>
                                                <button
                                                    className="mini"
                                                    onClick={() => batchAction('batch.apply', j)}
                                                    disabled={busy || !j.canApply}
                                                >
                                                    Apply
                                                </button>
                                                <button
                                                    className="mini danger"
                                                    onClick={() => batchAction('batch.cancel', j)}
                                                    disabled={busy}
                                                >
                                                    Cancel
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                ) : (
                    <Empty
                        title="No batch jobs loaded"
                        detail={
                            batches
                                ? 'No jobs are currently listed.'
                                : 'Refresh batches to request the server-side queue.'
                        }
                    />
                )}
            </section>
            <section className="panel file-panel">
                <header className="ops-toolbar">
                    <div>
                        <small>REMOTE FILES · {files.length}</small>
                    </div>
                    <button
                        className="button quiet danger"
                        onClick={deleteFiles}
                        disabled={busy || !deleteIds.length}
                    >
                        Delete selected ({deleteIds.length})
                    </button>
                </header>
                {files.length ? (
                    <div className="table-wrap">
                        <table>
                            <thead>
                                <tr>
                                    <th>Select</th>
                                    <th>File ID</th>
                                    <th>Details</th>
                                    <th>Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {files.map((f) => (
                                    <tr key={f.id}>
                                        <td>
                                            <input
                                                type="checkbox"
                                                checked={deleteIds.includes(f.id)}
                                                onChange={(e) => selectFile(f.id, e.target.checked)}
                                                aria-label={'Select file ' + f.id}
                                            />
                                        </td>
                                        <td className="mono">{str(f.id)}</td>
                                        <td>{str(f.status || f.filename || f.purpose, 'Remote file')}</td>
                                        <td>
                                            <div className="row-actions">
                                                <button
                                                    className="mini"
                                                    onClick={() => fileAction('file.info', f)}
                                                    disabled={busy}
                                                >
                                                    Info
                                                </button>
                                                <button
                                                    className="mini"
                                                    onClick={() => fileAction('file.download', f)}
                                                    disabled={busy}
                                                >
                                                    Download
                                                </button>
                                                <button
                                                    className="mini danger"
                                                    onClick={() => fileAction('file.delete', f)}
                                                    disabled={busy}
                                                >
                                                    Delete
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                ) : (
                    <Empty
                        title="No files loaded"
                        detail={
                            batches
                                ? 'No remote files are currently listed.'
                                : 'Refresh files to request the server-side list.'
                        }
                    />
                )}
            </section>
        </>
    );
}
let root = null;
export function mountVoyageManagement(element = document.getElementById('root')) {
    if (!element) throw new Error('Voyage management requires a #root element.');
    if (!root) root = createRoot(element);
    root.render(<App />);
    return root;
}
export function disposeVoyageManagement() {
    root?.unmount();
    root = null;
}
if (typeof document !== 'undefined' && document.getElementById('root')) mountVoyageManagement();
