const API_BASE = 'https://api.voyageai.com/v1';
const API_ORIGIN = 'https://api.voyageai.com';
const FILE_LIST_OPTIONS = ['purpose', 'limit', 'order', 'after'];
const BATCH_LIST_OPTIONS = ['limit', 'after'];

function httpFault(status) {
    if (status === 401) return ['unauthorized', 'Check or replace the Voyage API key.'];
    if (status === 403) return ['forbidden', 'Check account access to the requested model or resource.'];
    if (status === 429) return ['rate-limited', 'Check the account quota and rate limit before trying again.'];
    if (status >= 500 && status < 600) return ['service-error', 'Check Voyage service availability and try again later.'];
    if (status >= 400 && status < 500) return ['bad-request', 'Check the request parameters and resource identifiers.'];
    return ['http-error', 'Check the connection and Voyage service status.'];
}

export class VoyageApiError extends Error {
    constructor(message, { operation, kind, status = null, remoteOutcome = 'unknown' }) {
        const [code, advice] = kind === 'http' ? httpFault(status) : [kind, null];
        super(advice ? `${message} ${advice}` : message);
        this.faultCode = code;
        this.name = 'VoyageApiError';
        this.operation = operation;
        this.kind = kind;
        this.status = status;
        this.remoteOutcome = remoteOutcome;
    }
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function discardResponseBody(response) {
    try {
        const pending = response?.body?.cancel?.();
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {
        // The HTTP failure remains the useful result even if stream cleanup fails.
    }
}

function validateTimeout(timeoutMs) {
    if (timeoutMs !== null && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)) {
        throw new TypeError('Voyage timeout must be 1–2147483647 milliseconds or null.');
    }
}

function combineSignal(signal, timeoutMs) {
    if (signal !== undefined && signal !== null && (typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function')) {
        throw new TypeError('Operation signal must be an AbortSignal.');
    }
    const timeoutSignal = timeoutMs === null ? null : AbortSignal.timeout(timeoutMs);
    if (signal && timeoutSignal) return { signal: AbortSignal.any([signal, timeoutSignal]), timeoutSignal };
    return { signal: signal || timeoutSignal || undefined, timeoutSignal };
}

function throwAbort(operation, method, signal, timeoutSignal, timeoutMs, requestSent = false) {
    if (timeoutSignal?.aborted) {
        throw new VoyageApiError(`Voyage ${operation} timed out after ${timeoutMs} milliseconds; the remote outcome may be unknown.`, {
            operation, kind: 'timeout', remoteOutcome: method === 'GET' ? 'not-applicable' : requestSent ? 'unknown' : 'not-sent',
        });
    }
    if (signal?.aborted) {
        throw new VoyageApiError(`Voyage ${operation} was aborted; the remote outcome may be unknown.`, {
            operation, kind: 'aborted', remoteOutcome: method === 'GET' ? 'not-applicable' : requestSent ? 'unknown' : 'not-sent',
        });
    }
}

function assertIdentifier(id, label) {
    if (typeof id !== 'string' || id.length === 0 || id === '.' || id === '..' || /[\\/?#\u0000-\u001f\u007f]/u.test(id)) {
        throw new TypeError(`${label} must be a non-empty path-segment value.`);
    }
    return encodeURIComponent(id);
}

function assertOptions(options, label) {
    if (!isRecord(options)) throw new TypeError(`${label} options must be an object.`);
}

function queryOptions(options, allowed, label) {
    assertOptions(options, label);
    for (const key of Object.keys(options)) {
        if (!allowed.includes(key)) throw new TypeError(`Unsupported ${label} option: ${key}.`);
    }
    const query = {};
    for (const key of allowed) {
        const value = options[key];
        if (value === undefined || value === null) continue;
        if (key === 'limit' && typeof value !== 'number') throw new TypeError(`${label} ${key} must be a number.`);
        if (key !== 'limit' && typeof value !== 'string') throw new TypeError(`${label} ${key} must be a string.`);
        if (key === 'limit' && !Number.isSafeInteger(value)) throw new TypeError(`${label} ${key} must be a safe integer.`);
        query[key] = value;
    }
    return query;
}

function validateContextualizedOptions(options) {
    assertOptions(options, 'Contextualized embeddings');
    if (Object.hasOwn(options, 'chunk_fn')) {
        throw new TypeError('chunk_fn is a client-side SDK option. Pre-chunk inputs before calling the REST client.');
    }
    if (options.enable_auto_chunking !== undefined && typeof options.enable_auto_chunking !== 'boolean') {
        throw new TypeError('enable_auto_chunking must be a boolean.');
    }
    if (options.enable_auto_chunking === true) {
        if (options.input_type !== 'document') throw new TypeError('Automatic chunking requires input_type document.');
        if (!Array.isArray(options.inputs) || !options.inputs.every(input => typeof input === 'string')) {
            throw new TypeError('Automatic chunking requires a flat list of document strings.');
        }
        const chunkSize = options.chunk_size ?? 512;
        const chunkOverlap = options.chunk_overlap ?? 0;
        if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > 32_000) {
            throw new TypeError('chunk_size must be a positive integer no greater than 32000.');
        }
        if (!Number.isSafeInteger(chunkOverlap) || chunkOverlap < 0 || chunkOverlap >= chunkSize) {
            throw new TypeError('chunk_overlap must be a non-negative integer smaller than chunk_size.');
        }
    } else if (options.chunk_size !== undefined || options.chunk_overlap !== undefined) {
        throw new TypeError('chunk_size and chunk_overlap require enable_auto_chunking true.');
    }
}

function validateRerankResponse(payload) {
    if (!isRecord(payload) || !Array.isArray(payload.data) || !payload.data.every(item =>
        isRecord(item) && Number.isSafeInteger(item.index) && Number.isFinite(item.relevance_score) &&
        (item.document === undefined || typeof item.document === 'string'))) {
        throw new VoyageApiError('Voyage returned an invalid rerank response.', {
            operation: 'rerank', kind: 'invalid-response', remoteOutcome: 'unknown',
        });
    }
    return payload;
}

function validateEmbeddingListResponse(payload, operation, contextualized = false) {
    const validEmbedding = value => Array.isArray(value) || typeof value === 'string';
    const valid = isRecord(payload) && Array.isArray(payload.data) && payload.data.every(item => {
        if (!isRecord(item) || !Number.isSafeInteger(item.index)) return false;
        if (contextualized) {
            return Array.isArray(item.data) && item.data.every(chunk =>
                isRecord(chunk) && Number.isSafeInteger(chunk.index) && validEmbedding(chunk.embedding));
        }
        return payload.object === 'list' && item.object === 'embedding' && validEmbedding(item.embedding);
    });
    if (!valid) {
        throw new VoyageApiError(`Voyage returned an invalid ${operation} response.`, {
            operation, kind: 'invalid-response', remoteOutcome: 'unknown',
        });
    }
    return payload;
}

function validateIdentifiedResource(payload, operation, expectedObject, method, expectedId) {
    if (!isRecord(payload) || typeof payload.id !== 'string' || payload.id.length === 0 ||
        (expectedId !== undefined && payload.id !== expectedId) ||
        (payload.object !== undefined && payload.object !== expectedObject)) {
        throw new VoyageApiError(`Voyage returned an invalid ${operation} response.`, {
            operation, kind: 'invalid-response', remoteOutcome: method === 'GET' ? 'not-applicable' : 'unknown',
        });
    }
    return payload;
}

function validateResourceList(payload, operation, expectedObject) {
    if (!isRecord(payload) || payload.object !== 'list' || !Array.isArray(payload.data) ||
        !payload.data.every(item => isRecord(item) && typeof item.id === 'string' && item.id.length > 0 &&
            (item.object === undefined || item.object === expectedObject))) {
        throw new VoyageApiError(`Voyage returned an invalid ${operation} response.`, {
            operation, kind: 'invalid-response', remoteOutcome: 'not-applicable',
        });
    }
    return payload;
}

function requireJsonObject(payload, operation, method) {
    if (!isRecord(payload)) {
        throw new VoyageApiError(`Voyage ${operation} returned an invalid JSON object.`, {
            operation, kind: 'invalid-response', remoteOutcome: method === 'GET' ? 'not-applicable' : 'unknown',
        });
    }
    return payload;
}

export function createVoyageClient(key, { request = fetch, timeoutMs = 60_000, onUsage = null } = {}) {
    validateTimeout(timeoutMs);
    if (typeof request !== 'function') throw new TypeError('Voyage request must be a function.');
    if (onUsage !== null && typeof onUsage !== 'function') throw new TypeError('Usage observer must be a function or null.');

    function observe(operation, model, action) {
        const started = performance.now();
        return Promise.resolve().then(action).then(value => {
            try {
                onUsage?.({ operation, model, tokens: value?.usage?.total_tokens ?? null,
                    elapsedMs: performance.now() - started, failed: false });
            } catch { /* Optional metrics never affect the request. */ }
            return value;
        }, error => {
            try { onUsage?.({ operation, model, tokens: null, elapsedMs: performance.now() - started, failed: true }); } catch { /* Optional metrics never affect the request. */ }
            throw error;
        });
    }

    async function sendRequest(operation, path, {
        method = 'POST', body, formData = false, query, accept, responseType = 'json', signal,
    } = {}) {
        if (typeof key !== 'string' || key.length === 0) {
            throw new VoyageApiError('A Voyage API key is required.', {
                operation, kind: 'configuration', remoteOutcome: 'not-sent',
            });
        }
        const url = new URL(`${API_BASE}${path}`);
        if (url.origin !== API_ORIGIN || !url.pathname.startsWith('/v1/')) {
            throw new TypeError('Voyage requests must use the fixed API origin and versioned path.');
        }
        for (const [name, value] of Object.entries(query || {})) url.searchParams.set(name, String(value));
        const { signal: requestSignal, timeoutSignal } = combineSignal(signal, timeoutMs);
        throwAbort(operation, method, signal, timeoutSignal, timeoutMs);
        const headers = { Authorization: `Bearer ${key}` };
        if (accept) headers.Accept = accept;
        const requestOptions = { method, redirect: 'error', headers, ...(requestSignal ? { signal: requestSignal } : {}) };
        if (body !== undefined) {
            if (formData) requestOptions.body = body;
            else {
                try { requestOptions.body = JSON.stringify(body); } catch { throw new TypeError('Voyage request options must be JSON serializable.'); }
                headers['Content-Type'] = 'application/json';
            }
        }
        let response;
        try {
            response = await request(url.toString(), requestOptions);
        } catch (error) {
            throwAbort(operation, method, signal, timeoutSignal, timeoutMs, true);
            if (error?.name === 'TimeoutError') {
                throw new VoyageApiError(`Voyage ${operation} timed out; the remote outcome may be unknown.`, {
                    operation, kind: 'timeout', remoteOutcome: method === 'GET' ? 'not-applicable' : 'unknown',
                });
            }
            throw new VoyageApiError(`Voyage ${operation} request could not be completed; the remote outcome may be unknown.`, {
                operation, kind: 'transport', remoteOutcome: method === 'GET' ? 'not-applicable' : 'unknown',
            });
        }
        throwAbort(operation, method, signal, timeoutSignal, timeoutMs, true);
        if (!response || typeof response.ok !== 'boolean' || !Number.isSafeInteger(response.status)) {
            throw new VoyageApiError(`Voyage ${operation} returned an invalid HTTP response.`, {
                operation, kind: 'invalid-response', remoteOutcome: method === 'GET' ? 'not-applicable' : 'unknown',
            });
        }
        if (!response.ok) {
            discardResponseBody(response);
            throw new VoyageApiError(`Voyage returned HTTP ${response.status} for ${operation}.`, {
                operation, kind: 'http', status: response.status,
                remoteOutcome: method === 'GET' ? 'not-applicable' : response.status >= 500 ? 'unknown' : 'not-applied',
            });
        }
        if (responseType === 'content') {
            let text;
            try { text = await response.text(); } catch {
                throwAbort(operation, method, signal, timeoutSignal, timeoutMs, true);
                throw new VoyageApiError(`Voyage ${operation} returned unreadable content.`, {
                    operation, kind: 'invalid-response', status: response.status,
                    remoteOutcome: method === 'GET' ? 'not-applicable' : 'unknown',
                });
            }
            throwAbort(operation, method, signal, timeoutSignal, timeoutMs, true);
            if (accept === 'text/plain') return text;
            const contentType = response.headers?.get?.('content-type') || accept || '';
            if (contentType.split(';')[0].trim().toLowerCase() !== 'application/json') return text;
            try { return JSON.parse(text); } catch {
                // Batch downloads can contain multiple JSON records with a JSON media type.
                const lines = text.trimEnd().split(/\r?\n/u);
                if (lines.length > 1 && lines.every(line => {
                    try { return isRecord(JSON.parse(line)); } catch { return false; }
                })) return text;
                throw new VoyageApiError(`Voyage ${operation} returned invalid JSON content.`, {
                    operation, kind: 'invalid-response', status: response.status, remoteOutcome: 'not-applicable',
                });
            }
        }
        let payload;
        try { payload = await response.json(); } catch {
            throwAbort(operation, method, signal, timeoutSignal, timeoutMs, true);
            throw new VoyageApiError(`Voyage ${operation} returned unreadable JSON.`, {
                operation, kind: 'invalid-response', status: response.status,
                remoteOutcome: method === 'GET' ? 'not-applicable' : 'unknown',
            });
        }
        throwAbort(operation, method, signal, timeoutSignal, timeoutMs, true);
        return requireJsonObject(payload, operation, method);
    }

    const sendInference = (operation, path, options, operationOptions, contextualized = false) => {
        assertOptions(options, operation);
        return sendRequest(operation, path, { body: options, signal: operationOptions?.signal })
            .then(payload => validateEmbeddingListResponse(payload, operation, contextualized));
    };

    const fileIdPath = id => `/files/${assertIdentifier(id, 'File ID')}`;
    const batchIdPath = id => `/batches/${assertIdentifier(id, 'Batch ID')}`;

    return Object.freeze({
        embeddings(options, operationOptions) {
            return observe('embeddings', options?.model, () => sendInference('embeddings', '/embeddings', options, operationOptions));
        },
        contextualizedEmbeddings(options, operationOptions) {
            validateContextualizedOptions(options);
            return observe('contextualized embeddings', options?.model,
                () => sendInference('contextualized embeddings', '/contextualizedembeddings', options, operationOptions, true));
        },
        multimodalEmbeddings(options, operationOptions) {
            return observe('multimodal embeddings', options?.model,
                () => sendInference('multimodal embeddings', '/multimodalembeddings', options, operationOptions));
        },
        rerank(options, operationOptions) {
            assertOptions(options, 'Rerank');
            return observe('rerank', options?.model,
                () => sendRequest('rerank', '/rerank', { body: options, signal: operationOptions?.signal }).then(validateRerankResponse));
        },
        uploadFile({ file, filename = file?.name, purpose = 'batch' } = {}, operationOptions) {
            if (typeof Blob === 'undefined' || !(file instanceof Blob)) throw new TypeError('Voyage file must be a Blob or File.');
            if (typeof filename !== 'string' || filename.length === 0) throw new TypeError('Voyage file name must be a non-empty string.');
            if (purpose !== 'batch') throw new TypeError('Voyage file purpose must be batch.');
            const form = new FormData();
            form.set('purpose', purpose);
            form.set('file', file, filename);
            return sendRequest('file upload', '/files', { method: 'POST', body: form, formData: true, signal: operationOptions?.signal })
                .then(payload => validateIdentifiedResource(payload, 'file upload', 'file', 'POST'));
        },
        listFiles(options = {}, operationOptions) {
            const query = queryOptions(options, FILE_LIST_OPTIONS, 'file list');
            if (query.limit !== undefined && (query.limit < 1 || query.limit > 10_000)) throw new TypeError('File list limit must be from 1 through 10000.');
            if (query.order !== undefined && !['asc', 'desc'].includes(query.order)) throw new TypeError('File list order must be asc or desc.');
            return sendRequest('file list', '/files', { method: 'GET', query, signal: operationOptions?.signal })
                .then(payload => validateResourceList(payload, 'file list', 'file'));
        },
        retrieveFile(fileId, operationOptions) {
            return sendRequest('file retrieval', fileIdPath(fileId), { method: 'GET', signal: operationOptions?.signal })
                .then(payload => validateIdentifiedResource(payload, 'file retrieval', 'file', 'GET', fileId));
        },
        deleteFile(fileId, operationOptions) {
            return sendRequest('file deletion', fileIdPath(fileId), { method: 'DELETE', signal: operationOptions?.signal })
                .then(payload => validateIdentifiedResource(payload, 'file deletion', 'file', 'DELETE', fileId));
        },
        retrieveFileContent(fileId, { signal, accept = 'application/json' } = {}) {
            if (!['application/json', 'text/plain'].includes(accept)) throw new TypeError('File content accept must be application/json or text/plain.');
            return sendRequest('file content retrieval', `${fileIdPath(fileId)}/content`, {
                method: 'GET', accept, responseType: 'content', signal,
            });
        },
        bulkDeleteFiles(options, operationOptions) {
            assertOptions(options, 'Bulk file deletion');
            if (!Array.isArray(options.file_ids) || options.file_ids.length === 0 || options.file_ids.some(id => typeof id !== 'string' || id.length === 0)) {
                throw new TypeError('Bulk file deletion requires one or more file IDs.');
            }
            return sendRequest('bulk file deletion', '/files/delete', { body: { file_ids: [...options.file_ids] }, signal: operationOptions?.signal });
        },
        createBatch(options, operationOptions) {
            assertOptions(options, 'Batch creation');
            return sendRequest('batch creation', '/batches', { body: options, signal: operationOptions?.signal })
                .then(payload => validateIdentifiedResource(payload, 'batch creation', 'batch', 'POST'));
        },
        listBatches(options = {}, operationOptions) {
            const query = queryOptions(options, BATCH_LIST_OPTIONS, 'batch list');
            if (query.limit !== undefined && (query.limit < 1 || query.limit > 100)) throw new TypeError('Batch list limit must be from 1 through 100.');
            return sendRequest('batch list', '/batches', { method: 'GET', query, signal: operationOptions?.signal })
                .then(payload => validateResourceList(payload, 'batch list', 'batch'));
        },
        retrieveBatch(batchId, operationOptions) {
            return sendRequest('batch retrieval', batchIdPath(batchId), { method: 'GET', signal: operationOptions?.signal })
                .then(payload => validateIdentifiedResource(payload, 'batch retrieval', 'batch', 'GET', batchId));
        },
        cancelBatch(batchId, operationOptions) {
            return sendRequest('batch cancellation', `${batchIdPath(batchId)}/cancel`, { method: 'POST', signal: operationOptions?.signal })
                .then(payload => validateIdentifiedResource(payload, 'batch cancellation', 'batch', 'POST', batchId));
        },
    });
}
