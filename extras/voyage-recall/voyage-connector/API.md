# Voyage API client

This module provides a Node 24 service-side client for the official Voyage REST API. It adds no package dependencies and does not expose credentials through browser code. The API reference index is [Voyage AI documentation](https://docs.voyageai.com/llms.txt), checked 2026-12-18.

In the source tree, import the client as shown below. From the assembled plugin directory, import the same export from `./index.mjs`.

```js
import { createVoyageClient } from '../src/service/voyage/api.mjs';

const client = createVoyageClient(apiKey, { timeoutMs: 60_000 });
const result = await client.rerank({
    query: 'A synthetic search question',
    documents: ['First candidate', 'Second candidate'],
    model: 'rerank-3-lite',
    top_k: 2,
    return_documents: true,
}, { signal });
```

The `apiKey` is supplied by the server-side caller. The client keeps it in a closure and adds it only to requests for the fixed `https://api.voyageai.com/v1` origin. It sets `redirect: 'error'`, accepts no alternate base URL, writes no logs, and does not include response bodies or raw transport exceptions in errors. Do not pass this client or the key to browser code.

`timeoutMs` defaults to 60,000. Use an integer from 1 to 2,147,483,647 milliseconds or `null` to disable the client deadline. Each operation accepts `{ signal }` as its second argument. `retrieveFileContent` accepts `{ signal, accept }`, where `accept` defaults to `application/json` and may also be `text/plain`. Calls use the injected `request` function when supplied, which supports isolated tests and server composition.

## Endpoint coverage

The client covers all 14 operations currently listed by the official API reference. Inference request objects are sent as JSON without rewriting model-specific fields. This keeps the provider's evolving model options available to the caller.

| Official operation | Client method | Route | Request options |
| --- | --- | --- | --- |
| Text embeddings | `embeddings(options, { signal })` | `POST /embeddings` | `input`, `model`, `input_type`, `truncation`, `output_dimension`, `output_dtype`, `encoding_format` |
| Contextualized chunk embeddings | `contextualizedEmbeddings(options, { signal })` | `POST /contextualizedembeddings` | `inputs` as pre-chunked arrays or flat document strings for auto-chunking, `model`, `input_type`, `output_dimension`, `output_dtype`, `encoding_format`, `enable_auto_chunking`, `chunk_size`, `chunk_overlap` |
| Multimodal embeddings | `multimodalEmbeddings(options, { signal })` | `POST /multimodalembeddings` | `inputs`, `model`, `input_type`, `truncation`, `output_encoding` |
| Rerank | `rerank(options, { signal })` | `POST /rerank` | `query`, `documents`, `model`, `top_k`, `return_documents`, `truncation` |
| Upload file | `uploadFile({ file, filename, purpose }, { signal })` | `POST /files` | Multipart file and `purpose: 'batch'`. `file` must be a Node `Blob` or `File`. `filename` defaults to `file.name`. |
| List files | `listFiles(options, { signal })` | `GET /files` | `purpose`, `limit` 1–10,000 (default 10,000), `order` `asc` or `desc` (default `desc`), `after` |
| Retrieve file | `retrieveFile(fileId, { signal })` | `GET /files/{file_id}` | File ID path segment |
| Delete file | `deleteFile(fileId, { signal })` | `DELETE /files/{file_id}` | File ID path segment |
| Retrieve file content | `retrieveFileContent(fileId, { signal, accept })` | `GET /files/{file_id}/content` | `accept` defaults to `application/json`, which returns parsed JSON when the response is JSON. Explicit `text/plain` returns text. |
| Bulk delete files | `bulkDeleteFiles({ file_ids }, { signal })` | `POST /files/delete` | One or more file IDs. Voyage documents this operation as all-or-nothing. |
| Create batch | `createBatch(options, { signal })` | `POST /batches` | `endpoint`, `input_file_id`, `completion_window`, `request_params`, optional `metadata` |
| List batches | `listBatches(options, { signal })` | `GET /batches` | `limit` 1–100 (default 20), `after` |
| Retrieve batch | `retrieveBatch(batchId, { signal })` | `GET /batches/{batch_id}` | Batch ID path segment |
| Cancel batch | `cancelBatch(batchId, { signal })` | `POST /batches/{batch_id}/cancel` | Batch ID path segment, no request body |

The response for JSON operations is returned in Voyage's native object shape. `rerank` returns the full object, including its `data`, model and usage fields. File content returns either the provider text or parsed JSON. The client checks response object/list structure and embedding or rerank item fields, while callers retain domain-specific checks.

## Inference options

Voyage applies its documented defaults when an option is omitted. The client leaves omitted options out of the request.

- Text embeddings default `input_type` to null, `truncation` to true, `output_dimension` to the selected model default, `output_dtype` to `float`, and `encoding_format` to null. `encoding_format: 'base64'` returns a base64 NumPy array whose element representation follows the dtype, using float32 for `float`, int8 for `int8` or `binary`, and uint8 for `uint8` or `ubinary`. The endpoint accepts a string or up to 1,000 text inputs.
- Contextualized embeddings default `input_type` to null, dimension to the selected model default, dtype to `float`, auto-chunking to false, chunk size to 512, and overlap to 0. `encoding_format` may be null or `base64`, with representation following the dtype. Auto-chunking accepts flat document strings only. The REST endpoint accepts up to 1,000 inputs and 16,000 chunks. The Python SDK's `chunk_fn` is local preprocessing and is not a REST field, so the client rejects it. Pass pre-chunked arrays instead.
- Multimodal embeddings default `input_type` to null, `truncation` to true and `output_encoding` to null. `output_encoding: 'base64'` returns base64 float32 embeddings. Image content supports PNG, JPEG, WebP and GIF, while video content supports MP4. Each image/video is limited to 20 MB and each image to 16 megapixels. Requests allow up to 1,000 inputs, 32,000 tokens per input and 320,000 tokens total. Image pixels count as 1 token per 560 pixels and video pixels as 1 token per 1,120 pixels.
- Rerank defaults `top_k` to null, `return_documents` to false and `truncation` to true. Voyage limits each request to 1,000 documents and applies model-specific query/document token limits.

For text embeddings, official model examples include `voyage-4-large`, `voyage-4`, `voyage-4-lite`, legacy `voyage-3`, `voyage-3-large`, `voyage-3.5`, `voyage-3.5-lite`, `voyage-code-3`, `voyage-finance-2` and `voyage-law-2`. `input_type` may be `query`, `document` or omitted. `output_dtype` supports `float`, `int8`, `uint8`, `binary` and `ubinary` where the selected model supports them. `encoding_format` may be `base64` or omitted. Check the [embeddings API](https://docs.voyageai.com/reference/embeddings-api) and [flexible dimensions and quantization guide](https://docs.voyageai.com/docs/flexible-dimensions-and-quantization) for the selected model's dimensions and data types.

Contextualized embeddings use nested `inputs`. Chunks in each inner array share document context. The current documented model is `voyage-context-4`, with `voyage-context-3` still accessible. The REST client passes through `enable_auto_chunking`, `chunk_size` and `chunk_overlap` and checks their basic combination rules. Auto-chunking requires flat document strings with `input_type: 'document'`, with chunk size at most 32,000 and overlap smaller than the size. The Python SDK's `chunk_fn` is a local callback, not a REST field, so this client rejects it and callers should provide pre-chunked arrays instead. Official input limits also include 1,000 inputs and 16,000 chunks. See [contextualized embeddings](https://docs.voyageai.com/reference/contextualized-embeddings-api) and the [contextualized chunk guide](https://docs.voyageai.com/docs/contextualized-chunk-embeddings).

Multimodal `content` items can be text, image URLs, base64 images, video URLs or base64 video. The documented model examples are `voyage-multimodal-3.5` and `voyage-multimodal-3`. URL and base64 forms for image/video are not mixed within one request. `output_encoding` may be `base64` or omitted. Official documented limits include up to 1,000 inputs, 20 MB for each image/video, at most 16 megapixels per image, and token limits derived from image/video pixels. When URLs are used, Voyage applies redirect limits, requires `content-length`, and respects `robots.txt`. See [multimodal embeddings](https://docs.voyageai.com/reference/multimodal-embeddings-api).

The [reranker guide](https://docs.voyageai.com/docs/reranker) lists `rerank-3` and `rerank-3-lite`. The connector also retains previous choices such as `rerank-2.5` and `rerank-2.5-lite`. `top_k` and `return_documents` are optional. `return_documents: true` includes source documents in the result. See [rerank](https://docs.voyageai.com/reference/reranker-api).

## Files and batches

To preserve the original formatting of single-record and multi-record JSONL results, request `accept: 'text/plain'`. The [batch guide](https://docs.voyageai.com/docs/batch-inference) describes the file format. An unexpected resource ID cannot confirm a retrieval, deletion or cancellation.

Upload accepts a `Blob` or `File` and lets `fetch` create the multipart boundary. It does not attempt to read, log or validate file contents. The caller must provide a correctly formatted JSONL file for batch use. Voyage batch lines use a unique `custom_id` and a `body`. Result ordering may differ from input order, so consumers should match by `custom_id`. See the [Files API](https://docs.voyageai.com/reference/upload-file), [file listing](https://docs.voyageai.com/reference/list-files), [file retrieval](https://docs.voyageai.com/reference/retrieve-file), [file content](https://docs.voyageai.com/reference/retrieve-file-content), [single deletion](https://docs.voyageai.com/reference/delete-file), [bulk deletion](https://docs.voyageai.com/reference/bulk-delete-files) and [Batch Inference guide](https://docs.voyageai.com/docs/batch-inference).

Batch creation currently supports `/v1/embeddings`, `/v1/contextualizedembeddings` and `/v1/rerank`. `request_params` supplies endpoint options other than the input data in the uploaded JSONL file. `model` is required there. `completion_window` is currently `12h`. Optional metadata supports at most 16 keys, with keys up to 64 characters and values up to 512 characters. The official guide labels Batch Inference public preview, so these details may change. Cancellation applies to batches in `validating` or `in_progress`; a successful cancellation request can first return `cancelling` while in-flight work finishes. See [create batch](https://docs.voyageai.com/reference/create-batch), [list batches](https://docs.voyageai.com/reference/list-batches), [retrieve batch](https://docs.voyageai.com/reference/retrieve-batch), [cancel batch](https://docs.voyageai.com/reference/cancel-batch) and the [Batch Inference guide](https://docs.voyageai.com/docs/batch-inference).

## Errors, cancellation and recovery

`VoyageApiError` exposes `operation`, `kind`, `faultCode`, `status` and `remoteOutcome`. Its message describes the operation and includes HTTP status and recovery guidance where applicable. Use `faultCode` for decisions. For example, `unauthorized` indicates a rejected credential, `forbidden` indicates an access problem and `rate-limited` covers rate or quota limits. No response body, request payload, credential or raw exception is attached.

- Local configuration/validation errors occur before dispatch. Missing credentials use `remoteOutcome: 'not-sent'`.
- A 4xx response is reported as `not-applied`. A 5xx response is `unknown` because the server may have acted before failing.
- A transport failure, timeout or caller abort after dispatch is `unknown` for submissions. A caller abort before dispatch is `not-sent`.
- A successful status with unreadable or malformed submission response is `unknown`.
- Retrieval operations use `not-applicable` when no remote state change was requested.

The client makes one request per call and never retries. For an unknown `createBatch`, list batches and inspect the batch's input file, endpoint, model and metadata before considering another submission. For an ambiguous upload, reconcile the file list using its name and batch purpose. For deletes, list or retrieve the affected file. For cancellation, retrieve the batch status. Inference and rerank results do not provide a server-side operation ID for reconciliation. Do not automatically resubmit these calls because completion or billing may be uncertain.

The existing `createVoyageEmbedder(key, request, { timeoutMs })` adapter now uses this client for contextualized embeddings. Its request still specifies 1,024-dimensional float vectors, and it retains `validateEmbeddingResponse` so indexes continue to require the established vector shape.
