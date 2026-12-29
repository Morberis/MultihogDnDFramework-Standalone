import { createVoyageClient, VoyageApiError } from './api.mjs';
import { DIMENSIONS, MODELS, UserError, validateEmbeddingResponse } from './core.mjs';

function retrievalFault(faultCode, message) {
    return Object.assign(new UserError(message), { faultCode });
}

export function createVoyageEmbedder(key, request = fetch, { timeoutMs = 60_000 } = {}) {
    if (timeoutMs !== null && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) {
        throw new TypeError('Embedding timeout must be a positive integer or null.');
    }
    const client = createVoyageClient(key, { request, timeoutMs });
    return async (chunks, inputType, model) => {
        if (!key) throw retrievalFault('configuration', 'Save a Voyage API key in the connector settings first.');
        if (!MODELS.includes(model) || !['query', 'document'].includes(inputType)) throw retrievalFault('configuration', 'Unsupported embedding request.');

        let payload;
        try {
            payload = await client.contextualizedEmbeddings({
                inputs: [chunks], model, input_type: inputType, output_dimension: DIMENSIONS, output_dtype: 'float',
            });
        } catch (error) {
            if (error instanceof VoyageApiError) {
                if (error.kind === 'timeout') {
                    const duration = timeoutMs === null ? '' : ` after ${timeoutMs} milliseconds`;
                    throw retrievalFault('timeout', `Voyage retrieval timed out${duration}. Existing indexes were preserved.`);
                }
                if (error.kind === 'http' || error.kind === 'aborted' || error.kind === 'configuration') {
                    throw retrievalFault(error.faultCode, error.message);
                }
                if (error.kind === 'invalid-response') {
                    throw retrievalFault('invalid-response', 'Voyage returned an unreadable response. Existing indexes were preserved.');
                }
            }
            throw retrievalFault('transport', 'The Voyage retrieval request could not be completed. Check the connection and server diagnostics. Existing indexes were preserved.');
        }
        try {
            return validateEmbeddingResponse(payload, chunks.length);
        } catch (error) {
            if (error instanceof UserError) throw retrievalFault('invalid-response', error.message);
            throw error;
        }
    };
}
