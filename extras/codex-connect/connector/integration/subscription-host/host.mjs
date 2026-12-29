import { createHash, randomUUID } from 'node:crypto';
import { startLocalResponsesListener } from './responses-listener.mjs';
export { startLocalResponsesListener };
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const HELPER_JOBS = Object.freeze(['story-blueprint', 'npc', 'profile', 'memory', 'relationship-assessment']);
const HELPER_JOB_SET = new Set(HELPER_JOBS);
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_USER_CONTEXTS = 16;
const CREDENTIAL_FIELD = /(?:^|[-_])(?:authorization|proxy-authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|password|credential|cookie)(?:$|[-_])/i;
const SECRET_ASSIGNMENT = /(["']?)([A-Za-z0-9_-]*(?:authorization|proxy-authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|password))\1\s*[:=]\s*(?:Basic\s+\S+|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi;
const BEARER_CREDENTIAL = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const JWT_CREDENTIAL = /\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{1,}\.[A-Za-z0-9_-]{3,}\b/g;
const API_KEY_CREDENTIAL = /\b(?:sk-[A-Za-z0-9_-]{10,}|apikey_[A-Za-z0-9_-]{10,}|pa-[A-Za-z0-9_-]{20,})\b/gi;
const ACCOUNT_IDENTIFIER = /\bacct_[a-f0-9]{32}\b/gi;
const REMOTE_READ_ROUTES = new Set([
    'get /v1/capabilities',
    'get /accounts',
    'get /v1/models',
]);
const LOCAL_ONLY_ROUTES = new Set([
    'post /accounts',
    'post /accounts/:id/sign-in',
    'get /accounts/:id/sign-in/:attempt',
    'post /accounts/:id/sign-in/:attempt/cancel',
    'post /accounts/:id/sign-out',
]);

export const SUBSCRIPTION_HELPER_JOBS = HELPER_JOBS;

function redactCaptureText(value) {
    return value
        .replace(BEARER_CREDENTIAL, '[REDACTED_CREDENTIAL]')
        .replace(JWT_CREDENTIAL, '[REDACTED_CREDENTIAL]')
        .replace(API_KEY_CREDENTIAL, '[REDACTED_CREDENTIAL]')
        .replace(ACCOUNT_IDENTIFIER, '[REDACTED_ACCOUNT_ID]')
        .replace(SECRET_ASSIGNMENT, (_match, quote, key) => `${quote}${key}${quote}${quote ? ':' : '='}${quote}[REDACTED_CREDENTIAL]${quote}`);
}

function sanitizeCaptureValue(value, key = '') {
    if (key === 'account_id' || CREDENTIAL_FIELD.test(key)) return '[REDACTED_CREDENTIAL]';
    if (typeof value === 'string') return redactCaptureText(value);
    if (Array.isArray(value)) return value.map(item => sanitizeCaptureValue(item));
    if (value && typeof value === 'object') {
        const sanitized = {};
        for (const [childKey, childValue] of Object.entries(value)) {
            if (childKey === 'account_id') continue;
            sanitized[childKey] = sanitizeCaptureValue(childValue, childKey);
        }
        return sanitized;
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
    return '[UNSUPPORTED_VALUE]';
}

function isCallerCancellation(error, signal) {
    if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return true;
    return error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
        || error?.code === 'canceled' || error?.code === 'cancelled';
}

async function writeFailureCapture(directory, helperJob, request, partialResponse, error) {
    const safeError = {
        code: sanitizeCaptureValue(error?.code ?? 'unknown'),
        ...(Number.isFinite(error?.status) ? { status: error.status } : {}),
        message: sanitizeCaptureValue(typeof error?.message === 'string' ? error.message : 'Unknown provider failure.'),
        ...(error?.providerFailure && typeof error.providerFailure === 'object'
            ? { providerFailure: sanitizeCaptureValue(error.providerFailure) }
            : {}),
    };
    const record = {
        timestamp: new Date().toISOString(),
        helperJob,
        inputStage: 'submitted-provider-input',
        request,
        partialResponse: redactCaptureText(partialResponse),
        error: safeError,
    };
    const serialized = `${JSON.stringify(record, null, 2)}\n`;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const timestamp = record.timestamp.replaceAll(':', '-');
    const path = join(directory, `${timestamp}-${randomUUID()}.json`);
    await writeFile(path, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

function withFailureCapture(provider, directory, helperJob) {
    if (!provider || typeof provider.generate !== 'function') return provider;
    return {
        async* generate(input, signal) {
            // Snapshot the exact helper input passed to the provider without mutating it.
            const safeRequest = sanitizeCaptureValue(input);
            let partialResponse = '';
            let completed = false;
            try {
                for await (const event of provider.generate(input, signal)) {
                    for (const choice of event?.choices ?? []) {
                        const content = choice?.delta?.content;
                        if (typeof content === 'string') partialResponse += content;
                    }
                    if (event?.object === 'chat.completion') completed = true;
                    yield event;
                }
            } catch (error) {
                if (!completed && !isCallerCancellation(error, signal)) {
                    try { await writeFailureCapture(directory, helperJob, safeRequest, partialResponse, error); } catch {
                        try { console.warn('[ChatGPT failure capture] private record was not saved.'); } catch { /* Diagnostics must not replace the original provider error. */ }
                    }
                }
                throw error;
            }
        },
    };
}

/**
 * Compose the source owner's unchanged subscription routes for the authorized
 * Windows development host. Store/context construction stays injected so the
 * host policy can be tested without copying the provider or account machinery.
 */
export function createCustomSubscriptionHost({ getHostArgs, getDataRoot, realpath, platform,
    installRoutes, requireCondition, storeIdentity, openUserContext, localResponsesBridge }) {
    for (const [name, dependency] of Object.entries({ getHostArgs, getDataRoot, realpath,
        installRoutes, requireCondition, storeIdentity, openUserContext })) {
        if (typeof dependency !== 'function') throw new TypeError(`Subscription host requires ${name}.`);
    }

    const contexts = new Map();
    let phase = 'new';
    let dataRoot;
    let localResponsesListener;
    let localResponsesState = 'disabled';

    function requireHost(condition) {
        requireCondition(condition, 'host_not_supported', 403);
    }

    function requireActive() {
        requireCondition(phase === 'running', 'host_not_supported', 503);
    }

    function isLoopback(request) {
        return LOOPBACK_ADDRESSES.has(request.socket?.remoteAddress);
    }

    function authorizeRoute(request) {
        const method = request.method?.toLowerCase();
        const path = request.route?.path;
        const routeMethods = request.route?.methods;
        requireHost(typeof path === 'string' && typeof method === 'string'
            && routeMethods?.[method] === true);
        const routeIdentity = `${method} ${path}`;

        if (routeIdentity === 'post /v1/chat/completions') {
            const job = request.headers?.['x-groupworld-helper-job'];
            requireHost(HELPER_JOB_SET.has(job));
            return;
        }

        if (REMOTE_READ_ROUTES.has(routeIdentity)) return;
        if (LOCAL_ONLY_ROUTES.has(routeIdentity)) {
            requireHost(isLoopback(request));
            return;
        }

        // Route additions stay unavailable to LAN clients until their access
        // policy is explicitly classified here.
        requireHost(false);
    }

    async function getUserContext(user) {
        requireActive();
        requireCondition(typeof user === 'string' && user.length > 0 && user.length <= 256,
            'host_not_supported', 403);
        const identity = storeIdentity(dataRoot, user);
        requireCondition(typeof identity === 'string' && identity.length > 0,
            'host_not_supported', 503);

        let pending = contexts.get(identity);
        if (!pending) {
            requireCondition(contexts.size < MAX_USER_CONTEXTS, 'capacity_exceeded', 429);
            pending = Promise.resolve().then(() => openUserContext(identity, user));
            contexts.set(identity, pending);
            pending.catch(() => { if (contexts.get(identity) === pending) contexts.delete(identity); });
        }
        return await pending;
    }

    async function getContext(request) {
        requireActive();
        authorizeRoute(request);
        const user = request.user?.profile?.handle;
        const context = await getUserContext(user);
        if (request.method?.toLowerCase() !== 'post' || request.route?.path !== '/v1/chat/completions') return context;

        const identity = storeIdentity(dataRoot, user);
        const privateIdentity = createHash('sha256').update(identity).digest('hex');
        const directory = join(dataRoot, '_private-diagnostics', 'chatgpt-subscription', privateIdentity);
        return { ...context, provider: withFailureCapture(context.provider, directory, request.headers['x-groupworld-helper-job']) };
    }

    async function init(router) {
        requireCondition(phase === 'new', 'host_not_supported', 503);
        phase = 'starting';
        try {
            const args = getHostArgs();
            requireCondition(platform === 'win32' && args && args.disableCsrf === false,
                'host_not_supported', 503);
            const configuredRoot = getDataRoot();
            requireCondition(typeof configuredRoot === 'string' && configuredRoot.length > 0,
                'host_not_supported', 503);
            dataRoot = await realpath(configuredRoot);
            requireCondition(typeof dataRoot === 'string' && dataRoot.length > 0,
                'host_not_supported', 503);
            phase = 'running';
            installRoutes(router, getContext);
            if (localResponsesBridge && typeof localResponsesBridge.getConfiguration === 'function') {
                let configuration = null;
                try { configuration = localResponsesBridge.getConfiguration(); } catch { /* An unavailable optional facade cannot block the native host. */ }
                if (configuration != null) {
                    localResponsesState = 'starting';
                    try {
                        const dependencies = typeof localResponsesBridge.loadDependencies === 'function'
                            ? await localResponsesBridge.loadDependencies()
                            : localResponsesBridge;
                        localResponsesListener = await startLocalResponsesListener({
                            configuration,
                            getContext: async user => {
                                requireCondition(user === configuration.user, 'host_not_supported', 403);
                                return getUserContext(user);
                            },
                            transport: {
                                generate: (token, body, signal, { policy, onTransport, deadlineManaged } = {}) => localResponsesBridge.generate({
                                    token, body, signal, policy, onTransport, deadlineManaged,
                                }),
                            },
                            parseSse: dependencies.parseSse,
                            limits: dependencies.limits,
                            safeError: dependencies.safeError || (error => ({ status: error?.status })),
                        });
                        localResponsesState = 'running';
                    } catch {
                        localResponsesListener = undefined;
                        localResponsesState = 'unavailable';
                    }
                }
            }
        } catch (error) {
            phase = 'stopped';
            throw error;
        }
    }

    async function closeContext(context) {
        const errors = [];
        try { await context.accounts.close(); } catch (error) { errors.push(error); }
        try { await context.store.close(); } catch (error) { errors.push(error); }
        return errors;
    }

    async function exit() {
        if (phase === 'new' || phase === 'stopped') return;
        phase = 'stopping';
        const listener = localResponsesListener;
        localResponsesListener = undefined;
        if (listener) {
            try { await listener.close(); } catch { /* Keep context cleanup independent from the optional facade. */ }
        }
        const settled = await Promise.allSettled([...contexts.values()]);
        contexts.clear();
        const errors = [];
        for (const entry of settled) {
            if (entry.status === 'rejected') { errors.push(entry.reason); continue; }
            errors.push(...await closeContext(entry.value));
        }
        phase = 'stopped';
        localResponsesState = 'disabled';
        if (errors.length) throw new AggregateError(errors, 'Subscription host shutdown was incomplete.');
    }

    return Object.freeze({ init, exit, getLocalResponsesState: () => localResponsesState });
}
