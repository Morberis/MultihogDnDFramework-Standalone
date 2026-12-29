import { LIMITS } from './vendor/chatgpt-subscription/src/contract.mjs';
import { LocalResponsesBridgeError, safeProviderError } from './responses-protocol.mjs';

export const endpoint = 'wss://api.openai.com/v1/responses';
export function socketOptions(token) {
    return { headers: { Authorization: 'Bearer ' + token }, rejectUnauthorized: true, followRedirects: false,
        handshakeTimeout: LIMITS.httpMilliseconds, perMessageDeflate: false, maxPayload: LIMITS.frameBytes };
}

export function transportPolicy(policy = 'prefer-websocket') {
    if (!['prefer-websocket', 'verified-only', 'http'].includes(policy)) {
        throw new LocalResponsesBridgeError('Select prefer-websocket, verified-only or http.', 400,
            { code: 'invalid_transport', param: 'X-STCS-Transport' });
    }
    return policy;
}

// Native MultiHog sends complete requests without a trustworthy save/branch binding.
// A dedicated socket never inherits another turn, even if two prompts are identical.
// Null is the sole fallback result. It is possible only before send() is attempted.
export async function fullInputSocket(Peer, token, request, signal, deadlineManaged = false) {
    signal?.throwIfAborted();
    if (!Peer) return null;
    if ('previous_response_id' in request || 'stream_id' in request || 'generate' in request) {
        throw new LocalResponsesBridgeError('Automatic requests require full context without a predecessor.');
    }
    const payload = { ...request };
    delete payload.stream;
    const frame = JSON.stringify({ ...payload, type: 'response.create', store: false });
    if (Buffer.byteLength(frame) > LIMITS.requestBytes) throw new LocalResponsesBridgeError('Request too large.', 413);
    const started = Promise.withResolvers();
    let peer;
    try { peer = new Peer(endpoint, socketOptions(token)); } catch { return null; }

    let submitted = false;
    let closed = false;
    let output;
    let size = 0;
    const interrupted = (detail, field, causeCode = 'transport_failure') => new LocalResponsesBridgeError(
        `WebSocket ${detail} after dispatch. The result is unknown. No request was repeated.`, 502,
        { code: 'outcome_unknown', stage: 'provider_transport', causeCode, field });
    // Only a connection failure before dispatch can fall back to HTTP.
    function disconnect(detail, field) {
        stop(submitted ? interrupted(detail, field) : undefined);
    }
    const abort = () => stop(new LocalResponsesBridgeError('Request cancelled.', 499));
    const timer = deadlineManaged && signal ? null : setTimeout(() => disconnect('timed out', 'transport.websocket.deadline'), LIMITS.deadlineMilliseconds);
    function stop(error, finished = false) {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (!finished) {
            if (submitted) output.error(error ?? interrupted('was interrupted', 'transport.websocket'));
            else if (error) started.reject(error);
            else started.resolve(null);
        }
        peer.terminate();
    }
    peer.on('error', () => disconnect('connection failed', 'transport.websocket.connection'));
    peer.on('close', () => disconnect('closed before completion', 'transport.websocket.close'));
    peer.once('unexpected-response', (_request, reply) => {
        const status = reply.statusCode;
        reply.destroy();
        if ([404, 405, 426, 501].includes(status)) return stop();
        const details = safeProviderError(null, status);
        stop(new LocalResponsesBridgeError(details.message, details.status, {
            code: 'response_transport_error', stage: 'provider_transport',
            causeCode: 'provider_failure', field: 'transport.websocket.handshake',
        }));
    });
    peer.on('message', (bytes, binary) => {
        if (closed) return;
        try {
            const length = Buffer.byteLength(bytes);
            size += length;
            if (!submitted) return stop();
            if (binary) return stop(interrupted('received a binary frame', 'transport.websocket.frame', 'invalid_shape'));
            if (length > LIMITS.frameBytes || size > LIMITS.responseBytes) {
                return stop(interrupted('exceeded the frame or response limit', 'transport.websocket.bytes', 'size_limit'));
            }
            let event;
            try { event = JSON.parse(bytes.toString()); } catch { return stop(interrupted('received invalid JSON', 'transport.websocket.json', 'invalid_shape')); }
            if (typeof event?.type !== 'string') return stop(interrupted('received a malformed event', 'response.event.type', 'invalid_shape'));
            if (event.stream_id !== undefined) return stop(interrupted('received an unexpected stream identifier', 'response.event.stream_id', 'field_mismatch'));
            output.enqueue(Buffer.from('data: ' + JSON.stringify(event) + '\n\n'));
            if (['response.completed', 'error', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(event.type)) {
                output.close();
                // The existing completion reader checks the terminal status, output and deltas.
                stop(undefined, true);
            }
        } catch { disconnect('frame processing failed', 'transport.websocket.frame'); }
    });
    peer.once('open', () => {
        if (closed || signal?.aborted) return abort();
        const body = new ReadableStream({
            start(controller) { output = controller; },
            cancel() { stop(undefined, true); },
        });
        started.resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
        submitted = true;
        try { peer.send(frame, error => { if (error) disconnect('write failed', 'transport.websocket.send'); }); } catch { disconnect('write failed', 'transport.websocket.send'); }
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    return started.promise;
}
