import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { stat } from 'node:fs/promises';

import { VoyageApiError } from '../src/service/voyage/api.mjs';
import { UserError } from '../src/service/voyage/core.mjs';
import { atomicJson, readJson, serialized } from '../src/service/voyage/storage.mjs';

const TEXT_FILE = 'semantic-text-library.json';
const VISUAL_FILE = 'visual-library.json';
const TEXT_MODELS = Object.freeze(['voyage-4', 'voyage-3']);
const VISUAL_MODELS = Object.freeze(['voyage-multimodal-3.5', 'voyage-multimodal-3']);
const DEFAULT_TEXT_MODEL = 'voyage-4';
const DEFAULT_VISUAL_MODEL = 'voyage-multimodal-3.5';
const TEXT_KINDS = new Set(['lore', 'character', 'ability', 'location', 'item', 'reference']);
const MAX_DOCUMENTS = 1000;
const MAX_DOCUMENT_CHARACTERS = 10_000;
const MAX_TOTAL_CHARACTERS = 1_000_000;
const MAX_IMAGES = 100;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 64 * 1024 * 1024;
const TEXT_BATCH_SIZE = 16;
const VISUAL_BATCH_SIZE = 4;
const RESULT_LIMIT = 8;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const activeRuns = new Set();

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isRevision(value) {
    return Number.isSafeInteger(value) && value >= 0;
}
function isUuid(value) {
    return typeof value === 'string' && UUID.test(value);
}
function isVector(value) {
    return Array.isArray(value) && value.length === 1024
        && value.every(component => typeof component === 'number' && Number.isFinite(component) && Math.abs(component) <= 1_000_000)
        && value.some(component => component !== 0);
}
function hash(value) {
    return createHash('sha256').update(value).digest('hex');
}
function textFingerprint(document) {
    return hash(JSON.stringify([document.generation, document.title, document.kind, document.text]));
}
function imageFingerprint(image) {
    return hash(JSON.stringify([image.generation, image.title, image.imageHash]));
}
function emptyTextStore() {
    return { schema: 1, revision: 0, contentRevision: 0, desiredModel: DEFAULT_TEXT_MODEL,
        documents: [], active: null, previous: null, pending: null };
}
function emptyVisualStore() {
    return { schema: 1, revision: 0, contentRevision: 0, desiredModel: DEFAULT_VISUAL_MODEL,
        activated: false, images: [], active: null, previous: null, pending: null };
}
function validateIndex(index, models, label) {
    if (index === null) return;
    if (!isRecord(index) || !models.includes(index.model) || !Array.isArray(index.rows) || !isRevision(index.contentRevision)) {
        throw new UserError('The saved ' + label + ' index is unrecognized. It was preserved.');
    }
}
function validatePending(pending, models, label) {
    if (pending === null) return;
    if (!isRecord(pending) || typeof pending.id !== 'string' || pending.id.length < 8 || !models.includes(pending.model)
        || !isRevision(pending.baseContentRevision) || typeof pending.credentialId !== 'string' || !pending.credentialId
        || !isRevision(pending.contextRevision) || !Array.isArray(pending.sources) || !Array.isArray(pending.vectors)
        || !isRevision(pending.nextIndex) || pending.nextIndex !== pending.vectors.length || pending.nextIndex > pending.sources.length) {
        throw new UserError('The saved ' + label + ' migration progress is unrecognized. The active index was preserved.');
    }
    const validSources = pending.sources.every(source => isRecord(source) && isUuid(source.id) && typeof source.fingerprint === 'string');
    const validVectors = pending.vectors.every(row => isRecord(row) && isUuid(row.id)
        && typeof row.fingerprint === 'string' && isVector(row.vector));
    const sourceIds = new Set(pending.sources.map(source => source.id));
    const vectorIds = new Set(pending.vectors.map(row => row.id));
    const aligned = pending.vectors.every((row, index) => row.id === pending.sources[index].id
        && row.fingerprint === pending.sources[index].fingerprint);
    if (!validSources || !validVectors || sourceIds.size !== pending.sources.length
        || vectorIds.size !== pending.vectors.length || !aligned) {
        pending.invalid = true;
    }
}
function validateTextStore(value) {
    if (!isRecord(value) || value.schema !== 1 || !isRevision(value.revision) || !isRevision(value.contentRevision)
        || !TEXT_MODELS.includes(value.desiredModel) || !Array.isArray(value.documents) || value.documents.length > MAX_DOCUMENTS) {
        throw new UserError('The saved text library is unrecognized. It was preserved.');
    }
    const ids = new Set();
    let characters = 0;
    for (const document of value.documents) {
        if (!isRecord(document) || !isUuid(document.id) || ids.has(document.id) || !isUuid(document.generation)
            || typeof document.title !== 'string' || document.title.length < 1 || document.title.length > 200
            || !TEXT_KINDS.has(document.kind) || typeof document.text !== 'string' || document.text.length < 1
            || document.text.length > MAX_DOCUMENT_CHARACTERS || typeof document.active !== 'boolean'
            || (document.priority !== undefined && (!Number.isInteger(document.priority) || document.priority < 0 || document.priority > 3))) {
            throw new UserError('The saved text library contains an invalid document. It was preserved.');
        }
        ids.add(document.id);
        characters += document.text.length;
    }
    if (characters > MAX_TOTAL_CHARACTERS) throw new UserError('The saved text library exceeds its supported size. It was preserved.');
    if (value.batchReceipts !== undefined && (!isRecord(value.batchReceipts) ||
        !Object.entries(value.batchReceipts).every(([id, value]) => isUuid(id) && typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)))) {
        throw new UserError('The batch publication record is invalid. The library was preserved.');
    }
    validateIndex(value.active, TEXT_MODELS, 'text');
    validateIndex(value.previous, TEXT_MODELS, 'text');
    validatePending(value.pending, TEXT_MODELS, 'text');
    return value;
}
function validateVisualStore(value) {
    if (!isRecord(value) || value.schema !== 1 || !isRevision(value.revision) || !isRevision(value.contentRevision)
        || !VISUAL_MODELS.includes(value.desiredModel) || typeof value.activated !== 'boolean'
        || !Array.isArray(value.images) || value.images.length > MAX_IMAGES) {
        throw new UserError('The saved visual library is unrecognized. It was preserved.');
    }
    const ids = new Set();
    let bytes = 0;
    for (const image of value.images) {
        if (!isRecord(image) || !isUuid(image.id) || ids.has(image.id) || !isUuid(image.generation)
            || typeof image.title !== 'string' || image.title.length < 1 || image.title.length > 200
            || typeof image.dataUri !== 'string' || typeof image.imageHash !== 'string'
            || (image.active !== undefined && typeof image.active !== 'boolean')
            || (image.priority !== undefined && (!Number.isInteger(image.priority) || image.priority < 0 || image.priority > 3))) {
            throw new UserError('The saved visual library contains an invalid image record. It was preserved.');
        }
        ids.add(image.id);
        bytes += Buffer.byteLength(image.dataUri, 'utf8');
    }
    if (bytes > MAX_TOTAL_IMAGE_BYTES * 1.4) throw new UserError('The saved visual library exceeds its supported size. It was preserved.');
    validateIndex(value.active, VISUAL_MODELS, 'visual');
    validateIndex(value.previous, VISUAL_MODELS, 'visual');
    validatePending(value.pending, VISUAL_MODELS, 'visual');
    return value;
}
function fileFor(ctx, kind) {
    return path.join(ctx.dir, kind === 'text' ? TEXT_FILE : VISUAL_FILE);
}
async function readStore(ctx, kind) {
    const store = await readJson(fileFor(ctx, kind), kind === 'text' ? emptyTextStore : emptyVisualStore);
    const validated = kind === 'text' ? validateTextStore(store) : validateVisualStore(store);
    for (const source of kind === 'text' ? validated.documents : validated.images) {
        source.priority ??= 0;
        source.active ??= true;
    }
    return validated;
}
async function checkContext(ctx) {
    if (!isRecord(ctx) || typeof ctx.dir !== 'string' || !path.isAbsolute(ctx.dir)
        || !isRecord(ctx.client) || typeof ctx.check !== 'function'
        || typeof ctx.credentialId !== 'string' || !ctx.credentialId || ctx.credentialId.length > 256 || !isRevision(ctx.revision)
        || (ctx.signal !== undefined && (!ctx.signal || typeof ctx.signal.throwIfAborted !== 'function'))) {
        throw new UserError('The Voyage library context is unavailable.');
    }
    if (ctx.signal?.aborted) throw new UserError('The Voyage library operation was cancelled. Its active index was preserved.');
    await ctx.check();
    if (ctx.signal?.aborted) throw new UserError('The Voyage library operation was cancelled. Its active index was preserved.');
}
async function exposed(operation) {
    try {
        return await operation();
    } catch (error) {
        if (error instanceof UserError || error instanceof VoyageApiError) throw error;
        if (typeof error?.publicMessage === 'string' && error.publicMessage.trim()) throw new UserError(error.publicMessage);
        throw new UserError('The Voyage library operation failed. Its active index was preserved.');
    }
}
function versionOf(textStore, visualStore) {
    return 't' + textStore.revision + '-v' + visualStore.revision;
}
function assertVersion(body, textStore, visualStore, kind) {
    const token = body?.version;
    const match = kind === 'text' ? /^t([0-9]+)(?:-v[0-9]+)?$/u.exec(token || '')
        : /^t[0-9]+-v([0-9]+)$/u.exec(token || '');
    const expected = kind === 'text' ? textStore.revision : visualStore.revision;
    if (!match || Number(match[1]) !== expected) throw new UserError('The Voyage library changed. Reload it before applying this action.');
}
async function readPair(ctx) {
    await checkContext(ctx);
    const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
    return { textStore, visualStore };
}
function eligibleRows(store, kind) {
    if (!store.active || !Array.isArray(store.active.rows)) return [];
    const sources = kind === 'text' ? store.documents : store.images;
    const vectors = new Map();
    for (const row of store.active.rows) {
        if (isRecord(row) && isUuid(row.id) && typeof row.fingerprint === 'string'
            && isVector(row.vector) && !vectors.has(row.id)) vectors.set(row.id, row);
    }
    return sources.flatMap(source => {
        if (source.active !== true) return [];
        const row = vectors.get(source.id);
        const fingerprint = kind === 'text' ? textFingerprint(source) : imageFingerprint(source);
        return row && row.fingerprint === fingerprint ? [{ document: kind === 'text' ? source : undefined,
            image: kind === 'visual' ? source : undefined, vector: row.vector }] : [];
    });
}
function viewProgress(store, kind) {
    if (store.pending?.invalid) return { status: 'invalid', model: store.pending.model || null,
        completed: store.pending.nextIndex || 0, total: store.pending.sources?.length || 0 };
    if (store.pending) return { status: 'pending', model: store.pending.model,
        completed: store.pending.nextIndex, total: store.pending.sources.length };
    const eligible = eligibleRows(store, kind).length;
    const total = (kind === 'text' ? store.documents : store.images).filter(item => item.active).length;
    if (kind === 'visual' && !store.activated) return { status: 'inactive', completed: eligible, total };
    if (eligible < total) return { status: total ? 'needs-migration' : 'empty', completed: eligible, total, requiresMigration: total > 0 };
    return { status: total ? 'ready' : 'empty', completed: eligible, total };
}
function makeView(textStore, visualStore) {
    return {
        version: versionOf(textStore, visualStore),
        documents: textStore.documents.map(({ id, text, kind, title, active, priority = 0 }) => ({ id, text, kind, title, active, priority })),
        images: visualStore.images.map(({ id, title, active = true, priority = 0 }) => ({ id, title, active, priority })),
        text: { model: textStore.active?.model || textStore.desiredModel || DEFAULT_TEXT_MODEL,
            previous: textStore.previous?.model || null, progress: viewProgress(textStore, 'text') },
        visual: { model: visualStore.active?.model || visualStore.desiredModel || DEFAULT_VISUAL_MODEL,
            previous: visualStore.previous?.model || null, progress: viewProgress(visualStore, 'visual'), enabled: visualStore.activated },
        models: { text: [...TEXT_MODELS], visual: [...VISUAL_MODELS] },
    };
}
function normalizeQuery(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 6000) {
        throw new UserError('Enter search text between 1 and 6000 characters.');
    }
    return value.trim();
}
function normalizeEmbeddingResponse(response, expected) {
    if (!isRecord(response) || !Array.isArray(response.data) || response.data.length !== expected) {
        throw new UserError('Voyage returned an incomplete library embedding. The active index was preserved.');
    }
    const vectors = new Array(expected);
    for (const item of response.data) {
        if (!isRecord(item) || !Number.isSafeInteger(item.index) || item.index < 0 || item.index >= expected
            || vectors[item.index] !== undefined || !isVector(item.embedding)) {
            throw new UserError('Voyage returned an invalid library embedding. The active index was preserved.');
        }
        vectors[item.index] = item.embedding;
    }
    if (vectors.some(vector => vector === undefined) || !vectors[0]?.length
        || vectors.some(vector => vector.length !== vectors[0].length)) {
        throw new UserError('Voyage returned an inconsistent library embedding. The active index was preserved.');
    }
    return vectors;
}
function cosineSimilarity(left, right) {
    if (!isVector(left) || !isVector(right) || left.length !== right.length) return null;
    let product = 0, leftLength = 0, rightLength = 0;
    for (let index = 0; index < left.length; index++) {
        product += left[index] * right[index];
        leftLength += left[index] * left[index];
        rightLength += right[index] * right[index];
    }
    const denominator = Math.sqrt(leftLength * rightLength);
    return denominator > 0 ? product / denominator : null;
}
function rankRows(queryVector, rows, kind, minimumScore = -1) {
    return rows.map(({ document, image, vector }) => {
        const score = cosineSimilarity(queryVector, vector);
        return score === null || score < minimumScore ? null : { id: kind === 'text' ? document.id : image.id,
            title: kind === 'text' ? document.title : image.title,
            priority: kind === 'text' ? document.priority ?? 0 : image.priority ?? 0,
            ...(kind === 'text' ? { text: document.text } : {}), score };
    }).filter(Boolean).sort((left, right) => right.priority - left.priority || right.score - left.score || left.id.localeCompare(right.id)).slice(0, RESULT_LIMIT);
}
async function invokeEmbedding(ctx, kind, model, inputs, inputType) {
    await checkContext(ctx);
    const method = kind === 'text' ? 'embeddings' : 'multimodalEmbeddings';
    if (typeof ctx.client[method] !== 'function') throw new UserError('The Voyage embedding client is unavailable.');
    let response;
    try {
        response = kind === 'text'
            ? await ctx.client.embeddings({ input: inputs, model, input_type: inputType }, { signal: ctx.signal })
            : await ctx.client.multimodalEmbeddings({ inputs, model, input_type: inputType }, { signal: ctx.signal });
    } catch (error) {
        if (error instanceof VoyageApiError || error instanceof UserError
            || (typeof error?.publicMessage === 'string' && error.publicMessage.trim())) throw error;
        throw new UserError('Voyage could not complete the library embedding. The active index was preserved.');
    }
    await checkContext(ctx);
    return response;
}
async function saveStore(ctx, kind, store) {
    await checkContext(ctx);
    await atomicJson(fileFor(ctx, kind), store, { signal: ctx.signal,
        isCurrent: async () => { await checkContext(ctx); return true; } });
}
function currentSources(store, kind, references) {
    const values = kind === 'text' ? store.documents : store.images;
    const sourceMap = new Map(values.map(source => [source.id, source]));
    return references.map(reference => {
        const source = sourceMap.get(reference.id);
        if (!source || source.active !== true) {
            throw new UserError('The library changed during migration. The active index was preserved.');
        }
        const fingerprint = kind === 'text' ? textFingerprint(source) : imageFingerprint(source);
        if (fingerprint !== reference.fingerprint) {
            throw new UserError('The library changed during migration. The active index was preserved.');
        }
        return source;
    });
}
function textInput(document) {
    return 'Title: ' + document.title + '\nKind: ' + document.kind + '\n\n' + document.text;
}
function parseImageDataUri(dataUri) {
    if (typeof dataUri !== 'string' || dataUri.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 64) {
        throw new UserError('Choose a PNG or JPEG image no larger than 4 MB.');
    }
    const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/u.exec(dataUri);
    if (!match || match[2].length % 4 !== 0) throw new UserError('Choose a valid PNG or JPEG base64 image.');
    const bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== match[2]) {
        throw new UserError('Choose a valid PNG or JPEG image no larger than 4 MB.');
    }
    const mimeType = 'image/' + match[1];
    let width = 0, height = 0;
    if (mimeType === 'image/png') {
        const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
        if (bytes.length < 45 || !bytes.subarray(0, 8).equals(signature)) {
            throw new UserError('The PNG image failed local format validation.');
        }
        let offset = 8, sawHeader = false, sawData = false, sawEnd = false;
        while (offset + 12 <= bytes.length) {
            const length = bytes.readUInt32BE(offset);
            const type = bytes.toString('ascii', offset + 4, offset + 8);
            const next = offset + 12 + length;
            if (next > bytes.length) throw new UserError('The PNG image failed local format validation.');
            if (!sawHeader) {
                if (type !== 'IHDR' || length !== 13) throw new UserError('The PNG image failed local format validation.');
                width = bytes.readUInt32BE(offset + 8);
                height = bytes.readUInt32BE(offset + 12);
                sawHeader = true;
            } else if (type === 'IHDR') {
                throw new UserError('The PNG image failed local format validation.');
            }
            if (type === 'IDAT') sawData = true;
            if (type === 'IEND') {
                if (length !== 0 || next !== bytes.length) throw new UserError('The PNG image failed local format validation.');
                sawEnd = true;
                break;
            }
            offset = next;
        }
        if (!sawHeader || !sawData || !sawEnd) throw new UserError('The PNG image failed local format validation.');
    } else {
        if (bytes.length < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8
            || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
            throw new UserError('The JPEG image failed local format validation.');
        }
        const frames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
        let offset = 2, sawFrame = false, sawScan = false;
        while (offset < bytes.length - 2) {
            if (bytes[offset] !== 0xff) throw new UserError('The JPEG image failed local format validation.');
            while (offset < bytes.length && bytes[offset] === 0xff) offset++;
            const marker = bytes[offset++];
            if (marker === 0xd9) break;
            if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
            if (offset + 2 > bytes.length) throw new UserError('The JPEG image failed local format validation.');
            const length = bytes.readUInt16BE(offset);
            if (length < 2 || offset + length > bytes.length) throw new UserError('The JPEG image failed local format validation.');
            if (frames.has(marker)) {
                if (length < 7) throw new UserError('The JPEG image failed local format validation.');
                height = bytes.readUInt16BE(offset + 3);
                width = bytes.readUInt16BE(offset + 5);
                sawFrame = true;
            }
            if (marker === 0xda) {
                sawScan = true;
                break;
            }
            offset += length;
        }
        if (!sawFrame || !sawScan) throw new UserError('The JPEG image failed local format validation.');
    }
    if (!width || !height || width * height > 16_000_000) {
        throw new UserError('Images must have valid dimensions and stay within 16 megapixels.');
    }
    return { bytes, mimeType, width, height };
}
function assertImageTotal(images) {
    if (images.reduce((sum, image) => sum + Buffer.byteLength(image.dataUri, 'utf8'), 0) > MAX_TOTAL_IMAGE_BYTES * 1.4) {
        throw new UserError('The visual library is limited to 64 MB of image data.');
    }
}
function migrationKey(ctx, kind) {
    return path.resolve(ctx.dir) + ':' + kind;
}
async function beginMigration(ctx, kind, body) {
    const models = kind === 'text' ? TEXT_MODELS : VISUAL_MODELS;
    if (!models.includes(body.model)) throw new UserError('Select a supported ' + kind + ' embedding model.');
    if (body.confirmed !== true) throw new UserError('Confirm the ' + kind + ' library migration before sending its content to Voyage.');
    const key = migrationKey(ctx, kind);
    if (activeRuns.has(key)) throw new UserError('A ' + kind + ' library migration is already running.');
    activeRuns.add(key);
    try {
        const started = await serialized(fileFor(ctx, kind), async () => {
            await checkContext(ctx);
            const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
            assertVersion(body, textStore, visualStore, kind);
            const store = kind === 'text' ? textStore : visualStore;
            if (store.pending) throw new UserError('Resume or roll back the pending ' + kind + ' migration first.');
            const sources = kind === 'text'
                ? store.documents.filter(document => document.active).map(document => ({ id: document.id, fingerprint: textFingerprint(document) }))
                : store.images.filter(image => image.active).map(image => ({ id: image.id, fingerprint: imageFingerprint(image) }));
            store.desiredModel = body.model;
            store.pending = { id: randomUUID(), model: body.model, baseContentRevision: store.contentRevision,
                credentialId: ctx.credentialId, contextRevision: ctx.revision, sources, vectors: [], nextIndex: 0 };
            store.revision++;
            await saveStore(ctx, kind, store);
            return store.pending.id;
        });
        return await runMigration(ctx, kind, started);
    } finally {
        activeRuns.delete(key);
    }
}
async function resumeMigration(ctx, kind, body) {
    const key = migrationKey(ctx, kind);
    if (activeRuns.has(key)) throw new UserError('A ' + kind + ' library migration is already running.');
    activeRuns.add(key);
    try {
        const runId = await serialized(fileFor(ctx, kind), async () => {
            await checkContext(ctx);
            const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
            assertVersion(body, textStore, visualStore, kind);
            const store = kind === 'text' ? textStore : visualStore;
            if (!store.pending) throw new UserError('There is no interrupted ' + kind + ' migration to resume.');
            if (store.pending.credentialId !== ctx.credentialId || store.pending.contextRevision !== ctx.revision) {
                throw new UserError('The saved migration belongs to different Voyage settings. Roll it back before starting a new migration.');
            }
            if (store.pending.baseContentRevision !== store.contentRevision) {
                throw new UserError('The ' + kind + ' library changed. Roll back the pending migration and start a fresh one.');
            }
            return store.pending.id;
        });
        return await runMigration(ctx, kind, runId);
    } finally {
        activeRuns.delete(key);
    }
}
async function runMigration(ctx, kind, runId) {
    const batchSize = kind === 'text' ? TEXT_BATCH_SIZE : VISUAL_BATCH_SIZE;
    for (;;) {
        const batch = await serialized(fileFor(ctx, kind), async () => {
            await checkContext(ctx);
            const store = await readStore(ctx, kind);
            const pending = store.pending;
            if (!pending || pending.invalid || pending.id !== runId || pending.baseContentRevision !== store.contentRevision
                || pending.credentialId !== ctx.credentialId || pending.contextRevision !== ctx.revision) {
                throw new UserError('The ' + kind + ' library changed during migration. The active index was preserved.');
            }
            if (pending.nextIndex >= pending.sources.length) return { done: true };
            const start = pending.nextIndex;
            const references = pending.sources.slice(start, start + batchSize);
            const sources = currentSources(store, kind, references);
            const inputs = kind === 'text' ? sources.map(textInput) : sources.map(image => {
                parseImageDataUri(image.dataUri);
                return { content: [{ type: 'text', text: image.title },
                    { type: 'image_base64', image_base64: image.dataUri }] };
            });
            return { done: false, start, references, model: pending.model, inputs };
        });
        if (batch.done) break;
        const response = await invokeEmbedding(ctx, kind, batch.model, batch.inputs, 'document');
        if (response.model !== undefined && response.model !== batch.model) {
            throw new UserError('Voyage returned embeddings from a different model. The active index was preserved.');
        }
        const vectors = normalizeEmbeddingResponse(response, batch.inputs.length);
        await serialized(fileFor(ctx, kind), async () => {
            await checkContext(ctx);
            const store = await readStore(ctx, kind);
            const pending = store.pending;
            if (!pending || pending.invalid || pending.id !== runId || pending.baseContentRevision !== store.contentRevision
                || pending.credentialId !== ctx.credentialId || pending.contextRevision !== ctx.revision
                || pending.nextIndex !== batch.start) {
                throw new UserError('The ' + kind + ' library changed during migration. The active index was preserved.');
            }
            pending.vectors.push(...batch.references.map((reference, index) => ({
                id: reference.id, fingerprint: reference.fingerprint, vector: vectors[index],
            })));
            pending.nextIndex += batch.references.length;
            await saveStore(ctx, kind, store);
        });
    }
    return serialized(fileFor(ctx, kind), async () => {
        await checkContext(ctx);
        const store = await readStore(ctx, kind);
        const pending = store.pending;
        if (!pending || pending.invalid || pending.id !== runId || pending.nextIndex !== pending.sources.length
            || pending.baseContentRevision !== store.contentRevision || pending.credentialId !== ctx.credentialId
            || pending.contextRevision !== ctx.revision) {
            throw new UserError('The ' + kind + ' library changed during migration. The active index was preserved.');
        }
        store.previous = store.active;
        store.active = { model: pending.model, contentRevision: store.contentRevision, rows: pending.vectors };
        store.desiredModel = pending.model;
        if (kind === 'visual') store.activated = true;
        store.pending = null;
        store.revision++;
        await saveStore(ctx, kind, store);
        const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        return makeView(textStore, visualStore);
    });
}
async function rollback(ctx, kind, body) {
    return serialized(fileFor(ctx, kind), async () => {
        await checkContext(ctx);
        const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        assertVersion(body, textStore, visualStore, kind);
        const store = kind === 'text' ? textStore : visualStore;
        if (store.pending) {
            store.pending = null;
            store.desiredModel = store.active?.model || (kind === 'text' ? DEFAULT_TEXT_MODEL : DEFAULT_VISUAL_MODEL);
        } else if (store.previous) {
            const current = store.active;
            store.active = store.previous;
            store.previous = current;
            store.desiredModel = store.active?.model || (kind === 'text' ? DEFAULT_TEXT_MODEL : DEFAULT_VISUAL_MODEL);
        } else {
            throw new UserError('There is no ' + kind + ' migration to roll back.');
        }
        store.revision++;
        await saveStore(ctx, kind, store);
        const [nextText, nextVisual] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        return makeView(nextText, nextVisual);
    });
}
async function mutateDocument(ctx, body) {
    const kind = 'text';
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const existing = body.id === undefined ? null : (await readStore(ctx, kind)).documents.find(item => item.id === body.id) ?? null;
    const priority = body.priority ?? existing?.priority ?? 0;
    if (!title || title.length > 200 || !text || text.length > MAX_DOCUMENT_CHARACTERS
        || !TEXT_KINDS.has(body.kind) || typeof body.active !== 'boolean'
        || !Number.isInteger(priority) || priority < 0 || priority > 3) {
        throw new UserError('Provide a title, supported document kind, text, and active state.');
    }
    const id = body.id === undefined ? randomUUID() : body.id;
    if (!isUuid(id)) throw new UserError('The text document identity is invalid.');
    return serialized(fileFor(ctx, kind), async () => {
        await checkContext(ctx);
        const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        assertVersion(body, textStore, visualStore, kind);
        const previous = textStore.documents.find(item => item.id === id);
        const unchanged = previous && previous.title === title && previous.kind === body.kind && previous.text === text;
        const document = { id, generation: unchanged ? previous.generation : randomUUID(), title, kind: body.kind,
            text, active: body.active, priority };
        textStore.documents = textStore.documents.some(item => item.id === id)
            ? textStore.documents.map(item => item.id === id ? document : item)
            : [...textStore.documents, document];
        if (textStore.documents.length > MAX_DOCUMENTS
            || textStore.documents.reduce((sum, item) => sum + item.text.length, 0) > MAX_TOTAL_CHARACTERS) {
            throw new UserError('The text library is limited to 1000 documents and 1 MB of text.');
        }
        textStore.contentRevision++;
        textStore.pending = null;
        textStore.revision++;
        await saveStore(ctx, kind, textStore);
        const [nextText, nextVisual] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        return makeView(nextText, nextVisual);
    });
}
async function removeDocument(ctx, body) {
    const kind = 'text';
    if (!isUuid(body.id)) throw new UserError('Select a valid text document.');
    return serialized(fileFor(ctx, kind), async () => {
        await checkContext(ctx);
        const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        assertVersion(body, textStore, visualStore, kind);
        const documents = textStore.documents.filter(document => document.id !== body.id);
        if (documents.length === textStore.documents.length) throw new UserError('That text document is no longer in the library.');
        textStore.documents = documents;
        textStore.contentRevision++;
        textStore.pending = null;
        textStore.revision++;
        await saveStore(ctx, kind, textStore);
        const [nextText, nextVisual] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        return makeView(nextText, nextVisual);
    });
}
async function addImage(ctx, body) {
    const kind = 'visual';
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (body.confirmed !== true) throw new UserError('Confirm the local image before adding it to the visual library.');
    if (!title || title.length > 200) throw new UserError('Provide an image title of at most 200 characters.');
    const parsed = parseImageDataUri(body.image);
    const priority = body.priority ?? 0;
    if (!Number.isInteger(priority) || priority < 0 || priority > 3) throw new UserError('Image priority must be from 0 to 3.');
    const image = { id: randomUUID(), generation: randomUUID(), title, dataUri: body.image, imageHash: hash(parsed.bytes), active: true, priority };
    return serialized(fileFor(ctx, kind), async () => {
        await checkContext(ctx);
        const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        assertVersion(body, textStore, visualStore, kind);
        if (visualStore.images.length >= MAX_IMAGES) throw new UserError('The visual library is limited to 100 images.');
        visualStore.images = [...visualStore.images, image];
        assertImageTotal(visualStore.images);
        visualStore.contentRevision++;
        visualStore.pending = null;
        visualStore.revision++;
        await saveStore(ctx, kind, visualStore);
        const [nextText, nextVisual] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        return makeView(nextText, nextVisual);
    });
}
async function removeImage(ctx, body) {
    const kind = 'visual';
    if (!isUuid(body.id)) throw new UserError('Select a valid visual library image.');
    return serialized(fileFor(ctx, kind), async () => {
        await checkContext(ctx);
        const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        assertVersion(body, textStore, visualStore, kind);
        const images = visualStore.images.filter(image => image.id !== body.id);
        if (images.length === visualStore.images.length) throw new UserError('That visual library image is no longer available.');
        visualStore.images = images;
        visualStore.contentRevision++;
        visualStore.pending = null;
        visualStore.revision++;
        await saveStore(ctx, kind, visualStore);
        const [nextText, nextVisual] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        return makeView(nextText, nextVisual);
    });
}
async function configureSource(ctx, kind, body) {
    const id = body.id;
    if (!isUuid(id) || !['active', 'priority'].some(key => key in body)
        || ('active' in body && typeof body.active !== 'boolean')
        || ('priority' in body && (!Number.isInteger(body.priority) || body.priority < 0 || body.priority > 3))) {
        throw new UserError('Choose a valid source and an active state or priority from 0 to 3.');
    }
    return serialized(fileFor(ctx, kind), async () => {
        await checkContext(ctx);
        const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        assertVersion(body, textStore, visualStore, kind);
        const store = kind === 'text' ? textStore : visualStore;
        const sources = kind === 'text' ? store.documents : store.images;
        const source = sources.find(item => item.id === id);
        if (!source) throw new UserError('That ' + kind + ' source is no longer available.');
        if ('active' in body)source.active = body.active;
        if (kind === 'visual' && source.active === false) {
            // Older software did not check the active flag for images. Neither index should return the image on rollback.
            for (const index of [store.active, store.previous]) {
                if (index) index.rows = index.rows.filter(row => row.id !== id);
            }
        }
        if ('priority' in body)source.priority = body.priority;
        store.contentRevision++;
        store.pending = null;
        store.revision++;
        await saveStore(ctx, kind, store);
        return makeView(await readStore(ctx, 'text'), await readStore(ctx, 'visual'));
    });
}
async function clearIndex(ctx, kind, body) {
    if (body.confirmed !== true) throw new UserError('Confirm clearing the derived ' + kind + ' index. Original source records will be kept.');
    return serialized(fileFor(ctx, kind), async () => {
        await checkContext(ctx);
        const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
        assertVersion(body, textStore, visualStore, kind);
        const store = kind === 'text' ? textStore : visualStore;
        store.active = null;
        store.previous = null;
        store.pending = null;
        store.revision++;
        await saveStore(ctx, kind, store);
        return makeView(await readStore(ctx, 'text'), await readStore(ctx, 'visual'));
    });
}
async function exportSources(ctx, kind, body) {
    const [textStore, visualStore] = await Promise.all([readStore(ctx, 'text'), readStore(ctx, 'visual')]);
    assertVersion(body, textStore, visualStore, kind);
    const store = kind === 'text' ? textStore : visualStore;
    const filename = kind === 'text' ? 'voyage-text-library.json' : 'voyage-visual-library.json';
    const sources = kind === 'text'
        ? store.documents.map(({ id, title, kind, text, active, priority = 0 }) => ({ id, title, kind, text, active, priority }))
        : store.images.map(({ id, title, dataUri, active = true, priority = 0 }) => ({ id, title, dataUri, active, priority }));
    const bundle = { schema: 1, kind, sources };
    if (body.includeIndex === true) {
        // A rebuild may be partial. Only include rows that still match the current, active source.
        bundle.index = {
            model: store.active?.model ?? null,
            rows: eligibleRows(store, kind).map(({ document, image, vector }) => ({ id: (document ?? image).id, vector })),
        };
    }
    return { filename, mimeType: 'application/json', content: JSON.stringify(bundle), sourceCount: sources.length,
        sourceBytes: Buffer.byteLength(JSON.stringify(sources), 'utf8') };
}
async function searchTextLibrary(ctx, rawQuery, minimumScore = -1) {
    const query = normalizeQuery(rawQuery);
    const store = await readStore(ctx, 'text');
    const eligible = eligibleRows(store, 'text');
    if (!eligible.length) return { results: [], revision: store.revision };
    const model = store.active.model;
    const response = await invokeEmbedding(ctx, 'text', model, [query], 'query');
    if (response.model !== undefined && response.model !== model) {
        throw new UserError('Voyage returned a different search model.');
    }
    const queryVector = normalizeEmbeddingResponse(response, 1)[0];
    const current = await readStore(ctx, 'text');
    if (current.revision !== store.revision || current.active?.model !== model) {
        return { results: [], revision: current.revision };
    }
    return { results: rankRows(queryVector, eligibleRows(current, 'text'), 'text', minimumScore), revision: current.revision };
}
async function searchVisualLibrary(ctx, rawQuery) {
    const query = normalizeQuery(rawQuery);
    const store = await readStore(ctx, 'visual');
    if (!store.activated) throw new UserError('Visual search has not been explicitly activated for this save.');
    const eligible = eligibleRows(store, 'visual');
    if (!eligible.length) return { results: [], revision: store.revision };
    const model = store.active.model;
    const input = [{ content: [{ type: 'text', text: query }] }];
    const response = await invokeEmbedding(ctx, 'visual', model, input, 'query');
    if (response.model !== undefined && response.model !== model) throw new UserError('Voyage returned a different visual search model.');
    const queryVector = normalizeEmbeddingResponse(response, 1)[0];
    const current = await readStore(ctx, 'visual');
    if (current.revision !== store.revision || !current.activated || current.active?.model !== model) {
        return { results: [], revision: current.revision };
    }
    return { results: rankRows(queryVector, eligibleRows(current, 'visual'), 'visual'), revision: current.revision };
}
export async function libraryView(ctx) {
    return exposed(async () => {
        const { textStore, visualStore } = await readPair(ctx);
        const view = makeView(textStore, visualStore);
        async function bytes(kind) {
            try { return (await stat(fileFor(ctx, kind))).size; } catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
        }
        const textSources = Buffer.byteLength(JSON.stringify(textStore.documents), 'utf8');
        const visualSources = Buffer.byteLength(JSON.stringify(visualStore.images), 'utf8');
        const textDerived = Buffer.byteLength(JSON.stringify({ active: textStore.active, previous: textStore.previous, pending: textStore.pending }), 'utf8');
        const visualDerived = Buffer.byteLength(JSON.stringify({ active: visualStore.active, previous: visualStore.previous, pending: visualStore.pending }), 'utf8');
        view.storage = {
            text: { fileBytes: await bytes('text'), sourceBytes: textSources, indexBytes: textDerived,
                sourceCount: textStore.documents.length, activeSources: textStore.documents.filter(item => item.active).length,
                excludedSources: textStore.documents.filter(item => !item.active).length, indexedSources: eligibleRows(textStore, 'text').length },
            visual: { fileBytes: await bytes('visual'), sourceBytes: visualSources, indexBytes: visualDerived,
                sourceCount: visualStore.images.length, activeSources: visualStore.images.filter(item => item.active).length,
                excludedSources: visualStore.images.filter(item => !item.active).length, indexedSources: eligibleRows(visualStore, 'visual').length },
        };
        return view;
    });
}
export async function referenceVersion(ctx) {
    return exposed(async () => {
        await checkContext(ctx);
        const store = await readStore(ctx, 'text');
        return 't' + store.revision;
    });
}
export async function referenceCandidates(ctx, query) {
    return exposed(async () => {
        await checkContext(ctx);
        const result = await searchTextLibrary(ctx, query, 0.2);
        return { version: 't' + result.revision, rows: result.results };
    });
}
export async function snapshot(ctx, jobId) {
    return exposed(async () => {
        await checkContext(ctx);
        const store = await readStore(ctx, 'text');
        return { version: 't' + store.revision, ...(jobId ? { receipt: store.batchReceipts?.[jobId] ?? null } : {}),
            rows: store.documents.filter(document => document.active).map(document => ({ id: document.id, text: textInput(document) })) };
    });
}
export async function publish(ctx, { version, model, rows, receipt } = {}) {
    const kind = 'text';
    return exposed(async () => {
        if (!Array.isArray(rows) || rows.length > MAX_DOCUMENTS || !rows.every(row => isRecord(row) && isUuid(row.id) && isVector(row.vector))) {
            throw new UserError('The prepared library index is invalid.');
        }
        const key = migrationKey(ctx, kind);
        if (activeRuns.has(key)) throw new UserError('A text library migration is already running.');
        activeRuns.add(key);
        try {
            return await serialized(fileFor(ctx, kind), async () => {
                await checkContext(ctx);
                const textStore = await readStore(ctx, kind);
                assertVersion({ version }, textStore, emptyVisualStore(), kind);
                if (!TEXT_MODELS.includes(model) || rows.length !== textStore.documents.filter(document => document.active).length) {
                    throw new UserError('The prepared library index does not match its current documents or model.');
                }
                const documents = textStore.documents.filter(document => document.active);
                const byId = new Map(rows.map(row => [row.id, row]));
                if (byId.size !== rows.length || documents.some(document => !byId.has(document.id))) {
                    throw new UserError('The prepared library index does not match its current documents.');
                }
                const indexed = documents.map(document => ({ id: document.id, fingerprint: textFingerprint(document), vector: byId.get(document.id).vector }));
                if (receipt) {
                    if (!isUuid(receipt.id) || typeof receipt.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(receipt.digest) ||
                        textStore.batchReceipts?.[receipt.id]) throw new UserError('The batch publication record conflicts with this job.');
                    textStore.batchReceipts ??= {};
                    textStore.batchReceipts[receipt.id] = receipt.digest;
                }
                textStore.previous = textStore.active;
                textStore.active = { model, contentRevision: textStore.contentRevision, rows: indexed };
                textStore.desiredModel = model;
                textStore.pending = null;
                textStore.revision++;
                await saveStore(ctx, kind, textStore);
                const committed = await readStore(ctx, kind);
                if (receipt && committed.batchReceipts?.[receipt.id] !== receipt.digest) {
                    throw new UserError('The batch publication could not be confirmed. Refresh the job.');
                }
                return makeView(committed, await readStore(ctx, 'visual'));
            });
        } finally {
            activeRuns.delete(key);
        }
    });
}
async function readVisualImage(ctx, id) {
    if (!isUuid(id)) throw new UserError('Select a valid visual library image.');
    await checkContext(ctx);
    const store = await readStore(ctx, 'visual');
    const image = store.images.find(item => item.id === id);
    if (!image) throw new UserError('That visual library image is no longer available.');
    return { title: image.title, image: image.dataUri };
}
export async function libraryAction(ctx, body) {
    return exposed(async () => {
        await checkContext(ctx);
        if (!isRecord(body) || typeof body.action !== 'string') throw new UserError('Select a Voyage library action.');
        const action = body.action;
        if (ctx.localOnly && /^(text|visual)\.(search|migrate|resume|rollback)$/.test(action)) {
            throw Object.assign(new UserError('Connect Voyage and enable this save before running provider-backed index actions.'), { status: 403 });
        }
        if (action === 'text.put') return mutateDocument(ctx, body);
        if (action === 'text.remove') return removeDocument(ctx, body);
        if (action === 'text.configure') return configureSource(ctx, 'text', body);
        if (action === 'text.export') return exportSources(ctx, 'text', body);
        if (action === 'text.clear') return clearIndex(ctx, 'text', body);
        if (action === 'visual.put') return addImage(ctx, body);
        if (action === 'visual.remove') return removeImage(ctx, body);
        if (action === 'visual.configure') return configureSource(ctx, 'visual', body);
        if (action === 'visual.export') return exportSources(ctx, 'visual', body);
        if (action === 'visual.clear') return clearIndex(ctx, 'visual', body);
        if (action === 'visual.read') return readVisualImage(ctx, body.id);
        if (action === 'text.search') return { results: (await searchTextLibrary(ctx, body.query)).results };
        if (action === 'visual.search') return { results: (await searchVisualLibrary(ctx, body.query)).results };
        if (action === 'text.migrate') return beginMigration(ctx, 'text', body);
        if (action === 'visual.migrate') return beginMigration(ctx, 'visual', body);
        if (action === 'text.resume') return resumeMigration(ctx, 'text', body);
        if (action === 'visual.resume') return resumeMigration(ctx, 'visual', body);
        if (action === 'text.rollback') return rollback(ctx, 'text', body);
        if (action === 'visual.rollback') return rollback(ctx, 'visual', body);
        throw new UserError('Unknown Voyage library action.');
    });
}
