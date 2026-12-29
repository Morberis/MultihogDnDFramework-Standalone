import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import {
    LocalResponsesBridgeError, bridgeRequire, isRecord, BRIDGE_MODEL_PATTERN,
    buildLocalResponsesProviderRequest, readCompletedProviderResponse, bindLocalContinuity, safeProviderError, safeResponseDiagnostic,
} from './responses-protocol.mjs';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_BRIDGE_AUTHORITY = '127.0.0.1';

function validateLocalResponsesBridgeConfiguration(configuration) {
    if (configuration == null) return null;
    bridgeRequire(isRecord(configuration), 'The local adapter is unavailable.', 503);
    const { port, user, accountId, key } = configuration;
    bridgeRequire(Number.isInteger(port) && port >= 1 && port <= 65535,
        'The local adapter configuration is invalid.', 503);
    bridgeRequire(typeof user === 'string' && user.length > 0 && user.length <= 256,
        'The local adapter configuration is invalid.', 503);
    bridgeRequire(typeof accountId === 'string' && /^acct_[a-f0-9]{32}$/.test(accountId),
        'The local adapter configuration is invalid.', 503);
    bridgeRequire(typeof key === 'string' && /^[A-Za-z0-9._~-]{32,256}$/.test(key),
        'The local adapter configuration is invalid.', 503);
    const replayKey = configuration.replayKey;
    bridgeRequire(typeof replayKey === 'string' && /^[A-Za-z0-9._~-]{32,256}$/.test(replayKey) && replayKey !== key,
        'The local adapter configuration is invalid.', 503);
    return Object.freeze({ port, user, accountId, keyBytes: Buffer.from(key, 'utf8'), replayKeyBytes: Buffer.from(replayKey, 'utf8') });
}

function authenticateLocalRequest(request, configuration) {
    const host = String(request.headers.host || '').toLowerCase();
    bridgeRequire(host === `${LOCAL_BRIDGE_AUTHORITY}:${configuration.port}`,
        'The local adapter request is unavailable.', 403);
    bridgeRequire(LOOPBACK_ADDRESSES.has(request.socket.remoteAddress),
        'The local adapter request is unavailable.', 403);
    const match = /^Bearer ([A-Za-z0-9._~-]{32,256})$/.exec(String(request.headers.authorization || ''));
    if (!match) return false;
    const submittedKey = Buffer.from(match[1], 'utf8');
    return submittedKey.length === configuration.keyBytes.length
        && timingSafeEqual(submittedKey, configuration.keyBytes);
}

function readJsonRequest(request, maximumBytes, signal) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let byteLength = 0;
        let settled = false;
        const finish = callback => value => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            request.removeListener('data', onData);
            request.removeListener('end', onEnd);
            request.removeListener('error', onError);
            callback(value);
        };
        const resolveOnce = finish(resolve);
        const rejectOnce = finish(reject);
        const onAbort = () => rejectOnce(new LocalResponsesBridgeError('The local request was interrupted.', 499));
        const onError = () => rejectOnce(new LocalResponsesBridgeError('The local request could not be read.', 400));
        const onData = chunk => {
            byteLength += chunk.length;
            if (byteLength > maximumBytes) {
                rejectOnce(new LocalResponsesBridgeError('The local request is too large.', 413));
                request.resume();
                return;
            }
            chunks.push(chunk);
        };
        const onEnd = () => {
            try {
                const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
                bridgeRequire(isRecord(parsed), 'The Responses request is invalid.');
                resolveOnce(parsed);
            } catch (error) {
                rejectOnce(error instanceof LocalResponsesBridgeError
                    ? error : new LocalResponsesBridgeError('The Responses request is invalid.'));
            }
        };
        if (signal?.aborted) {
            onAbort();
            return;
        }
        const contentLength = request.headers['content-length'];
        if (typeof contentLength === 'string' && /^\d+$/.test(contentLength)
            && BigInt(contentLength) > BigInt(maximumBytes)) {
            rejectOnce(new LocalResponsesBridgeError('The local request is too large.', 413));
            request.resume();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        request.on('data', onData);
        request.once('end', onEnd);
        request.once('error', onError);
    });
}

function sendBridgeJson(response, status, value, additionalHeaders = {}) {
    if (response.destroyed || response.writableEnded) return;
    const body = JSON.stringify(value);
    response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...additionalHeaders,
    });
    response.end(body);
}

// Only locally authored labels enter the envelope. The native stream decoder can
// retain just the message, so include the same diagnostic in its plain text.
function reportFailure(response, error, safeError, stage, observation, headers) {
    const local = error instanceof LocalResponsesBridgeError;
    let source;
    if (local) {
        source = error;
    } else {
        try { source = safeError(error); } catch { source = null; }
    }
    const details = safeProviderError({ code: source?.code, param: source?.param }, source?.status);
    const diagnostic = safeResponseDiagnostic(local ? error : {}, stage);
    // The installed account adapter's safeError maps exceptions to its fixed catalogue.
    const adapter = !local && source?.name === 'AdapterError';
    const protocolCode = diagnostic.code === 'connector_error' ? undefined : diagnostic.code;
    const code = details.code ?? (adapter ? source.code : protocolCode) ?? (stage + '_' + details.status);
    const cause = diagnostic.cause === 'unexpected_failure' ? undefined : diagnostic.cause;
    const reason = (local || adapter) && typeof source.message === 'string' ? source.message : details.message;
    const transport = observation?.transport;
    const label = [transport, diagnostic.stage, code, cause, diagnostic.field ?? details.param]
        .filter(Boolean).join(' / ');
    const failure = { error: {
        status: details.status, code, stage: diagnostic.stage,
        ...(transport ? { transport } : {}),
        ...(cause ? { cause } : {}),
        ...(diagnostic.field ? { field: diagnostic.field } : {}),
        ...(details.param ? { param: details.param } : {}),
        message: reason + ' [' + label + ']',
    } };
    if (observation) {
        observation.code = code;
        observation.stage = diagnostic.stage;
        if (cause) observation.cause = cause;
        if (diagnostic.field) observation.field = diagnostic.field;
    }
    if (response.destroyed || response.writableEnded) return;
    if (response.headersSent) {
        response.end('data: ' + JSON.stringify({ type: 'response.failed', response: { status: 'failed', ...failure } }) + '\n\n');
        return;
    }
    sendBridgeJson(response, details.status, failure, headers);
}

function startStream(response, headers) {
    if (!response.headersSent) {
        response.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
            'connection': 'close', 'x-content-type-options': 'nosniff', ...headers,
        });
    }
}

/** Start one authenticated, inference-only loopback Responses listener. */
export async function startLocalResponsesListener({ configuration, getContext, transport, parseSse, limits, safeError, onTelemetry, transportPolicy }) {
    const config = validateLocalResponsesBridgeConfiguration(configuration);
    bridgeRequire(typeof getContext === 'function' && typeof transport?.generate === 'function'
        && typeof parseSse === 'function' && isRecord(limits) && typeof safeError === 'function',
    'The local adapter is unavailable.', 503);
    let processActive = 0;
    const accountActive = new Map();
    const controllers = new Set();
    let closing = false;

    const server = createServer((request, response) => {
        const controller = new AbortController();
        controllers.add(controller);
        let signal = controller.signal;
        const abortOnDisconnect = () => {
            if (!response.writableEnded) controller.abort(new Error('caller_disconnected'));
        };
        request.once('aborted', abortOnDisconnect);
        response.once('close', abortOnDisconnect);
        const requestKey = config.accountId;
        let acquired = false;
        let observation;
        let stage = 'admission';
        const responseHeaders = {};
        const started = performance.now();
        let untrackAccountRequest = () => {};

        void (async () => {
            try {
                bridgeRequire(!closing, 'The local adapter is unavailable.', 503);
                const host = String(request.headers.host || '').toLowerCase();
                bridgeRequire(host === `${LOCAL_BRIDGE_AUTHORITY}:${config.port}`
                    && LOOPBACK_ADDRESSES.has(request.socket.remoteAddress),
                'The local adapter request is unavailable.', 403);
                stage = 'authentication';
                if (!authenticateLocalRequest(request, config)) {
                    throw new LocalResponsesBridgeError('The local connector key was rejected. Check the Custom profile API key.', 401);
                }
                stage = 'route';
                const method = request.method?.toUpperCase();
                const path = new URL(request.url || '/', `http://${LOCAL_BRIDGE_AUTHORITY}`).pathname;
                if (!((method === 'GET' && path === '/v1/models') || (method === 'POST' && path === '/v1/responses'))) {
                    throw new LocalResponsesBridgeError('The local adapter route was not found.', 404);
                }
                // Local metadata only. Select the budget after authentication, before reading the body.
                const seconds = method === 'POST' ? request.headers['x-stcs-timeout-seconds'] : undefined;
                if (seconds !== undefined) {
                    bridgeRequire(/^[1-9]\d{0,3}$/.test(seconds) && Number(seconds) <= 1800,
                        'X-STCS-Timeout-Seconds must be a whole number from 1 to 1800.');
                    responseHeaders['x-stcs-timeout-seconds'] = seconds;
                }
                const budgetMs = seconds === undefined ? limits.deadlineMilliseconds : Number(seconds) * 1000;
                signal = AbortSignal.any([controller.signal, AbortSignal.timeout(budgetMs)]);
                stage = 'capacity';
                if (processActive >= limits.processConcurrency
                    || (accountActive.get(requestKey) || 0) >= limits.perAccountConcurrency) {
                    throw new LocalResponsesBridgeError('The local adapter is at capacity.', 429);
                }
                processActive++;
                accountActive.set(requestKey, (accountActive.get(requestKey) || 0) + 1);
                acquired = true;
                let body;
                let prepared;
                stage = 'request_headers';
                const policy = request.headers['x-stcs-transport'] ??
                    (typeof transportPolicy === 'function' ? transportPolicy() : transportPolicy);
                let requestMode = 'compat';
                if (method === 'POST') {
                    const contentType = String(request.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
                    bridgeRequire(contentType === 'application/json', 'Set Content-Type to application/json for a Responses request.');
                    bridgeRequire(policy === undefined || ['prefer-websocket', 'verified-only', 'http'].includes(policy),
                        'Select prefer-websocket, verified-only or http for X-STCS-Transport.');
                    const requestedMode = request.headers['x-stcs-responses-mode'];
                    requestMode = typeof requestedMode === 'string' && requestedMode.length > 0 ? requestedMode : 'compat';
                    bridgeRequire(['compat', 'strict', 'advanced'].includes(requestMode),
                        'The local Responses mode is invalid.');
                    stage = 'request_body';
                    body = await readJsonRequest(request, limits.requestBytes, signal);
                    stage = 'request_validation';
                    prepared = buildLocalResponsesProviderRequest(body, config, limits, requestMode);
                    if (prepared.unsupportedFields.length) {
                        responseHeaders['x-stcs-unsupported-fields'] = prepared.unsupportedFields.join(',');
                    }
                }
                stage = 'account';
                const context = await getContext(config.user);
                bridgeRequire(context?.accounts && typeof context.accounts.models === 'function'
                    && typeof context.accounts.accessToken === 'function',
                'The local adapter is unavailable.', 503);
                if (typeof context.accounts.track === 'function') {
                    const tracked = context.accounts.track(config.accountId, controller);
                    if (typeof tracked === 'function') untrackAccountRequest = tracked;
                }
                stage = 'model_catalog';
                const modelCatalog = await context.accounts.models(config.accountId, signal, { fresh: method === 'GET' });
                bridgeRequire(Array.isArray(modelCatalog), 'The account model catalog is unavailable.', 502);
                const supportedEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
                const supportedModalities = new Set(['text', 'image', 'file']);
                const models = modelCatalog.filter(model => isRecord(model) && typeof model.id === 'string'
                    && BRIDGE_MODEL_PATTERN.test(model.id)).map(model => {
                    const advertisedEfforts = Array.isArray(model.supported_reasoning_efforts)
                        ? [...new Set(model.supported_reasoning_efforts.filter(value => supportedEfforts.has(value)))]
                        : undefined;
                    const defaultEffort = supportedEfforts.has(model.default_reasoning_effort)
                        && (!advertisedEfforts || advertisedEfforts.includes(model.default_reasoning_effort))
                        ? model.default_reasoning_effort : undefined;
                    const modalities = Array.isArray(model.input_modalities)
                        ? [...new Set(model.input_modalities.filter(value => supportedModalities.has(value)))]
                        : undefined;
                    return {
                        id: model.id,
                        object: 'model',
                        created: 0,
                        owned_by: 'openai',
                        ...((typeof model.name === 'string' && model.name.length <= 256)
                            ? { name: model.name }
                            : (typeof model.display_name === 'string' && model.display_name.length <= 256
                                ? { name: model.display_name } : {})),
                        ...(advertisedEfforts?.length ? { supported_reasoning_efforts: advertisedEfforts } : {}),
                        ...(defaultEffort ? { default_reasoning_effort: defaultEffort } : {}),
                        ...(modalities?.length ? { input_modalities: modalities } : {}),
                        ...(Number.isSafeInteger(model.context_window) && model.context_window > 0
                            && model.context_window <= 10_000_000 ? { context_window: model.context_window } : {}),
                    };
                });
                if (method === 'GET') {
                    sendBridgeJson(response, 200, { object: 'list', data: models });
                    return;
                }

                const { providerRequest, functionNames, priorIdentifiers } = prepared;
                stage = 'model_selection';
                const selected = models.find(model => model.id === providerRequest.model);
                bridgeRequire(selected,
                    'The requested model is not available to this account.', 400);
                const effort = providerRequest.reasoning?.effort;
                bridgeRequire(!effort || !selected.supported_reasoning_efforts
                    || selected.supported_reasoning_efforts.includes(effort),
                'The selected model does not advertise the requested reasoning effort.');
                stage = 'access_token';
                const token = await context.accounts.accessToken(config.accountId, signal);
                bridgeRequire(typeof token === 'string' && token.length > 0,
                    'The local adapter is unavailable.', 503);
                observation = { status: 'failed', model: providerRequest.model, transport: null, unsupported: prepared.unsupportedFields };
                stage = 'provider_dispatch';
                const providerResponse = await transport.generate(token, providerRequest, signal, {
                    policy,
                    // The listener's signal already covers auth, socket setup and any pre-send fallback.
                    deadlineManaged: seconds !== undefined,
                    onTransport(value) {
                        if (value !== 'http' && value !== 'websocket') return;
                        observation.transport = value;
                        responseHeaders['x-stcs-transport-used'] = value;
                    },
                });
                stage = 'provider_stream';
                observation.limits = {};
                for (const [key, suffix] of [['remainingRequests', 'remaining-requests'], ['remainingTokens', 'remaining-tokens'],
                    ['limitRequests', 'limit-requests'], ['limitTokens', 'limit-tokens']]) {
                    const raw = providerResponse.headers?.get('x-ratelimit-' + suffix);
                    if (/^\d{1,15}$/.test(raw)) observation.limits[key] = Number(raw);
                }
                const onTextDelta = body.stream ? part => {
                    signal.throwIfAborted();
                    if (response.destroyed || response.writableEnded) throw new LocalResponsesBridgeError('cancelled', 499);
                    startStream(response, responseHeaders);
                    response.write('data: ' + JSON.stringify({ ...part, type: 'response.output_text.delta' }) + '\n\n');
                } : undefined;
                const completion = await readCompletedProviderResponse(providerResponse, {
                    signal, parseSse, limits, model: providerRequest.model, functionNames, priorIdentifiers,
                    mode: requestMode, toolDefinitions: prepared.toolDefinitions, onTextDelta,
                    phaseAware: requestMode === 'advanced',
                });
                stage = 'continuity';
                const completed = bindLocalContinuity(completion, { config, request: body, providerRequest, limits, mode: requestMode });
                signal.throwIfAborted();
                stage = 'delivery';
                observation.usage = completion.response.usage ?? null;
                if (body.stream) {
                    startStream(response, responseHeaders);
                    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: completed }) + '\n\ndata: [DONE]\n\n');
                } else {
                    bridgeRequire(Buffer.byteLength(JSON.stringify(completed)) <= limits.jsonBytes,
                        'The completed Responses result exceeds its supported size.', 502);
                    sendBridgeJson(response, 200, completed, responseHeaders);
                }
                observation.status = 'completed';
            } catch (error) {
                let failure = error;
                if (signal.aborted) {
                    failure = signal.reason?.name === 'TimeoutError'
                        ? new LocalResponsesBridgeError('The connector timed out waiting for OpenAI. Check the outcome before resending.', 504, { code: 'deadline_exceeded' })
                        : new LocalResponsesBridgeError('The request was cancelled. No partial reply was accepted.', 499, { code: 'cancelled' });
                }
                reportFailure(response, failure, safeError, stage, observation, responseHeaders);
            } finally {
                if (observation && typeof onTelemetry === 'function') {
                    observation.elapsedMs = Math.round(performance.now() - started);
                    try { Promise.resolve(onTelemetry(observation)).catch(() => {}); } catch { /* Diagnostics never retry a request. */ }
                }
                controllers.delete(controller);
                request.removeListener('aborted', abortOnDisconnect);
                response.removeListener('close', abortOnDisconnect);
                if (acquired) {
                    processActive--;
                    const remaining = (accountActive.get(requestKey) || 1) - 1;
                    if (remaining) accountActive.set(requestKey, remaining);
                    else accountActive.delete(requestKey);
                }
                try { untrackAccountRequest(); } catch { /* Preserve the request outcome. */ }
            }
        })();
    });

    await new Promise((resolve, reject) => {
        const onError = error => { server.removeListener('listening', onListening); reject(error); };
        const onListening = () => { server.removeListener('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(config.port, LOCAL_BRIDGE_AUTHORITY);
    });

    let closed = false;
    return Object.freeze({
        async close() {
            if (closed) return;
            closed = true;
            closing = true;
            for (const controller of controllers) controller.abort(new Error('adapter_shutdown'));
            const closedServer = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
            server.closeAllConnections?.();
            await closedServer;
        },
    });
}
