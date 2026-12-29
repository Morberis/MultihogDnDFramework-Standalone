import { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { configureStore, createSlice } from '@reduxjs/toolkit';

const policies = [['prefer-websocket', 'Prefer WebSocket'], ['verified-only', 'Verified conversations only'], ['http', 'HTTP only']];
const blank = { id: '', name: 'Codex', model: '', effort: '', override: '', revision: 0 };
const state = createSlice({ name: 'codex', initialState: { view: null, draft: blank, accountId: '', busy: false, roles: [], message: '', error: '', attempt: null },
    reducers: {
        patch(s, { payload }) { Object.assign(s, payload); },
        edit(s, { payload }) { Object.assign(s.draft, payload); },
        loaded(s, { payload: { view, action } }) {
            s.view = view;
            const outcome = view.outcome;
            if (!s.accountId) s.accountId = view.accountId || view.accounts[0]?.id || '';
            if (action === 'create') { s.accountId = outcome.accountId;s.autoStart = undefined;s.roles = [];s.draft = blank;s.preset = null; }
            if (action === 'signIn') s.attempt = outcome;
            if (['status', 'cancel'].includes(action) && outcome.status !== 'pending') s.attempt = null;
            if (action === 'profile') {
                s.draft = { ...view.profiles.find(p => p.id === outcome.id) };
                s.roles = [];
            }
            if (action === 'assign') s.roles = [];
            s.message = ({ create: 'Account created. Continue with ChatGPT.', signIn: 'Open the secure sign-in link, then check the result.',
                test: 'OpenAI returned a completed response.', profile: 'Profile saved and verified in MultiHog.', policy: 'Transport saved.',
                start: outcome?.catalogueUnavailable ? 'Listener started, but the model list was unavailable. Check sign-in and refresh models.' : 'Listener started. Choose a model below.', stop: 'Stopped. Automatic startup is off.', models: 'Model catalogue refreshed.',
                disconnect: outcome?.remoteRevocation === 'revoked' ? 'Signed out.' : 'Disconnected locally. Remote revocation could not be confirmed.',
                assign: 'Role assignments saved. Reopen Connections & Models to refresh its list.',
                status: 'Sign-in status · ' + outcome?.status, cancel: 'Sign-in cancelled.' })[action] || '';
        },
    } });
const store = configureStore({ reducer: state.reducer });
const patch = payload => store.dispatch(state.actions.patch(payload));
const edit = payload => store.dispatch(state.actions.edit(payload));
async function run(action, data = {}) {
    const s = store.getState();
    if (s.busy) return;
    patch({ busy: true, error: '', message: '' });
    try {
        const csrf = await fetch('/csrf-token', { cache: 'no-store' });
        if (!csrf.ok) throw Error();
        const token = (await csrf.json()).token;
        if (!token) throw Error();
        const result = await fetch('./v1/control', { method: 'POST', cache: 'no-store',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
            body: JSON.stringify({ action, revision: s.view?.revision, accountId: s.accountId, ...data }) });
        const view = await result.json();
        if (!result.ok) {
            if (['start', 'stop', 'disconnect', 'profile'].includes(action)) {
                const refresh = await fetch('./v1/control', { method: 'POST', cache: 'no-store',
                    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
                    body: JSON.stringify({ action: 'view' }) });
                if (refresh.ok) {
                    const latest = await refresh.json();
                    store.dispatch(state.actions.loaded({ view: latest, action: 'view' }));
                    if (action === 'start' && latest.accountId) patch({ accountId: latest.accountId, roles: [], draft: blank, autoStart: undefined });
                }
            }
            return patch({ error: view.message || 'Refresh the page and check your session.' });
        }
        store.dispatch(state.actions.loaded({ view, action }));
    } catch { patch({ error: 'The connection was interrupted. Refresh to check the result before trying again. Your draft is still here.' }); } finally { patch({ busy: false }); }
}
function Usage({ usage }) {
    const last = usage.last;
    const fields = [['Attempts', usage.attempts], ['Completed', usage.completed], ['With usage', usage.measured],
        ['Input tokens', usage.measured ? usage.input : null], ['Output tokens', usage.measured ? usage.output : null],
        ['Cached input', usage.hasCached ? usage.cached : null], ['Reasoning', usage.hasReasoning ? usage.reasoning : null]];
    return <section><h2>Usage on this server</h2>
        <dl>{fields.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v?.toLocaleString() ?? 'Unavailable'}</dd></div>)}</dl>
        {last && <p>Last request · {last.model} · {last.status} {last.code} · {last.transport || 'Transport unknown'} · {last.elapsedMs} ms · {new Date(last.at).toLocaleString()}</p>}
        {last?.unsupported?.length > 0 && <p>Ignored settings · {last.unsupported.join(', ')}</p>}
        {last && <p>Remaining requests · {last.limits?.remainingRequests ?? 'Unavailable'} of {last.limits?.limitRequests ?? 'unknown'}<br/>Remaining tokens · {last.limits?.remainingTokens ?? 'Unavailable'} of {last.limits?.limitTokens ?? 'unknown'}</p>}
        <small>Local request totals across connector accounts. Limits appear only when reported by the provider. They do not measure your weekly allowance.</small>
    </section>;
}
function Transport({ value, choose, inherit = false }) {
    return <select value={value} onChange={e => choose(e.target.value)}>
        {inherit && <option value="">Use connector default</option>}
        {policies.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select>;
}
async function previewPreset(event, v) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
        if (file.size > 8192) throw Error();
        const draft = JSON.parse(await file.text());
        const { name, model, effort, override, defaultTransport } = draft;
        const match = v.models.find(m => m.id === model);
        const allowed = value => policies.some(([k]) => k === value);
        if (Object.keys(draft).sort().join() !== 'defaultTransport,effort,model,name,override' ||
            typeof name !== 'string' || !name.trim() || name.length > 120 || !match ||
            !(effort === '' || match.supported_reasoning_efforts?.includes(effort)) ||
            !(override === '' || allowed(override)) || !allowed(defaultTransport)) throw Error();
        patch({ preset: { name, model, effort, override, defaultTransport }, error: '' });
    } catch { patch({ preset: null, error: 'Select an exported settings file with a model and effort available to this account.' }); }
}
function Profile({ view: v, draft: d, roles, preset }) {
    const model = v.models.find(m => m.id === d.model);
    const selected = v.profiles.find(p => p.id === d.id);
    const stale = selected && selected.revision !== d.revision;
    const chosen = v.roles.filter(r => roles.includes(r.key));
    function select(record) { patch({ draft: record ? { ...record } : { ...blank }, roles: [] }); }
    const ready = model && (!d.effort || model.supported_reasoning_efforts?.includes(d.effort)) && d.name.trim() && !stale;
    const exportData = { name: d.name, model: d.model, effort: d.effort, override: d.override, defaultTransport: v.policy };
    return <>
        <section><h2>2 · Model and profile</h2>
            <p>Roles assigned the same profile share the model and reasoning effort. Create separate profiles to use different levels on one account.</p>
            <details><summary>Import settings</summary>
                <label>Settings file<input type="file" accept=".json,application/json" onChange={e => previewPreset(e, v)}/></label>
                {preset && <div>
                    <p>{preset.name} · {preset.model} · {preset.effort || 'Model default'} · {preset.override || 'Inherit this server’s transport'}</p>
                    <p>Original default · {preset.defaultTransport}. Applying creates a new draft. Save it separately. Your account, role assignments and connector default stay unchanged.</p>
                    <button onClick={() => patch({ draft: { ...blank, name: preset.name, model: preset.model, effort: preset.effort, override: preset.override }, roles: [], preset: null })}>Apply to new draft</button>
                    <button onClick={() => patch({ preset: null })}>Discard preview</button>
                </div>}
            </details>
            <label>Saved profile<select value={d.id} onChange={e => select(v.profiles.find(p => p.id === e.target.value))}>
                <option value="">Create a profile</option>{v.profiles.map(p => <option key={p.id} value={p.id}>{p.name}{p.changed ? ' · Review changes' : ''}</option>)}
            </select></label>
            {selected?.changed && <p role="alert">The native profile was changed or removed. Replace with current connection can remove transport overrides. Review the connector settings before restoring them.</p>}
            {stale && <div><p>Native revision {selected.revision} replaced your draft’s revision {d.revision}. Your draft is kept.</p>
                <button onClick={() => select(selected)}>Reload saved settings</button>
                <button onClick={() => edit({ revision: selected.revision })}>Keep draft for this revision</button></div>}
            <label>Profile name<input maxLength="120" value={d.name} onChange={e => edit({ name: e.target.value })}/></label>
            <div className="row"><label>Model<select value={d.model} onChange={e => edit({ model: e.target.value, effort: '' })}>
                <option value="">Select model</option>{v.models.map(m => <option key={m.id} value={m.id}>{m.name || m.id}</option>)}
            </select></label><button onClick={() => run('models')}>Refresh models</button></div>
            {model && <p>{model.id} · {model.context_window?.toLocaleString() || 'Unknown'} maximum context (set by the model) · {model.input_modalities?.join(', ') || 'Input types unreported'}</p>}
            <label>Reasoning effort<select value={d.effort} onChange={e => edit({ effort: e.target.value })}>
                <option value="">Model default{model?.default_reasoning_effort ? ' · ' + model.default_reasoning_effort : ''}</option>
                {model?.supported_reasoning_efforts?.map(e => <option key={e}>{e}</option>)}
            </select></label>
            {model && !model.supported_reasoning_efforts?.length && <p>No compatible effort list returned. This profile will use the provider default.</p>}
            <label>Profile transport<Transport inherit value={d.override} choose={override => edit({ override })}/></label>
            <p>Stock MultiHog sends full history. Verified-only uses HTTP when save continuity cannot be established. The subscription route may ignore sampling or output limits in compatibility mode.</p>
            <div className="row"><button className="primary" disabled={!ready} onClick={() => run('profile', { profile: d })}>{selected?.missing ? 'Recreate profile' : selected?.changed ? 'Restore connector profile' : 'Save profile'}</button>
                <a download="codex-preset.json" href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(exportData, null, 2))}>Export settings</a></div>
            <details><summary>Test an OpenAI response</summary><p>This sends only “Reply with OK.” to OpenAI using {model?.id || 'the model you choose'} with default settings. It can consume plan allowance.</p>
                <button disabled={!model} onClick={() => run('test', { model: model.id, confirm: true })}>Send test message</button></details>
        </section>
        {selected && !selected.changed && !stale && <section><h2>3 · Assign roles</h2><p>Use saved profile <strong>{selected.name}</strong> for these roles across games. Existing sampler choices stay unchanged.</p>
            {v.roles.map(r => <label className="choice" key={r.key}><input type="checkbox" checked={roles.includes(r.key)}
                onChange={e => patch({ roles: e.target.checked ? [...roles, r.key] : roles.filter(k => k !== r.key) })}/><span>{r.label}<small>Current · {r.current}</small></span></label>)}
            {chosen.length > 0 && <p>Switch {chosen.map(r => r.label).join(', ')} to {selected.name}.</p>}
            <button disabled={!chosen.length} onClick={() => run('assign', { assignment: { id: d.id, revision: d.revision, roles, globalRevision: v.globalRevision } })}>Apply role changes</button>
        </section>}
    </>;
}
function App() {
    const s = useSyncExternalStore(store.subscribe, store.getState);
    const v = s.view;
    const account = v?.accounts.find(a => a.id === s.accountId);
    const active = v?.accountId && v.accountId === s.accountId;
    return <main><header><div><small>MULTIHOG · CONNECTIONS</small><h1>Codex</h1></div><button disabled={s.busy} onClick={() => run('view')}>Refresh</button></header>
        <div role="status" aria-live="polite">{s.busy ? 'Working…' : s.message || v?.lastAction}</div>
        {s.error && <p role="alert">{s.error}</p>}
        {v && <fieldset disabled={s.busy}>
            <section><h2>1 · Connect ChatGPT</h2>
                {v.providerIssue && <p role="alert">{v.providerIssue}</p>}
                <p>Provider · {v.providerReady ? 'Installed' : 'Setup required'} &nbsp; Listener · {v.accountId ? 'Running' : 'Stopped'}</p>
                {!v.providerReady && <p>Use the connector installer on the Windows server. Choose the authorized provider directory and the MultiHog installation, then restart the server.</p>}
                {v.providerReady && <>
                    <p>Signing in opens OpenAI. Starting the connector checks the account’s models. Playing with a Codex profile sends game context to OpenAI and uses your plan.</p>
                    <label>Account<select disabled={!!s.attempt} value={s.accountId} onChange={e => patch({ accountId: e.target.value, draft: blank, roles: [], preset: null, autoStart: undefined })}>
                        {!v.accounts.length && <option value="">No account yet</option>}
                        {v.accounts.map((a, i) => <option key={a.id} value={a.id}>{i + 1} · {a.label} · {a.status}</option>)}
                    </select></label>
                    <div className="row"><button disabled={!!s.attempt} onClick={() => run('create')}>Add account</button>
                        <button disabled={!account || !!s.attempt} onClick={() => run('signIn')}>Continue with ChatGPT</button></div>
                    {s.attempt && <div><a href={s.attempt.authorizationUrl} target="_blank" rel="noopener noreferrer">Open OpenAI sign-in</a>
                        <button onClick={() => run('status', { attemptId: s.attempt.attemptId })}>Check sign-in</button><button onClick={() => run('cancel', { attemptId: s.attempt.attemptId })}>Cancel sign-in</button></div>}
                    <label className="choice"><input type="checkbox" checked={s.autoStart ?? v.startAccount === s.accountId} onChange={e => patch({ autoStart: e.target.checked })}/>Start this account when MultiHog starts</label>
                    <div className="row"><button className="primary" disabled={!account} onClick={() => run('start', { autoStart: s.autoStart ?? v.startAccount === s.accountId })}>{active ? 'Apply startup setting' : v.accountId ? 'Switch account' : 'Start connector'}</button>
                        {active && <button onClick={() => run('stop')}>Stop connector</button>}
                        <button disabled={!account} onClick={() => { if (confirm('Sign out ' + account.label + ' and disconnect its saved profiles?')) run('disconnect', { confirm: true }); }}>Sign out</button></div>
                </>}
            </section>
            {v.hostIssue && <p role="alert">{v.hostIssue}</p>}
            {active && !v.hostIssue && <Profile view={v} draft={s.draft} roles={s.roles} preset={s.preset}/>}
            <section><h2>Transport</h2><label>Connector default<Transport value={s.policy || v.policy} choose={policy => patch({ policy })}/></label>
                <p>Prefer WebSocket starts a fresh socket for ordinary requests. HTTP fallback is only available before submission. Requests with uncertain outcomes are never retried automatically.</p>
                <button disabled={!s.policy || s.policy === v.policy} onClick={() => run('policy', { policy: s.policy })}>Save transport</button></section>
            <Usage usage={v.usage}/>
        </fieldset>}
    </main>;
}
createRoot(document.getElementById('root')).render(<App/>);
run('view');
