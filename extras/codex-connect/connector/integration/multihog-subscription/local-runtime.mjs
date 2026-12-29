import { randomBytes, randomUUID as nodeRandomUUID } from 'node:crypto';
import { realpath as nodeRealpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
    LOCAL_RUNTIME_PREREQUISITE_MESSAGE,
    validatePeerDirectory,
    validateProviderDirectory,
} from './provider-install.mjs';
import { validateAuthorizationUrl } from './launch.mjs';

const ACCOUNT_ID_PATTERN = /^acct_[a-f0-9]{32}$/;
const LOCAL_SECRET_PATTERN = /^[A-Za-z0-9._~-]{32,256}$/;
export { LOCAL_RUNTIME_PREREQUISITE_MESSAGE };

function fail(message, code = 'local_runtime_unavailable') {
    throw Object.assign(new Error(message), { code });
}

function requireAccountId(accountId) {
    if (typeof accountId !== 'string' || !ACCOUNT_ID_PATTERN.test(accountId)) {
        fail('Select an account from this signed-in user’s local account list.', 'account_missing');
    }
}

function validateSettings(settings) {
    if (!settings || !Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535
        || typeof settings.bearerToken !== 'string' || !LOCAL_SECRET_PATTERN.test(settings.bearerToken)
        || typeof settings.replayKey !== 'string' || !LOCAL_SECRET_PATTERN.test(settings.replayKey)
        || settings.bearerToken === settings.replayKey) {
        fail('The protected local listener settings are invalid. Keep the saved profile unchanged and repair the protected settings before starting.', 'settings_invalid');
    }
    return Object.freeze({ port: settings.port, bearerToken: settings.bearerToken, replayKey: settings.replayKey });
}

function accountResult(entry) {
    return Object.freeze({ id: entry.id, label: entry.label, status: entry.status });
}

async function chooseUnusedLoopbackPort() {
    const server = createServer();
    await new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolveListen);
    });
    const port = server.address().port;
    await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
    return port;
}

async function loadDefaultRuntime(providerRoot, peerRoot) {
    const runtimeRoot = dirname(dirname(providerRoot));
    const hostPath = resolve(runtimeRoot, 'index.mjs');
    const storePath = resolve(providerRoot, 'src', 'store.mjs');
    const [host, store] = await Promise.all([
        import(pathToFileURL(hostPath).href),
        import(pathToFileURL(storePath).href),
    ]);
    if (typeof host.createSubscriptionUserContext !== 'function'
        || typeof host.startSubscriptionResponsesListener !== 'function'
        || typeof store.storeIdentity !== 'function') {
        fail('The installed local subscription runtime is incomplete. Reinstall the approved package set.', 'runtime_invalid');
    }
    return Object.freeze({
        storeIdentity: store.storeIdentity,
        createUserContext: host.createSubscriptionUserContext,
        startSubscriptionResponsesListener: host.startSubscriptionResponsesListener,
    });
}

function authenticatedUser(request) {
    const user = request?.user;
    const handle = user?.profile?.handle;
    const root = user?.directories?.root;
    if (typeof handle !== 'string' || handle.length < 1 || handle.length > 256
        || /[\u0000-\u001f\u007f]/.test(handle)
        || typeof root !== 'string' || root.length < 1 || root.length > 4096) {
        fail('The authenticated MultiHog user context is unavailable.', 'owner_context_unavailable');
    }
    return { handle, root };
}

/**
 * Build the account lifecycle used by the authenticated local management plugin.
 * Provider files are fully verified before the installed host imports them.
 */
export async function createLocalSubscriptionRuntime({
    providerRoot,
    peerRoot = providerRoot ? resolve(providerRoot, '..', 'ws') : undefined,
    runtimeSettingsStore,
    onTelemetry,
    transportPolicy,
    dependencies = {},
} = {}) {
    if (typeof runtimeSettingsStore?.load !== 'function' || typeof runtimeSettingsStore?.save !== 'function') {
        throw new TypeError('The protected per-owner, per-account runtime settings store is required.');
    }
    if (typeof providerRoot !== 'string' || providerRoot.length === 0) {
        fail(LOCAL_RUNTIME_PREREQUISITE_MESSAGE, 'provider_unavailable');
    }
    if ((dependencies.platform ?? process.platform) !== 'win32') {
        fail('The local subscription account store is available only on Windows.', 'platform_unavailable');
    }

    const realpath = dependencies.realpath ?? nodeRealpath;
    const canonicalProviderRoot = await realpath(providerRoot).catch(() => {
        fail(LOCAL_RUNTIME_PREREQUISITE_MESSAGE, 'provider_unavailable');
    });
    const canonicalPeerRoot = await realpath(peerRoot).catch(() => {
        fail(LOCAL_RUNTIME_PREREQUISITE_MESSAGE, 'provider_unavailable');
    });
    let modules;
    try {
        await (dependencies.validateProviderDirectory ?? validateProviderDirectory)(canonicalProviderRoot);
        await (dependencies.validatePeerDirectory ?? validatePeerDirectory)(canonicalPeerRoot);
        modules = dependencies.loadRuntime
            ? await dependencies.loadRuntime(canonicalProviderRoot, canonicalPeerRoot)
            : await loadDefaultRuntime(canonicalProviderRoot, canonicalPeerRoot);
    } catch {
        fail(LOCAL_RUNTIME_PREREQUISITE_MESSAGE, 'provider_unavailable');
    }
    for (const name of ['storeIdentity', 'createUserContext', 'startSubscriptionResponsesListener']) {
        if (typeof modules?.[name] !== 'function') fail('The installed local subscription runtime is incomplete.', 'runtime_invalid');
    }

    const choosePort = dependencies.chooseUnusedPort ?? chooseUnusedLoopbackPort;
    const makeRandomBytes = dependencies.randomBytes ?? randomBytes;
    const makeUUID = dependencies.randomUUID ?? nodeRandomUUID;
    const contexts = new Map();
    const attempts = new Map();
    let active;
    let runtimeOwnerKey;
    let serial = Promise.resolve();
    let closed = false;

    function serialize(operation) {
        const pending = serial.then(operation);
        serial = pending.catch(() => {});
        return pending;
    }

    async function getOwner(request) {
        const { handle, root } = authenticatedUser(request);
        const canonicalRoot = await realpath(root);
        const ownerKey = modules.storeIdentity(canonicalRoot, handle);
        if (typeof ownerKey !== 'string' || !/^[a-f0-9]{64}$/.test(ownerKey)) {
            fail('The authenticated MultiHog user identity is invalid.', 'owner_context_unavailable');
        }
        if (runtimeOwnerKey && runtimeOwnerKey !== ownerKey) {
            fail('This local subscription runtime belongs to a different authenticated MultiHog user.', 'owner_mismatch');
        }
        runtimeOwnerKey ??= ownerKey;
        return Object.freeze({ ownerKey, handle, canonicalRoot });
    }

    async function getContext(owner) {
        if (closed) fail('The local subscription runtime is stopped.', 'runtime_stopped');
        let pending = contexts.get(owner.ownerKey);
        if (!pending) {
            pending = Promise.resolve().then(() => modules.createUserContext(owner.ownerKey));
            contexts.set(owner.ownerKey, pending);
            pending.catch(() => { if (contexts.get(owner.ownerKey) === pending) contexts.delete(owner.ownerKey); });
        }
        const context = await pending;
        if (!context?.accounts || typeof context.accounts.close !== 'function'
            || !context.store || typeof context.store.close !== 'function') {
            fail('The protected account context is unavailable.', 'account_store_unavailable');
        }
        return context;
    }

    async function getAccountContext(request, accountId) {
        requireAccountId(accountId);
        const owner = await getOwner(request);
        const context = await getContext(owner);
        const entries = await context.accounts.list();
        if (!Array.isArray(entries) || !entries.every(entry => typeof entry?.id === 'string' && ACCOUNT_ID_PATTERN.test(entry.id))) {
            fail('The protected account list is invalid.', 'account_store_unavailable');
        }
        const entry = entries.find(row => row.id === accountId);
        if (!entry) fail('The selected account is not in this signed-in user’s local account list.', 'account_missing');
        return { owner, context, entries, entry };
    }

    async function listAccounts(request) {
        const owner = await getOwner(request);
        const context = await getContext(owner);
        const entries = await context.accounts.list();
        if (!Array.isArray(entries) || !entries.every(entry => typeof entry?.id === 'string' && ACCOUNT_ID_PATTERN.test(entry.id))) {
            fail('The protected account list is invalid.', 'account_store_unavailable');
        }
        return Object.freeze({ status: 'ready', accounts: Object.freeze(entries.map(accountResult)) });
    }

    async function createAccount(request) {
        const owner = await getOwner(request);
        const context = await getContext(owner);
        const entry = await context.accounts.add('ChatGPT subscription');
        if (!entry || !ACCOUNT_ID_PATTERN.test(entry.id)) fail('The local account could not be created.', 'account_store_unavailable');
        return Object.freeze({ status: 'created', accountId: entry.id, label: entry.label });
    }

    async function beginSignIn(request, accountId) {
        const { owner, context, entry } = await getAccountContext(request, accountId);
        if (typeof context.accounts.signIn !== 'function') fail('The protected account store does not support sign-in.', 'runtime_invalid');
        const attempt = await context.accounts.signIn(accountId);
        if (typeof attempt?.attempt_id !== 'string' || attempt.attempt_id.length < 1) {
            fail('The account sign-in attempt could not be started.', 'sign_in_failed');
        }
        let authorizationUrl;
        try { authorizationUrl = validateAuthorizationUrl(attempt.authorization_url); } catch { fail('Sign-in returned an unsupported authorization page. No page was opened.', 'authorization_url_invalid'); }
        const attemptId = makeUUID();
        attempts.set(attemptId, { ownerKey: owner.ownerKey, accountId: entry.id, providerAttemptId: attempt.attempt_id });
        return Object.freeze({ status: 'pending', accountId, attemptId, authorizationUrl });
    }

    async function readSignInStatus(request, accountId, attemptId) {
        const { owner, context, entry } = await getAccountContext(request, accountId);
        const attempt = attempts.get(attemptId);
        if (!attempt || attempt.ownerKey !== owner.ownerKey || attempt.accountId !== accountId) {
            fail('The sign-in attempt is unavailable for this account.', 'sign_in_attempt_missing');
        }
        const status = await context.accounts.attemptStatus(accountId, attempt.providerAttemptId);
        const current = await context.accounts.list();
        const currentEntry = current.find(row => row.id === accountId);
        const state = String(status?.status ?? '').toLowerCase();
        if (state === 'connected' && currentEntry?.status === 'connected') {
            attempts.delete(attemptId);
            return Object.freeze({ status: 'connected', accountId: entry.id });
        }
        if (state === 'pending') return Object.freeze({ status: 'pending', accountId: entry.id });
        attempts.delete(attemptId);
        if (state === 'denied') return Object.freeze({ status: 'denied', accountId: entry.id });
        if (state === 'expired') return Object.freeze({ status: 'expired', accountId: entry.id });
        return Object.freeze({ status: 'failed', accountId: entry.id });
    }

    async function cancelSignIn(request, accountId, attemptId) {
        const { owner, context } = await getAccountContext(request, accountId);
        const attempt = attempts.get(attemptId);
        if (!attempt || attempt.ownerKey !== owner.ownerKey || attempt.accountId !== accountId) {
            fail('The sign-in attempt is unavailable for this account.', 'sign_in_attempt_missing');
        }
        await context.accounts.cancelSignIn(accountId, attempt.providerAttemptId);
        attempts.delete(attemptId);
        return Object.freeze({ status: 'cancelled', accountId });
    }

    async function closeActive() {
        const current = active;
        if (!current) return;
        await current.listener.close();
        if (active === current) active = undefined;
    }

    async function startFor(request, accountId) {
        return serialize(async () => {
            const { owner, context, entry } = await getAccountContext(request, accountId);
            if (entry.status !== 'connected') fail('The selected account must be connected before serving.', 'account_not_connected');
            if (active?.ownerKey === owner.ownerKey && active.accountId === accountId) {
                return Object.freeze({ status: 'started', accountId, baseUrl: active.baseUrl, bearerToken: active.settings.bearerToken });
            }
            await closeActive();
            let settings = await runtimeSettingsStore.load(owner.ownerKey, accountId);
            let isNew = settings == null;
            if (isNew) {
                const port = await choosePort();
                if (!Number.isInteger(port) || port < 1 || port > 65535) fail('An unused loopback port could not be selected.', 'port_unavailable');
                const bearerToken = makeRandomBytes(32).toString('base64url');
                const replayKey = makeRandomBytes(32).toString('base64url');
                settings = validateSettings({ port, bearerToken, replayKey });
            } else settings = validateSettings(settings);
            const configuration = {
                port: settings.port,
                user: owner.handle,
                accountId,
                key: settings.bearerToken,
                replayKey: settings.replayKey,
            };
            const listener = await modules.startSubscriptionResponsesListener(configuration, context, {
                onTelemetry,
                transportPolicy,
            });
            if (!listener || typeof listener.close !== 'function') {
                fail('The local inference listener did not start correctly.', 'listener_start_failed');
            }
            const baseUrl = 'http://127.0.0.1:' + settings.port + '/v1';
            const started = { ownerKey: owner.ownerKey, accountId, context, listener, settings, baseUrl };
            active = started;
            if (isNew) {
                try {
                    await runtimeSettingsStore.save(owner.ownerKey, accountId, settings);
                } catch (error) {
                    try { await closeActive(); } catch (closeError) {
                        throw new AggregateError([error, closeError], 'The listener started but protected settings could not be saved and shutdown was incomplete.');
                    }
                    throw error;
                }
            }
            return Object.freeze({ status: 'started', accountId, baseUrl, bearerToken: settings.bearerToken });
        });
    }

    async function listModels(request, accountId) {
        const { context, entry } = await getAccountContext(request, accountId);
        if (entry.status !== 'connected') fail('The selected account must be connected before listing models.', 'account_not_connected');
        const models = await context.accounts.models(entry.id, undefined, { fresh: true });
        if (!Array.isArray(models)) fail('The account model catalog is unavailable.', 'model_catalog_unavailable');
        return Object.freeze({ status: 'ready', accountId: entry.id, models });
    }

    async function stop(request) {
        const owner = await getOwner(request);
        return serialize(async () => {
            if (active?.ownerKey === owner.ownerKey) await closeActive();
            return Object.freeze({ status: 'stopped' });
        });
    }

    async function disconnect(request, accountId) {
        return serialize(async () => {
            const { owner, context, entry } = await getAccountContext(request, accountId);
            if (active?.ownerKey === owner.ownerKey && active.accountId === accountId) await closeActive();
            const result = await context.accounts.signOut(entry.id);
            if (result?.status !== 'disconnected') fail('The local account was not disconnected.', 'disconnect_failed');
            const revocation = result.remote_revocation === 'revoked' ? 'revoked'
                : result.remote_revocation === 'not_applicable' ? 'not_applicable' : 'unknown';
            return Object.freeze({ status: 'disconnected', accountId, remoteRevocation: revocation });
        });
    }

    async function close() {
        return serialize(async () => {
            if (closed) return;
            await closeActive();
            const pendingContexts = await Promise.allSettled([...contexts.values()]);
            const failures = [];
            for (const result of pendingContexts) {
                if (result.status === 'rejected') { failures.push(result.reason); continue; }
                try { await result.value.accounts.close(); } catch (error) { failures.push(error); }
                try { await result.value.store.close(); } catch (error) { failures.push(error); }
            }
            if (failures.length) fail('The local subscription runtime did not shut down cleanly.', 'runtime_close_failed');
            contexts.clear();
            closed = true;
        });
    }

    return Object.freeze({
        listAccounts,
        createAccount,
        beginSignIn,
        readSignInStatus,
        cancelSignIn,
        async activeAccountId(request) {
            const owner = await getOwner(request);
            return active?.ownerKey === owner.ownerKey ? active.accountId : null;
        },
        start: startFor,
        switchAccount: startFor,
        listModels,
        stop,
        disconnect,
        close,
    });
}
