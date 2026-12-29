import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { fullInputSocket, transportPolicy } from './full-input-socket.mjs';
import { OPENAI, OpenAITransport, readBoundedJson } from './vendor/chatgpt-subscription/src/transport.mjs';
import { LIMITS } from './vendor/chatgpt-subscription/src/contract.mjs';
import { AdapterError, requireCondition } from './vendor/chatgpt-subscription/src/errors.mjs';
import { LocalResponsesBridgeError, safeProviderError } from './responses-protocol.mjs';

const effortName = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value);

function catalogEntry(row, seen) {
    requireCondition(typeof row.slug === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(row.slug)
        && !seen.has(row.slug) && typeof row.display_name === 'string' && row.display_name.length <= 256,
    'malformed_response', 502);
    seen.add(row.slug);
    const entry = { id: row.slug, name: row.display_name, object: 'model', owned_by: 'openai' };
    const values = row.supported_reasoning_efforts ?? row.supported_reasoning_levels;
    if (Array.isArray(values)) {
        const efforts = values.map(v => typeof v === 'string' ? v : v?.effort).filter(effortName);
        if (efforts.length) entry.supported_reasoning_efforts = [...new Set(efforts)];
    }
    const preferred = row.default_reasoning_effort ?? row.default_reasoning_level;
    if (effortName(preferred) && (!entry.supported_reasoning_efforts || entry.supported_reasoning_efforts.includes(preferred))) {
        entry.default_reasoning_effort = preferred;
    }
    if (Array.isArray(row.input_modalities)) {
        entry.input_modalities = [...new Set(row.input_modalities.filter(v => ['text', 'image', 'file'].includes(v)))];
    }
    if (Number.isSafeInteger(row.context_window) && row.context_window > 0) entry.context_window = row.context_window;
    return entry;
}

async function checkResponse(response, signal) {
    if (response.ok) return response;
    let payload;
    try {
        payload = await readBoundedJson(response, signal, 64 * 1024);
    } catch {
        signal?.throwIfAborted();
        // Admission failures can be empty or non-JSON. Keep the HTTP status without echoing their bodies.
    }
    // Trust the HTTP status, never an untrusted status or message in the provider body.
    const error = payload?.error ?? payload;
    const details = safeProviderError({ code: error?.code, param: error?.param }, response.status >= 400 ? response.status : 502);
    throw Object.assign(new LocalResponsesBridgeError(details.message, details.status), details);
}

// Keep the pinned provider's OAuth, refresh, revocation and fixed-destination request policy.
// Native fetch may cut off a silent request after 300s. For explicitly timed
// generations only, use a single HTTPS POST governed by the listener's signal.
// The destination is fixed, redirects are never followed and TLS verification stays on.
function timedResponsesPost({ headers, body, signal }) {
    return new Promise((resolve, reject) => {
        const request = httpsRequest(OPENAI.responses, {
            method: 'POST', signal, headers: { ...headers, 'accept-encoding': 'identity' },
        }, response => {
            try {
                const status = response.statusCode;
                const stream = [204, 205, 304].includes(status) ? null : Readable.toWeb(response);
                if (!stream) response.resume();
                resolve(new Response(stream, { status, headers: response.headers }));
            } catch (error) {
                response.destroy();
                reject(error);
            }
        });
        request.once('error', reject);
        request.end(body);
    });
}

export class SubscriptionTransport extends OpenAITransport {
    constructor(fetchImplementation, { WebSocket, policy } = {}) {
        const send = fetchImplementation ?? globalThis.fetch;
        super(async (url, options) => {
            try {
                if (url === OPENAI.responses && options.deadlineManaged && !fetchImplementation) {
                    return await timedResponsesPost(options);
                }
                return await send(url, options);
            } catch (error) {
                if (error?.name === 'TimeoutError') throw new AdapterError('deadline_exceeded', 504);
                throw error;
            }
        });
        this.WebSocket = WebSocket;
        this.policy = transportPolicy(policy);
    }

    async models(accessToken, signal) {
        const deadline = AbortSignal.timeout(LIMITS.httpMilliseconds);
        const bounded = signal ? AbortSignal.any([deadline, signal]) : deadline;
        bounded.throwIfAborted();
        const response = await this.request(OPENAI.models, {
            headers: { authorization: 'Bearer ' + accessToken }, signal: bounded,
        });
        await checkResponse(response, bounded);
        const catalog = await readBoundedJson(response, bounded);
        requireCondition(Array.isArray(catalog?.models) && catalog.models.length <= 4096, 'malformed_response', 502);
        const seen = new Set();
        return catalog.models.filter(row => row?.visibility === 'list').map(row => catalogEntry(row, seen));
    }

    async generate(accessToken, request, signal, { policy = this.policy, onTransport, deadlineManaged = false } = {}) {
        signal?.throwIfAborted();
        requireCondition(request?.store === false && request.stream === true && Array.isArray(request.input), 'invalid_request');
        if (request.previous_response_id !== undefined) {
            throw new LocalResponsesBridgeError('Submit history in full or use a verified socket session.');
        }
        if (transportPolicy(policy) === 'prefer-websocket') {
            const upstream = await fullInputSocket(this.WebSocket, accessToken, request, signal, deadlineManaged);
            if (upstream) { onTransport?.('websocket'); return upstream; }
            signal?.throwIfAborted();
        }
        onTransport?.('http');
        const response = await this.request(OPENAI.responses, {
            method: 'POST', headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
            body: JSON.stringify(request), signal, deadlineManaged,
        });
        return checkResponse(response, signal);
    }
}
