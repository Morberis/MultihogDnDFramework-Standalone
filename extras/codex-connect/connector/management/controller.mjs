import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assignRoles, fault, inspectProfiles, policies, planProfile, saveProfile } from './profiles.mjs';

export async function loadState(root) {
    const path = join(root, 'codex-connect', 'settings.json');
    try {
        const value = JSON.parse(await readFile(path, 'utf8'));
        if (value.schema !== 1 || !Number.isSafeInteger(value.revision) || !policies.includes(value.policy)
            || !Array.isArray(value.records)) throw fault('Unsupported local settings. Restore the last compatible release.', 503);
        return value;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return { schema: 1, revision: 0, policy: 'prefer-websocket', records: [], startAccount: null };
    }
}
async function store(root, file, value) {
    const dir = join(root, 'codex-connect');
    await mkdir(dir, { recursive: true });
    const temp = join(dir, randomUUID() + '.tmp');
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temp, join(dir, file));
}
// Only expose overrides which survive native provider dispatch and the Responses listener.
const nativeEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const emptyUsage = () => ({ attempts: 0, completed: 0, measured: 0, input: 0, output: 0, cached: 0, reasoning: 0 });
export function recordUsage(totals, item) {
    totals.attempts++;
    if (item.status === 'completed') totals.completed++;
    const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
    const usage = item.usage;
    if (count(usage?.input_tokens) !== null && count(usage?.output_tokens) !== null) {
        totals.measured++;
        totals.input += usage.input_tokens;
        totals.output += usage.output_tokens;
        totals.cached += count(usage.input_tokens_details?.cached_tokens) || 0;
        totals.reasoning += count(usage.output_tokens_details?.reasoning_tokens) || 0;
        if (count(usage.input_tokens_details?.cached_tokens) !== null) totals.hasCached = true;
        if (count(usage.output_tokens_details?.reasoning_tokens) !== null) totals.hasReasoning = true;
    }
    const limits = {};
    for (const key of ['limitRequests', 'remainingRequests', 'limitTokens', 'remainingTokens']) {
        if (count(item.limits?.[key]) !== null) limits[key] = item.limits[key];
    }
    totals.last = { at: new Date().toISOString(), elapsedMs: count(item.elapsedMs), model: item.model,
        status: item.status, transport: item.transport, code: item.code, limits, unsupported: item.unsupported || [] };
}

export async function manager({ root, makeRuntime, native, request: send = fetch }) {
    let prefs = await loadState(root);
    let connection = null, models = [], runtime, providerIssue, lastAction;
    let totals;
    try { totals = JSON.parse(await readFile(join(root, 'codex-connect', 'usage.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; totals = emptyUsage(); }
    let written = Promise.resolve();
    const telemetry = item => {
        recordUsage(totals, item);
        const snapshot = structuredClone(totals);
        written = written.then(() => store(root, 'usage.json', snapshot)).catch(() => { lastAction = 'Usage could not be saved. Check folder permissions.'; });
    };
    try { runtime = await makeRuntime({ onTelemetry: telemetry, transportPolicy: () => prefs.policy }); } catch { providerIssue = 'Local provider unavailable. Run the Windows installer with the authorized provider folder, verify the package and restart MultiHog.'; }
    async function snapshot(req) {
        const base = { revision: prefs.revision, policy: prefs.policy, startAccount: prefs.startAccount, usage: totals,
            providerReady: !!runtime, providerIssue, accountId: connection?.accountId || null,
            models, profiles: [], roles: [], accounts: [], lastAction };
        if (!runtime) return base;
        try { base.accounts = (await runtime.listAccounts(req)).accounts.map(({ id, label, status }) => ({ id, label, status })); } catch { base.providerIssue = 'Could not open the Windows account store. Close any other launcher using this store and refresh.'; }
        if (connection) {
            try { Object.assign(base, inspectProfiles(await native(req), connection, prefs.records)); } catch { base.hostIssue = 'Native profile access is unavailable. Check MultiHog startup and compatibility.'; }
        }
        return base;
    }
    async function save(changes) {
        const next = { ...prefs, ...changes, revision: prefs.revision + 1 };
        await store(root, 'settings.json', next);
        prefs = next;
    }
    async function start(req, id) {
        try {
            const launch = await (connection ? runtime.switchAccount(req, id) : runtime.start(req, id));
            if (!launch?.bearerToken || launch.accountId !== id || launch.status !== 'started') throw fault('Listener unavailable. Sign in or check the local port.', 503);
            connection = launch;
            models = [];
        } catch (error) {
            await reconcile(req);
            throw error;
        }
    }
    async function reconcile(req) {
        if (connection && await runtime.activeAccountId(req) !== connection.accountId) {
            connection = null;
            models = [];
        }
    }
    async function refreshModels(req) {
        const result = await runtime.listModels(req, connection.accountId);
        if (!connection || result.accountId !== connection.accountId || !Array.isArray(result.models)) throw fault('Refresh the models for the connected account.', 409);
        models = result.models.map(({ id, name, supported_reasoning_efforts, default_reasoning_effort, input_modalities, context_window }) =>
            ({ id, name, input_modalities, context_window,
                default_reasoning_effort: nativeEfforts.has(default_reasoning_effort) ? default_reasoning_effort : undefined,
                supported_reasoning_efforts: supported_reasoning_efforts?.filter(value => nativeEfforts.has(value)) }));
    }
    async function action(req, input) {
        if (input.action === 'view') return snapshot(req);
        if (input.revision !== prefs.revision) throw fault('Settings changed. Refresh to review your draft.', 409);
        const id = input.accountId;
        const selected = () => { if (!connection || connection.accountId !== id) throw fault('Start this account and refresh the page.', 409); };
        let outcome;
        if (input.action === 'policy') {
            if (!policies.includes(input.policy)) throw fault('Choose a supported transport.');
            await save({ policy: input.policy });
        } else {
            if (!runtime) throw fault(providerIssue, 503);
            switch (input.action) {
                case 'create': {
                    const account = await runtime.createAccount(req);
                    outcome = { accountId: account.accountId, status: account.status };
                    break;
                }
                case 'signIn': {
                    const attempt = await runtime.beginSignIn(req, id);
                    const url = new URL(attempt.authorizationUrl);
                    if (url.origin !== 'https://auth.openai.com' || url.username || url.password) throw fault('The authorization address was not recognized.', 502);
                    outcome = { attemptId: attempt.attemptId, authorizationUrl: url.href, status: attempt.status };
                    break;
                }
                case 'status':
                case 'cancel': {
                    const attempt = input.action === 'status' ? await runtime.readSignInStatus(req, id, input.attemptId)
                        : await runtime.cancelSignIn(req, id, input.attemptId);
                    outcome = { status: attempt.status };
                    break;
                }
                case 'start':
                    await start(req, id);
                    await save({ startAccount: input.autoStart === true ? id : null });
                    try { await refreshModels(req); } catch { outcome = { catalogueUnavailable: true }; }
                    break;
                case 'models':
                    selected();
                    await refreshModels(req);
                    break;
                case 'stop':
                    selected();
                    await runtime.stop(req);
                    connection = null;
                    models = [];
                    await save({ startAccount: null });
                    break;
                case 'disconnect': {
                    if (input.confirm !== true) throw fault('Confirm sign-out for this account.');
                    let receipt;
                    try { receipt = await runtime.disconnect(req, id); } catch (error) { await reconcile(req); throw error; }
                    if (connection?.accountId === id) { connection = null;models = []; }
                    if (prefs.startAccount === id) await save({ startAccount: null });
                    outcome = { status: receipt.status, remoteRevocation: receipt.remoteRevocation };
                    break;
                }
                case 'profile': {
                    selected();
                    const target = await native(req);
                    const intended = planProfile(target, connection, models, input.profile, prefs.records);
                    // Record a stable ID first. A failed native write stays visibly missing or
                    // changed. A committed write is discoverable even if the reply is lost.
                    await save({ records: [...prefs.records.filter(r => r.id !== intended.id), intended] });
                    const record = saveProfile(target, connection, models, { ...input.profile, id: intended.id }, prefs.records);
                    outcome = { id: record.id };
                    break;
                }
                case 'assign':
                    selected();
                    assignRoles(await native(req), connection, prefs.records, input.assignment);
                    break;
                case 'test': {
                    selected();
                    if (input.confirm !== true || !models.some(m => m.id === input.model)) throw fault('Confirm the model and test message first.');
                    const res = await send(new URL('/v1/responses', connection.baseUrl), { method: 'POST', redirect: 'error',
                        headers: { Authorization: 'Bearer ' + connection.bearerToken, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ model: input.model, store: false, stream: false, input: [{ role: 'user', content: 'Reply with OK.' }] }),
                        signal: AbortSignal.timeout(60000) });
                    const reply = await res.json();
                    if (!res.ok || reply.status !== 'completed') {
                        const hint = res.status === 429 ? 'Check the plan allowance.' : res.status === 401 ? 'Reconnect the account.' : 'Check the selected model and connection.';
                        throw fault('The test did not complete. ' + hint + ' Check the outcome before resending.', 502);
                    }
                    outcome = { status: 'completed' };
                    break;
                }
                default: throw fault('Unknown connector action.');
            }
        }
        lastAction = undefined;
        return { ...await snapshot(req), outcome };
    }
    let queued = Promise.resolve();
    return {
        async resume(req) {
            if (prefs.startAccount && runtime) {
                try { await start(req, prefs.startAccount); } catch { lastAction = 'Automatic start failed. Check sign-in and the local port, then start manually.'; }
            }
        },
        handle(req, input) {
            const result = queued.then(() => action(req, input));
            queued = result.catch(() => {});
            return result;
        },
        async close() { await queued;await runtime?.close();await written; },
    };
}
