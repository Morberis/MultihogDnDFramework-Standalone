import { spawn } from 'node:child_process';
import { realpath as nodeRealpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

import { fileURLToPath } from 'node:url';
import { LOCAL_RUNTIME_PREREQUISITE_MESSAGE } from './provider-install.mjs';

const ACCOUNT_ID_PATTERN = /^acct_[a-f0-9]{32}$/;
const LOCAL_SECRET_PATTERN = /^[A-Za-z0-9._~-]{32,256}$/;
const AUTHORIZATION_HOST = 'auth.openai.com';
const AUTHORIZATION_PATH = '/api/accounts/authorize';
const NEW_ACCOUNT_LABEL = 'STCS MultiHog adapter';

class LauncherCancelledError extends Error {
    constructor() {
        super('The launcher was cancelled.');
        this.name = 'LauncherCancelledError';
    }
}

function requireValue(value, message) {
    if (!value) throw new Error(message);
    return value;
}

function safeStatus(value) {
    return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/i.test(value)
        ? value.toLowerCase()
        : 'unknown';
}

function readStoreSettings(env) {
    const dataRoot = requireValue(env.STCS_MULTIHOG_DATA_ROOT, 'The data root is not configured.');
    const user = requireValue(env.STCS_MULTIHOG_USER, 'The STCS user is not configured.');
    if (user.length > 256 || /[\u0000-\u001f\u007f]/.test(user)) {
        throw new Error('The STCS user setting is invalid.');
    }
    return { dataRoot, user };
}

function readServeSettings(env) {
    const { dataRoot, user } = readStoreSettings(env);
    const portValue = requireValue(env.STCS_MULTIHOG_PORT, 'The listener port is not configured.');
    if (!/^\d{1,5}$/.test(portValue)) throw new Error('The listener port is invalid.');
    const port = Number(portValue);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('The listener port is invalid.');
    }
    const accountId = requireValue(env.STCS_MULTIHOG_ACCOUNT, 'The account ID is not configured.');
    if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new Error('The account ID is invalid.');
    const key = requireValue(env.STCS_MULTIHOG_KEY, 'The local bearer credential is not configured.');
    const replayKey = requireValue(env.STCS_MULTIHOG_REPLAY_KEY, 'The replay authentication key is not configured.');
    if (!LOCAL_SECRET_PATTERN.test(key) || !LOCAL_SECRET_PATTERN.test(replayKey)) {
        throw new Error('The local listener credentials are invalid.');
    }
    if (key === replayKey) throw new Error('The local listener credentials must be distinct.');
    return { dataRoot, user, port, accountId, key, replayKey };
}

export function validateAuthorizationUrl(value) {
    if (typeof value !== 'string' || value.length > 8192 || /[\r\n]/.test(value)) {
        throw new Error('Sign-in returned an unsupported authorization URL.');
    }
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error('Sign-in returned an unsupported authorization URL.');
    }
    if (url.protocol !== 'https:'
        || url.hostname !== AUTHORIZATION_HOST
        || url.pathname !== AUTHORIZATION_PATH
        || (url.port && url.port !== '443')
        || url.username
        || url.password
        || url.hash) {
        throw new Error('Sign-in returned an unsupported authorization URL.');
    }
    return value;
}

export async function openAuthorizationUrlInDefaultBrowser(value, { spawnProcess = spawn } = {}) {
    const url = validateAuthorizationUrl(value);
    if (process.platform !== 'win32') throw new Error('The default Windows browser is unavailable.');
    const script = '$ErrorActionPreference = \'Stop\'; $raw = [Console]::In.ReadLine(); if ([string]::IsNullOrEmpty($raw)) { exit 2 }; $uri = [Uri]::new($raw); if ($uri.Scheme -cne \'https\' -or $uri.DnsSafeHost -cne \'auth.openai.com\' -or $uri.AbsolutePath -cne \'/api/accounts/authorize\' -or $uri.Port -ne 443 -or -not [string]::IsNullOrEmpty($uri.UserInfo) -or -not [string]::IsNullOrEmpty($uri.Fragment)) { exit 3 }; Start-Process -FilePath $raw | Out-Null';
    const child = spawnProcess('powershell.exe', [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        script,
    ], {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'ignore'],
    });
    const result = new Promise((resolveResult, rejectResult) => {
        let settled = false;
        const finish = (callback, value) => {
            if (settled) return;
            settled = true;
            callback(value);
        };
        child.once('error', () => finish(rejectResult, new Error('The default browser could not be opened.')));
        child.once('exit', code => code === 0
            ? finish(resolveResult)
            : finish(rejectResult, new Error('The default browser could not be opened.')));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(url + '\n');
    await result;
}

async function readAccounts(accounts) {
    if (!accounts || typeof accounts.list !== 'function') {
        throw new Error('The protected account store is unavailable.');
    }
    const entries = await accounts.list();
    if (!Array.isArray(entries)
        || entries.some(entry => !entry || typeof entry.id !== 'string' || !ACCOUNT_ID_PATTERN.test(entry.id))) {
        throw new Error('The protected account list is invalid.');
    }
    return entries;
}

function findAccount(entries, accountId) {
    return entries.find(entry => entry.id === accountId);
}

async function closeContext(context) {
    let failed = false;
    try {
        await context.accounts.close();
    } catch {
        failed = true;
    }
    try {
        await context.store.close();
    } catch {
        failed = true;
    }
    if (failed) throw new Error('The protected account context did not close cleanly.');
}

async function closeContextAfterFailure(context) {
    try {
        await closeContext(context);
    } catch {
        // Keep the operation failure as the actionable result.
    }
}

function requireContext(context) {
    if (!context?.accounts || typeof context.accounts.close !== 'function'
        || typeof context.accounts.list !== 'function'
        || !context.store || typeof context.store.close !== 'function') {
        throw new Error('The protected account context is unavailable.');
    }
}

export function createMultiHogLauncher({
    realpath = nodeRealpath,
    storeIdentity,
    createUserContext,
    startSubscriptionResponsesListener,
    openAuthorizationUrl = openAuthorizationUrlInDefaultBrowser,
    onTelemetry,
    transportPolicy,

} = {}) {
    for (const [name, dependency] of Object.entries({
        realpath,
        storeIdentity,
        createUserContext,
        startSubscriptionResponsesListener,
        openAuthorizationUrl,
    })) {
        if (typeof dependency !== 'function') throw new TypeError('The launcher dependency ' + name + ' is required.');
    }

    async function openContext(env) {
        const { dataRoot, user } = readStoreSettings(env);
        const canonicalRoot = await realpath(dataRoot);
        if (typeof canonicalRoot !== 'string' || canonicalRoot.length === 0) {
            throw new Error('The configured data root is unavailable.');
        }
        const identity = storeIdentity(canonicalRoot, user);
        if (typeof identity !== 'string' || identity.length === 0) {
            throw new Error('The account store identity is invalid.');
        }
        const context = await createUserContext(identity);
        requireContext(context);
        return context;
    }

    async function setup({ env = process.env, ask, write = () => {}, signal } = {}) {
        if (typeof ask !== 'function') throw new TypeError('Setup requires an interactive prompt.');
        const context = await openContext(env);
        let operationFailed = false;
        try {
            if (signal?.aborted) throw new LauncherCancelledError();
            const entries = await readAccounts(context.accounts);
            for (const entry of entries) {
                write('Account ' + entry.id + ' [' + safeStatus(entry.status) + ']');
            }
            if (entries.length === 0) write('No local subscription accounts are configured.');
            const choice = String(await ask('Enter an account ID or type CREATE: ')).trim();
            let account;
            if (choice.toUpperCase() === 'CREATE') {
                const approval = String(await ask('Type ADD to create a local adapter account: ')).trim();
                if (approval.toUpperCase() !== 'ADD') {
                    write('Account setup was cancelled.');
                    return { status: 'cancelled' };
                }
                if (typeof context.accounts.add !== 'function') {
                    throw new Error('The protected account store cannot add an account.');
                }
                account = await context.accounts.add(NEW_ACCOUNT_LABEL);
            } else {
                account = findAccount(entries, choice);
            }
            if (!account || !ACCOUNT_ID_PATTERN.test(account.id)) {
                throw new Error('Select an account from the displayed local account list.');
            }
            if (safeStatus(account.status) === 'connected') {
                write('Selected account ' + account.id + ' is connected.');
                return { status: 'ready', accountId: account.id };
            }
            if (typeof context.accounts.signIn !== 'function'
                || typeof context.accounts.attemptStatus !== 'function'
                || typeof context.accounts.cancelSignIn !== 'function') {
                throw new Error('The protected account store does not support sign-in.');
            }
            if (signal?.aborted) throw new LauncherCancelledError();
            const attempt = await context.accounts.signIn(account.id);
            if (!attempt || typeof attempt.attempt_id !== 'string' || attempt.attempt_id.length === 0) {
                throw new Error('The account sign-in attempt could not be started.');
            }
            let pending = true;
            try {
                const authorizationUrl = validateAuthorizationUrl(attempt.authorization_url);
                const approval = String(await ask('Type OPEN to open the official sign-in page: ')).trim();
                if (approval.toUpperCase() !== 'OPEN') {
                    await context.accounts.cancelSignIn(account.id, attempt.attempt_id);
                    pending = false;
                    write('Sign-in was cancelled before opening the browser.');
                    return { status: 'cancelled', accountId: account.id };
                }
                if (signal?.aborted) throw new LauncherCancelledError();
                await openAuthorizationUrl(authorizationUrl);
                write('Complete sign-in in the browser. Press Enter to check status or type CANCEL to stop.');
                for (;;) {
                    if (signal?.aborted) throw new LauncherCancelledError();
                    const selection = String(await ask('Press Enter to check, or type CANCEL: ')).trim();
                    if (signal?.aborted) throw new LauncherCancelledError();
                    if (selection.toUpperCase() === 'CANCEL') {
                        await context.accounts.cancelSignIn(account.id, attempt.attempt_id);
                        pending = false;
                        write('Sign-in was cancelled.');
                        return { status: 'cancelled', accountId: account.id };
                    }
                    if (selection !== '') {
                        write('Press Enter to check sign-in status or type CANCEL.');
                        continue;
                    }
                    const result = await context.accounts.attemptStatus(account.id, attempt.attempt_id);
                    const refreshed = findAccount(await readAccounts(context.accounts), account.id);
                    if (safeStatus(refreshed?.status) === 'connected' && safeStatus(result?.status) === 'connected') {
                        pending = false;
                        write('Selected account ' + account.id + ' is connected.');
                        return { status: 'ready', accountId: account.id };
                    }
                    if (safeStatus(result?.status) === 'denied') {
                        pending = false;
                        write('Sign-in was denied by the account provider.');
                        return { status: 'denied', accountId: account.id };
                    }
                    if (safeStatus(result?.status) === 'expired') {
                        pending = false;
                        write('The sign-in attempt expired before the account became connected.');
                        return { status: 'expired', accountId: account.id };
                    }
                    if (safeStatus(result?.status) !== 'pending') {
                        pending = false;
                        write('Sign-in ended before the account became connected.');
                        return { status: 'failed', accountId: account.id };
                    }
                    write('Sign-in is still pending.');
                }
            } catch (error) {
                if (pending) {
                    try {
                        await context.accounts.cancelSignIn(account.id, attempt.attempt_id);
                    } catch {
                        throw new Error('The pending sign-in could not be cancelled cleanly.');
                    }
                }
                if (error instanceof LauncherCancelledError || signal?.aborted) {
                    write('Sign-in was cancelled.');
                    return { status: 'cancelled', accountId: account.id };
                }
                throw error;
            }
        } catch (error) {
            operationFailed = true;
            throw error;
        } finally {
            if (operationFailed) await closeContextAfterFailure(context);
            else await closeContext(context);
        }
    }

    async function serve({ env = process.env, signal } = {}) {
        const settings = readServeSettings(env);
        if (signal?.aborted) throw new LauncherCancelledError();
        const context = await openContext(env);
        let listener;
        let closed = false;
        let contextClosed = false;

        async function close() {
            if (closed) return;
            closed = true;
            let failed = false;
            try {
                await listener?.close();
            } catch {
                failed = true;
            }
            if (!contextClosed) {
                contextClosed = true;
                try {
                    await closeContext(context);
                } catch {
                    failed = true;
                }
            }
            if (failed) throw new Error('The adapter did not shut down cleanly.');
        }

        try {
            const entry = findAccount(await readAccounts(context.accounts), settings.accountId);
            if (safeStatus(entry?.status) !== 'connected') {
                throw new Error('The configured account must exist and be connected.');
            }
            listener = await startSubscriptionResponsesListener({
                port: settings.port,
                user: settings.user,
                accountId: settings.accountId,
                key: settings.key,
                replayKey: settings.replayKey,
            }, context, { onTelemetry, transportPolicy });
            if (!listener || typeof listener.close !== 'function') {
                throw new Error('The local inference listener did not start correctly.');
            }
            if (signal?.aborted) {
                await close();
                throw new LauncherCancelledError();
            }
            return Object.freeze({ port: settings.port, accountId: settings.accountId, close });
        } catch (error) {
            try { await close(); } catch {
                // Preserve the startup failure.
            }
            throw error;
        }
    }

    async function signOut({ env = process.env, ask, signal } = {}) {
        const id = env.STCS_MULTIHOG_ACCOUNT;
        if (!ACCOUNT_ID_PATTERN.test(id ?? '') || typeof ask !== 'function') {
            throw new Error('Select one configured account and use an interactive console.');
        }
        signal?.throwIfAborted();
        const context = await openContext(env);
        try {
            if (!findAccount(await readAccounts(context.accounts), id)) {
                throw new Error('The selected local account does not exist.');
            }
            const answer = await ask('Disconnect ' + id + ' and revoke its refresh token? Type SIGN OUT to confirm: ');
            signal?.throwIfAborted();
            if (answer !== 'SIGN OUT') return { status: 'cancelled' };
            return await context.accounts.signOut(id);
        } finally {
            await closeContext(context);
        }
    }

    return Object.freeze({ setup, serve, signOut });
}

function createConsolePrompter(signal) {
    const readline = createInterface({ input: process.stdin, output: process.stdout });
    let rejectPending;
    readline.on('SIGINT', () => {
        rejectPending?.(new LauncherCancelledError());
        readline.close();
    });
    readline.on('close', () => rejectPending?.(new LauncherCancelledError()));
    if (signal) signal.addEventListener('abort', () => readline.close(), { once: true });
    return Object.freeze({
        ask(question) {
            return new Promise((resolveAnswer, rejectAnswer) => {
                rejectPending = rejectAnswer;
                readline.question(question, answer => {
                    rejectPending = null;
                    resolveAnswer(answer);
                });
            });
        },
        close() {
            readline.close();
        },
    });
}

async function loadProductionDependencies({ runtimeDirectory = import.meta.dirname } = {}) {
    const providerRoot = resolve(runtimeDirectory, '..', 'subscription-host', 'vendor', 'chatgpt-subscription');
    const peerRoot = resolve(runtimeDirectory, '..', 'subscription-host', 'vendor', 'ws');
    const { validateProviderDirectory, validatePeerDirectory } = await import('./provider-install.mjs');
    try {
        await validateProviderDirectory(providerRoot);
        await validatePeerDirectory(peerRoot);
    } catch {
        throw Object.assign(new Error(LOCAL_RUNTIME_PREREQUISITE_MESSAGE), { code: 'provider_unavailable' });
    }
    const host = await import('../subscription-host/index.mjs');
    const store = await import(new URL('../subscription-host/vendor/chatgpt-subscription/src/store.mjs', import.meta.url));
    return {
        realpath: nodeRealpath,
        storeIdentity: store.storeIdentity,
        createUserContext: host.createSubscriptionUserContext,
        startSubscriptionResponsesListener: host.startSubscriptionResponsesListener,
        openAuthorizationUrl: openAuthorizationUrlInDefaultBrowser,
    };
}

function waitForAbort(signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolveAbort => signal.addEventListener('abort', resolveAbort, { once: true }));
}

export async function main(argv = process.argv.slice(2), env = process.env, dependencies = {}) {
    const mode = argv[0];
    const writeOutput = dependencies.writeOutput ?? (message => console.log(message));
    const writeError = dependencies.writeError ?? (message => console.error(message));
    const setExitCode = dependencies.setExitCode ?? (code => { process.exitCode = code; });
    const platform = dependencies.platform ?? process.platform;
    const isInteractive = dependencies.isInteractive ?? (process.stdin.isTTY && process.stdout.isTTY);
    if (!['setup', 'serve', 'sign-out'].includes(mode) || argv.length !== 1) {
        writeError('Usage: node launch.mjs setup|serve|sign-out');
        setExitCode(2);
        return 2;
    }
    if (platform !== 'win32') {
        writeError('The subscription account store is available only on Windows.');
        setExitCode(1);
        return 1;
    }
    if (mode !== 'serve' && !isInteractive && typeof dependencies.ask !== 'function') {
        writeError('Account changes need an interactive Windows console.');
        setExitCode(1);
        return 1;
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    const processApi = dependencies.processApi ?? process;
    processApi.once('SIGINT', stop);
    processApi.once('SIGTERM', stop);
    let prompter;
    let running;
    try {
        const launcher = dependencies.launcher ?? createMultiHogLauncher(
            await (dependencies.loadDependencies ?? loadProductionDependencies)({ env }));
        const ask = async question => {
            if (typeof dependencies.ask === 'function') return dependencies.ask(question);
            prompter ??= (dependencies.createPrompter ?? createConsolePrompter)(controller.signal);
            return prompter.ask(question);
        };
        if (mode === 'sign-out') {
            const result = await launcher.signOut({ env, ask, signal: controller.signal });
            if (result.status === 'cancelled') {
                writeOutput('Sign-out cancelled.');
                setExitCode(2);
                return 2;
            }
            const remote = safeStatus(result.remote_revocation ?? result.remoteRevocation);
            if (result.status !== 'disconnected') throw new Error('The selected local account was not disconnected.');
            if (remote === 'revoked' || remote === 'not_applicable') {
                writeOutput('Local account disconnected. Remote revocation ' + remote + '.');
                setExitCode(0);
                return 0;
            }
            writeError('Local account disconnected. Remote revocation is unknown. Check the account before retrying sign-out.');
            setExitCode(3);
            return 3;
        }
        if (mode === 'setup') {
            const result = await launcher.setup({
                env,
                ask,
                write: writeOutput,
                signal: controller.signal,
            });
            if (result.status === 'ready') {
                writeOutput('Set STCS_MULTIHOG_ACCOUNT to ' + result.accountId + ' before starting serve mode.');
                setExitCode(0);
                return 0;
            }
            if (result.status === 'cancelled') {
                writeOutput('Account setup was cancelled.');
                setExitCode(2);
                return 2;
            }
            if (result.status === 'denied') {
                writeError('Sign-in was denied. No connected account is available.');
                setExitCode(3);
                return 3;
            }
            if (result.status === 'expired') {
                writeError('Sign-in expired. Start setup again to retry.');
                setExitCode(1);
                return 1;
            }
            writeError('Setup did not connect an account. Check the displayed account status.');
            setExitCode(1);
            return 1;
        }
        running = await launcher.serve({ env, signal: controller.signal });
        writeOutput('Local inference adapter ready at http://127.0.0.1:' + running.port + '/v1. Press Ctrl+C to stop.');
        await (dependencies.waitForAbort ?? waitForAbort)(controller.signal);
        await running.close();
        running = undefined;
        writeOutput('Local inference adapter stopped.');
        setExitCode(0);
        return 0;
    } catch (error) {
        writeError(error?.code === 'provider_unavailable'
            ? LOCAL_RUNTIME_PREREQUISITE_MESSAGE
            : 'The MultiHog adapter launcher could not complete. Check local settings and account status.');
        setExitCode(1);
        return 1;
    } finally {
        prompter?.close();
        if (running) {
            try { await running.close(); } catch {
                writeError('The local inference adapter did not shut down cleanly.');
                setExitCode(1);
            }
        }
        processApi.removeListener('SIGINT', stop);
        processApi.removeListener('SIGTERM', stop);
    }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
    await main();
}
