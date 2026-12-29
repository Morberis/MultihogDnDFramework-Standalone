import { LIMITS, isLocalAccountId } from './vendor/chatgpt-subscription/src/contract.mjs';
import { BRIDGE_MODEL_PATTERN, buildLocalResponsesProviderRequest, isResponsesSidebandEvent, LocalResponsesBridgeError, normalizeCompletedResponse, safeProviderError, safeResponseDiagnostic } from './responses-protocol.mjs';

import BundledSocket from './vendor/ws/wrapper.mjs';
import { endpoint, socketOptions, transportPolicy } from './full-input-socket.mjs';
const validIdentity = value => typeof value === 'string' && value.length <= 256 && value.trim().length > 0;
const streamPattern = /^[A-Za-z0-9_.-]{1,256}$/;
const responsePattern = /^[A-Za-z0-9_-]{1,256}$/;
const diagnostics = {
    websocket_disabled: 'The connector policy is HTTP only. Choose a WebSocket policy to open a session.',
    websocket_unavailable: 'The WebSocket transport is unavailable. Check the connector installation.',
    invalid_binding: 'The save and branch must match this session.',
    invalid_session: 'Check the account, model and session deadline.',
    session_cancelled: 'The request was cancelled or the account disconnected.',
    model_unavailable: 'The selected model is unavailable for this account. Refresh the model list.',
    session_unavailable: 'Could not open the Codex session. Check the account connection and model access.',
    handshake_timeout: 'Timed out connecting to OpenAI. Check the network connection.',
    socket_error: 'The connection to OpenAI failed. Check the network and account connection.',
    session_closed: 'The WebSocket session closed. Start a new session with the complete history.',
    invalid_stream: 'OpenAI returned an invalid or unverified response. The session was closed.',
    invalid_stream_id: 'Choose a valid stream identifier.',
    stream_busy: 'Wait for this stream to finish before continuing it.',
    concurrency_limit: 'Wait for an active response to finish before starting another.',
    websocket_stream_limit_reached: 'This session has reached its stream limit. Open a new connection.',
    previous_response_not_found: 'No matching response exists on this connection. Provide the complete history.',
    invalid_request: 'Check the request options for this WebSocket session.',
    unsupported_reasoning_effort: 'Choose a reasoning effort supported by the selected model.',
    request_too_large: 'The request exceeds the connector limit. Reduce the input size.',
    response_timeout: 'Timed out waiting for a completed response from OpenAI.',
    send_failed: 'The WebSocket write failed.',
};
const SESSION_FAULT_CODES = new Set(Object.keys(diagnostics));

function fault(code, remoteOutcome = 'not-sent') {
    const advice = remoteOutcome === 'unknown' ? ' Check the turn before resending. It may have run.' : '';
    return Object.assign(new Error((diagnostics[code] ?? 'The Codex session failed.') + advice), { code, remoteOutcome });
}

function classifiedTurnFailure(error) {
    if (typeof error?.code === 'string' && SESSION_FAULT_CODES.has(error.code)) {
        return fault(error.code, 'unknown');
    }
    if (error instanceof LocalResponsesBridgeError) {
        const diagnostic = safeResponseDiagnostic(error, 'response_output');
        if (diagnostic.code !== 'connector_error') {
            const field = diagnostic.field;
            const reason = diagnostic.code === 'unsupported_response_capability'
                ? 'OpenAI returned a response requiring an unsupported capability'
                : 'OpenAI returned an invalid Responses result';
            const message = `${reason}${field ? ` at ${field}` : ''}. The session was closed. Check the turn before resending. It may have run.`;
            return Object.assign(new Error(message), {
                code: diagnostic.code,
                stage: diagnostic.stage,
                causeCode: diagnostic.cause,
                ...(field ? { field } : {}),
                remoteOutcome: 'unknown',
            });
        }
    }
    return fault('invalid_stream', 'unknown');
}

// This API belongs to the trusted account-owning Node process. No HTTP client can supply a peer.
export async function openResponsesSession({ accounts, accountId, model, binding, signal,
    policy = process.env.STCS_MULTIHOG_TRANSPORT, WebSocket = BundledSocket, timeoutMs = LIMITS.deadlineMilliseconds }) {
    if (transportPolicy(policy) === 'http') throw fault('websocket_disabled');
    const { saveId, branchId } = binding ?? {};
    if (!validIdentity(saveId) || !validIdentity(branchId)) throw fault('invalid_binding');
    if (typeof WebSocket !== 'function') throw fault('websocket_unavailable');
    if (!isLocalAccountId(accountId) || typeof model !== 'string' || !BRIDGE_MODEL_PATTERN.test(model)
        || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > LIMITS.deadlineMilliseconds) {
        throw fault('invalid_session');
    }
    if (signal?.aborted) throw fault('session_cancelled');
    const lifetime = new AbortController();
    const active = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
    let release, socket, capabilities;
    try {
        release = accounts.track(accountId, lifetime);
        const catalog = await accounts.models(accountId, active, { fresh: true });
        capabilities = catalog.find(item => item.id === model);
        if (!capabilities) throw fault('model_unavailable');
        const token = await accounts.accessToken(accountId, active);
        if (active.aborted || typeof token !== 'string' || !token) throw fault('session_unavailable');
        socket = new WebSocket(endpoint, socketOptions(token));
    } catch (error) {
        release?.();
        throw fault(error?.code === 'model_unavailable' ? 'model_unavailable' : 'session_unavailable');
    }

    const parents = new Map();
    const names = new Set();
    const running = new Map();
    const opened = Promise.withResolvers();
    let closed = false;
    const handshake = setTimeout(() => close('handshake_timeout'), LIMITS.httpMilliseconds);
    const abort = () => close('session_cancelled');
    function close(code = 'session_closed', affectedTurn, affectedError) {
        if (closed) return;
        closed = true;
        clearTimeout(handshake);
        active.removeEventListener('abort', abort);
        release();
        opened.reject(fault(code));
        for (const turn of running.values()) {
            clearTimeout(turn.timer);
            turn.reject(turn === affectedTurn && affectedError ? affectedError : fault(code, 'unknown'));
        }
        running.clear();
        parents.clear();
        socket.terminate();
    }

    function receive(bytes, binary) {
        if (closed) return;
        let affectedTurn;
        try {
            if (binary || Buffer.byteLength(bytes) > LIMITS.frameBytes) throw fault('invalid_frame');
            const event = JSON.parse(bytes.toString());
            if (isResponsesSidebandEvent(event)) return;
            const lane = event.stream_id;
            const turn = running.get(lane);
            affectedTurn = turn;
            if (!turn || typeof event.type !== 'string') throw fault('uncorrelated_frame');
            turn.bytes += Buffer.byteLength(bytes);
            if (turn.bytes > LIMITS.responseBytes) throw fault('response_too_large');
            const response = event.response;
            if (response?.id !== undefined) {
                if (typeof response.id !== 'string' || !responsePattern.test(response.id)
                    || (turn.id && turn.id !== response.id)) throw fault('invalid_response_id');
                turn.id = response.id;
            }
            if (event.type === 'response.refusal.delta' || event.type === 'response.refusal.done') {
                turn.refused = true;
                return;
            }
            const refused = event.type === 'response.completed' && (turn.refused ||
                response?.output?.some(item => item?.content?.some(part => part?.type === 'refusal')));
            if (refused || response?.error || ['error', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(event.type)) {
                let failure;
                if (response?.error) failure = safeProviderError(response.error);
                else if (refused) failure = safeProviderError({ code: 'response_refused' });
                else if (event.type === 'response.incomplete') failure = safeProviderError({ code: 'response_incomplete' });
                else if (event.type === 'response.cancelled') failure = safeProviderError({ code: 'response_cancelled' });
                else failure = safeProviderError(event);
                if (turn.previous && parents.get(lane)?.id === turn.previous) parents.delete(lane);
                running.delete(lane);
                clearTimeout(turn.timer);
                turn.reject(Object.assign(new Error(failure.message), failure, { remoteOutcome: 'unsuccessful' }));
                return;
            }
            if (!event.type.startsWith('response.')) throw fault('invalid_frame');
            if (event.type !== 'response.completed') {
                try {
                    const callbackResult = turn.onEvent?.(event);
                    if (callbackResult && typeof callbackResult.then === 'function') {
                        Promise.resolve(callbackResult).then(undefined, () => {
                            if (running.get(lane) === turn) {
                                close('invalid_stream', turn, fault('invalid_stream', 'unknown'));
                            }
                        });
                    }
                } catch {
                    throw fault('invalid_stream');
                }
                return;
            }
            if (!response?.id || response.status !== 'completed' || response.error != null
                || (response.model !== undefined && response.model !== model) || !Array.isArray(response.output)
                || Array.from(parents.values()).some(parent => parent.id === response.id)) {
                throw fault('invalid_completion');
            }
            // Retain only the last predecessor and tool calls on each lane. A caller can mutate its result.
            if (turn.warmup && response.output.length) throw fault('invalid_completion');
            const output = turn.warmup ? [] : normalizeCompletedResponse(
                response, model, turn.toolDefinitions, LIMITS, turn.priorIdentifiers, { phaseAware: true },
            ).response.output;
            const calls = output.filter(item => ['function_call', 'custom_tool_call'].includes(item.type))
                .map(({ type, id, name, namespace, call_id, arguments: args, input }) =>
                    ({ type, id, name, namespace, call_id, arguments: args, input }));
            parents.set(lane, { id: response.id, calls });
            running.delete(lane);
            clearTimeout(turn.timer);
            turn.resolve(response);
        } catch (error) {
            close('invalid_stream', affectedTurn, classifiedTurnFailure(error));
        }
    }
    socket.on('unexpected-response', (_request, reply) => {
        const info = safeProviderError(null, reply.statusCode);
        opened.reject(Object.assign(new Error(info.message), info, { remoteOutcome: 'not-sent' }));
        close('socket_error');
        reply.destroy();
    });
    socket.on('error', () => close('socket_error'));
    socket.on('close', () => close());
    socket.on('message', receive);
    socket.once('open', () => { clearTimeout(handshake); opened.resolve(); });
    active.addEventListener('abort', abort, { once: true });
    if (active.aborted) abort();
    await opened.promise;

    async function start(request, onEvent, warmup) {
        if (closed) throw fault('session_closed');
        const { binding: current, stream_id: lane, previous_response_id: previous, ...options } = request;
        if (current?.saveId !== saveId || current.branchId !== branchId) throw fault('invalid_binding');
        if (lane !== undefined && (typeof lane !== 'string' || !streamPattern.test(lane))) throw fault('invalid_stream_id');
        if (running.has(lane)) throw fault('stream_busy');
        if (running.size >= Math.min(16, LIMITS.perAccountConcurrency)) throw fault('concurrency_limit');
        if (lane !== undefined && !names.has(lane) && names.size >= 32) throw fault('websocket_stream_limit_reached');
        const parent = Array.from(parents.values()).find(entry => entry.id === previous);
        if (previous != null && !parent) throw fault('previous_response_not_found');
        if ('model' in options || 'store' in options || 'stream' in options || 'generate' in options || 'type' in options
            || (onEvent !== undefined && typeof onEvent !== 'function')) throw fault('invalid_request');
        const effort = options.reasoning?.effort;
        if (effort && capabilities.supported_reasoning_efforts && !capabilities.supported_reasoning_efforts.includes(effort)) {
            throw fault('unsupported_reasoning_effort');
        }
        const { providerRequest, toolDefinitions, priorIdentifiers } = buildLocalResponsesProviderRequest(
            { ...options, model, store: false, stream: true }, { accountId }, LIMITS, 'advanced',
            { trustedToolCalls: parent?.calls ?? [] });
        const payload = { ...providerRequest };
        delete payload.stream;
        const message = JSON.stringify({ ...payload, type: 'response.create', stream_id: lane,
            previous_response_id: previous, ...(warmup ? { generate: false } : {}) });
        if (Buffer.byteLength(message) > LIMITS.requestBytes) throw fault('request_too_large');
        if (lane !== undefined) names.add(lane);
        const result = Promise.withResolvers();
        const timer = setTimeout(() => close('response_timeout'), timeoutMs);
        running.set(lane, { ...result, timer, bytes: 0, previous, onEvent, warmup, toolDefinitions, priorIdentifiers });
        try {
            socket.send(message, error => { if (error) close('send_failed'); });
        } catch { close('send_failed'); }
        return result.promise;
    }
    return Object.freeze({
        create: (request, onEvent) => start(request, onEvent, false),
        warmup: request => start(request, undefined, true),
        close: () => close(),
    });
}
