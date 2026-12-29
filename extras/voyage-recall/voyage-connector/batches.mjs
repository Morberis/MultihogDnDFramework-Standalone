import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicJson, readJson, serialized } from '../src/service/voyage/storage.mjs';
import { VoyageApiError } from '../src/service/voyage/api.mjs';

const STATE_PREFIX = '.voyage-batch-';
const MAX_ROWS = 100_000;
const PAGE_LIMIT = 100;
const MODELS = new Set(['voyage-4']);
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'expired']);
const FAULTS = Object.freeze({
    unauthorized: 'Voyage rejected the configured API key. Check the credential settings.',
    forbidden: 'Voyage account access blocked this operation. Check model and resource access.',
    'rate-limited': 'Voyage rate or quota limit reached. Check account quota before retrying.',
    'bad-request': 'Voyage rejected this request. Check the model and batch settings.',
    'service-error': 'Voyage is temporarily unavailable. Check status before retrying.',
    'http-error': 'Voyage could not complete this operation. Check status before retrying.',
    timeout: 'Voyage timed out. The remote result may be unknown. Check status before retrying.',
    transport: 'Voyage connection failed. The remote result may be unknown. Check status before retrying.',
    'invalid-response': 'Voyage returned an unexpected response. No local vectors were applied.',
    configuration: 'Voyage client configuration is unavailable. Check the saved settings.',
    aborted: 'Voyage operation was cancelled. Check remote status before retrying.',
});

function fail(message, code = 'invalid-request') {
    const error = new Error(message);
    error.code = code;
    error.publicMessage = message;
    return error;
}
function hash(value) { return createHash('sha256').update(value).digest('hex'); }
function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function safeFault(error) {
    if (error instanceof VoyageApiError && Object.hasOwn(FAULTS, error.faultCode)) {
        return fail(FAULTS[error.faultCode], error.faultCode);
    }
    return fail('Voyage batch operation could not be completed. Check the saved settings and batch status.', 'operation-failed');
}
function requireBody(body) {
    if (!isRecord(body) || typeof body.action !== 'string') throw fail('Choose a valid Voyage batch action.');
    return body;
}
function requireId(value, label = 'Batch') {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) {
        throw fail(`Choose a valid ${label.toLowerCase()} identity.`);
    }
    return value;
}
function requireRemoteId(value, label) {
    if (typeof value !== 'string' || !value || value.length > 300) throw fail(`Voyage returned an invalid ${label} identity.`, 'invalid-response');
    return value;
}
function validateContext(ctx, { operations = true, requireVersion = true } = {}) {
    const validVersion = typeof ctx?.version === 'string' || typeof ctx?.version === 'number';
    if (!isRecord(ctx) || typeof ctx.dir !== 'string' || !path.isAbsolute(ctx.dir) ||
        typeof ctx.credentialId !== 'string' || !/^[a-f0-9]{64}$/iu.test(ctx.credentialId) ||
        (operations && (!ctx.client || typeof ctx.client !== 'object' || typeof ctx.check !== 'function' ||
            typeof ctx.snapshot !== 'function' || typeof ctx.publish !== 'function')) ||
        (requireVersion && !validVersion)) {
        throw fail('Voyage batch actions require the active save and credential context.', 'configuration');
    }
    return { ...ctx, dir: path.resolve(ctx.dir), saveId: hash(path.resolve(ctx.dir)) };
}
function assertLedger(ledger, ctx) {
    const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/iu.test(value);
    const validJob = job => isRecord(job) &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(job.id) &&
        job.model === 'voyage-4' && Number.isSafeInteger(job.rowCount) && job.rowCount > 0 && job.rowCount <= MAX_ROWS &&
        (!job.applyIntent || validHash(job.vectorDigest)) &&
        validHash(job.sourceVersionHash) && validHash(job.sourceFingerprint) && validHash(job.inputSha256) &&
        job.inputFileName === `stcs-voyage-${job.id}.jsonl` && Number.isSafeInteger(job.inputBytes) && job.inputBytes > 0 &&
        typeof job.status === 'string' && /^[a-z_]{1,40}$/u.test(job.status) &&
        typeof job.createdAt === 'string' && (!job.remoteId || typeof job.remoteId === 'string') &&
        (job.deleteIntents === undefined || Array.isArray(job.deleteIntents));
    const jobs = Array.isArray(ledger?.jobs) ? ledger.jobs : [];
    const jobIds = new Set(jobs.map(job => job?.id));
    const validFiles = Array.isArray(ledger?.files) && ledger.files.every(file => isRecord(file) &&
        typeof file.id === 'string' && file.id.length > 0 && file.id.length <= 300 && jobIds.has(file.jobId) &&
        ['input', 'output', 'errors'].includes(file.role));
    if (!isRecord(ledger) || ledger.schema !== 1 || ledger.saveId !== ctx.saveId ||
        ledger.credentialId !== ctx.credentialId || !Array.isArray(ledger.jobs) || !ledger.jobs.every(validJob) ||
        jobIds.size !== jobs.length || !validFiles || new Set(ledger.files.map(file => file.id)).size !== ledger.files.length) {
        throw fail('The local Voyage batch record is incompatible. Preserve it and review the active save and credential.', 'local-state');
    }
    return ledger;
}
function emptyLedger(ctx) {
    return { schema: 1, saveId: ctx.saveId, credentialId: ctx.credentialId, jobs: [], files: [] };
}
async function withLedger(ctx, action) {
    const file = path.join(ctx.dir, STATE_PREFIX + ctx.credentialId + '.json');
    return serialized(file, async () => {
        const ledger = assertLedger(await readJson(file, () => emptyLedger(ctx)), ctx);
        return action(ledger, async () => atomicJson(file, ledger));
    });
}
async function check(ctx) {
    try { await ctx.check(); } catch { throw fail('Voyage settings or save access changed. Refresh the active save and retry.', 'settings-changed'); }
}
function validateSnapshot(snapshot, ctx, { allowVersionMismatch = false, allowEmpty = false } = {}) {
    const validVersion = typeof snapshot?.version === 'string' || typeof snapshot?.version === 'number';
    if (!isRecord(snapshot) || !validVersion || (!allowVersionMismatch && snapshot.version !== ctx.version) ||
        !Array.isArray(snapshot.rows) || (!allowEmpty && snapshot.rows.length < 1) || snapshot.rows.length > MAX_ROWS) {
        throw fail('The active library changed or is outside the supported batch size. Refresh before starting.');
    }
    const seen = new Set();
    const rows = snapshot.rows.map(row => {
        if (!isRecord(row) || typeof row.id !== 'string' || !row.id || typeof row.text !== 'string' || !row.text.trim() || seen.has(row.id)) {
            throw fail('The active text library contains a missing, duplicate or empty row. No batch was submitted.');
        }
        seen.add(row.id);
        return { id: row.id, text: row.text };
    });
    const fingerprint = hash(JSON.stringify({ version: snapshot.version, rows }));
    return { version: snapshot.version, versionHash: hash(String(snapshot.version)), fingerprint, rows };
}
function setJob(ledger, job, patch) {
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    return job;
}
function upsertFile(ledger, id, job, role, remote = {}) {
    if (typeof id !== 'string' || !id) return null;
    let file = ledger.files.find(item => item.id === id);
    if (file && (file.jobId !== job.id || file.role !== role)) {
        throw fail('Voyage returned a file already associated with another local batch. No file was changed.', 'invalid-response');
    }
    if (!file) {
        file = { id, jobId: job.id, role, createdAt: new Date().toISOString() };
        ledger.files.push(file);
    }
    if (typeof remote.filename === 'string') file.filename = remote.filename.slice(0, 512);
    if (typeof remote.purpose === 'string') file.purpose = remote.purpose;
    if (Number.isSafeInteger(remote.bytes) && remote.bytes >= 0) file.bytes = remote.bytes;
    if (typeof remote.status === 'string') file.status = remote.status.slice(0, 80);
    return file;
}
function safeStatus(value) {
    return typeof value === 'string' && /^[a-z_]{1,40}$/u.test(value) ? value : 'unknown';
}
function safeCounts(value) {
    if (!isRecord(value)) return null;
    const result = {};
    for (const key of ['total', 'completed', 'failed']) {
        if (Number.isSafeInteger(value[key]) && value[key] >= 0) result[key] = value[key];
    }
    return Object.keys(result).length ? result : null;
}
function summary(job) {
    return {
        id: job.id, status: job.appliedAt ? 'applied' : job.stale ? 'stale' : job.applyIntent ? 'check_apply' : job.remoteStatus || job.status, model: job.model,
        rowCount: job.rowCount, createdAt: job.createdAt, updatedAt: job.updatedAt,
        remoteId: job.remoteId || null, inputFileId: job.inputFileId || null,
        outputFileId: job.outputFileId || null, errorFileId: job.errorFileId || null,
        requestCounts: safeCounts(job.requestCounts), canApply: job.remoteStatus === 'completed' && !job.applyIntent && !job.appliedAt && !job.stale && !job.errorFileId,
        applied: Boolean(job.appliedAt),
    };
}
function fileSummary(file) {
    return {
        id: file.id, filename: file.filename || null, purpose: file.purpose || 'batch',
        status: safeStatus(file.status), bytes: Number.isSafeInteger(file.bytes) ? file.bytes : null,
        createdAt: file.createdAt, jobId: file.jobId, role: file.role,
    };
}
function findJob(ledger, id) {
    const job = ledger.jobs.find(item => item.id === id);
    if (!job) throw fail('This batch does not belong to the active save and credential.', 'not-found');
    return job;
}
function updateFromBatch(ledger, job, remote) {
    if (!isRecord(remote) || remote.id !== job.remoteId) throw fail('Voyage batch identity could not be verified.', 'invalid-response');
    const remoteStatus = safeStatus(remote.status);
    const changes = { remoteStatus, status: TERMINAL.has(remoteStatus) ? remoteStatus : remoteStatus };
    if (remote.output_file_id) changes.outputFileId = requireRemoteId(remote.output_file_id, 'output file');
    if (remote.error_file_id) changes.errorFileId = requireRemoteId(remote.error_file_id, 'error file');
    if (remote.input_file_id && job.inputFileId && remote.input_file_id !== job.inputFileId) {
        throw fail('Voyage batch input did not match the confirmed source file.', 'invalid-response');
    }
    const counts = safeCounts(remote.request_counts);
    if (counts) changes.requestCounts = counts;
    setJob(ledger, job, changes);
    if (job.inputFileId) upsertFile(ledger, job.inputFileId, job, 'input');
    if (job.outputFileId) upsertFile(ledger, job.outputFileId, job, 'output');
    if (job.errorFileId) upsertFile(ledger, job.errorFileId, job, 'errors');
    return job;
}
async function remoteBatch(ctx, job) {
    await check(ctx);
    try { return await ctx.client.retrieveBatch(job.remoteId, { signal: ctx.signal }); } catch (error) { throw safeFault(error); }
}
async function listPage(ctx, kind, { limit = 20, after } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw fail('Page size must be from 1 through 100.');
    const options = { limit, ...(after !== undefined ? { after } : {}) };
    await check(ctx);
    try {
        return kind === 'batches'
            ? await ctx.client.listBatches(options, { signal: ctx.signal })
            : await ctx.client.listFiles({ ...options, purpose: 'batch' }, { signal: ctx.signal });
    } catch (error) { throw safeFault(error); }
}
async function pagesForReconcile(ctx, kind, predicate) {
    let after;
    const found = [];
    const seen = new Set();
    for (let pageNumber = 0; pageNumber < 1000; pageNumber++) {
        const page = await listPage(ctx, kind, { limit: PAGE_LIMIT, ...(after ? { after } : {}) });
        for (const item of page.data || []) if (predicate(item)) found.push(item);
        if (page.has_more !== true) return found;
        const next = page.data?.at(-1)?.id;
        if (typeof next !== 'string' || !next || seen.has(next)) throw fail('Voyage pagination could not be reconciled safely.', 'invalid-response');
        seen.add(next);
        after = next;
    }
    throw fail('Voyage resource history exceeds the safe reconciliation limit. No repeat was submitted.', 'reconcile-required');
}
async function retrieveFileRaw(ctx, id) {
    await check(ctx);
    return ctx.client.retrieveFile(id, { signal: ctx.signal });
}
async function retrieveFile(ctx, id) {
    try { return await retrieveFileRaw(ctx, id); } catch (error) { throw safeFault(error); }
}
async function readFileContent(ctx, id) {
    await check(ctx);
    try { return await ctx.client.retrieveFileContent(id, { signal: ctx.signal, accept: 'text/plain' }); } catch (error) { throw safeFault(error); }
}
function knownFile(ledger, id) {
    const file = ledger.files.find(item => item.id === id);
    if (!file) throw fail('This file is not registered to the active save and credential.', 'not-found');
    return file;
}
function inputLines(job, rows) {
    return rows.map((row, index) => JSON.stringify({
        custom_id: `${job.id}:${index}`, body: { input: row.text },
    })).join('\n') + '\n';
}
function unknownOutcome(error) {
    return error instanceof VoyageApiError && error.remoteOutcome === 'unknown';
}
async function reconcileUpload(ctx, ledger, job) {
    const candidates = await pagesForReconcile(ctx, 'files', item => item.filename === job.inputFileName &&
        item.purpose === 'batch' && item.bytes === job.inputBytes && typeof item.id === 'string');
    const matches = [];
    for (const item of candidates) {
        const content = await readFileContent(ctx, item.id);
        if (typeof content === 'string' && hash(content) === job.inputSha256) matches.push(item);
    }
    if (matches.length !== 1) {
        setJob(ledger, job, { status: 'upload_unknown' });
        throw fail(matches.length ? 'More than one Voyage upload matches this request. No batch was submitted.' :
            'Voyage upload outcome is still unknown. Check the file list before starting another batch.', 'reconcile-required');
    }
    const file = matches[0];
    job.inputFileId = requireRemoteId(file.id, 'input file');
    upsertFile(ledger, job.inputFileId, job, 'input', file);
    setJob(ledger, job, { status: 'uploaded' });
    return job;
}
async function adoptRemoteBatch(ctx, ledger, job, remote) {
    const id = requireRemoteId(remote.id, 'batch');
    if (remote.input_file_id !== job.inputFileId || remote.endpoint !== '/v1/embeddings' ||
        (remote.request_params?.model !== undefined && remote.request_params.model !== job.model)) {
        throw fail('Voyage batch does not match the confirmed source, endpoint and model.', 'invalid-response');
    }
    job.remoteId = id;
    updateFromBatch(ledger, job, remote);
    return job;
}
async function reconcileSubmission(ctx, ledger, job) {
    if (!job.inputFileId) throw fail('Voyage batch input has not been reconciled. No submission was repeated.', 'reconcile-required');
    const matches = await pagesForReconcile(ctx, 'batches', item =>
        item?.metadata?.stcs_job === job.id && item?.metadata?.stcs_input_sha256 === job.inputSha256 &&
        item?.input_file_id === job.inputFileId && item?.endpoint === '/v1/embeddings');
    if (matches.length !== 1) {
        setJob(ledger, job, { status: 'submission_unknown' });
        throw fail(matches.length ? 'Multiple Voyage batches match this request. No new batch was submitted.' :
            'Voyage submission outcome is unknown. Check batch status before retrying.', 'reconcile-required');
    }
    return adoptRemoteBatch(ctx, ledger, job, matches[0]);
}
async function submitJob(ctx, ledger, job, save) {
    await check(ctx);
    setJob(ledger, job, { status: 'submitting' });
    await save();
    try { await check(ctx); } catch (error) { setJob(ledger, job, { status: 'uploaded' }); await save(); throw error; }
    let remote;
    try {
        remote = await ctx.client.createBatch({
            endpoint: '/v1/embeddings', input_file_id: job.inputFileId, completion_window: '12h',
            request_params: { model: job.model, input_type: 'document', output_dimension: 1024, output_dtype: 'float' },
            metadata: { stcs_job: job.id, stcs_input_sha256: job.inputSha256 },
        }, { signal: ctx.signal });
    } catch (error) {
        setJob(ledger, job, { status: unknownOutcome(error) ? 'submission_unknown' : 'submission_failed' });
        await save();
        throw safeFault(error);
    }
    if (!isRecord(remote) || typeof remote.id !== 'string' || remote.input_file_id !== job.inputFileId) {
        setJob(ledger, job, { status: 'submission_unknown' });
        await save();
        throw fail('Voyage accepted a response that could not be matched to this input. Check remote status before retrying.', 'invalid-response');
    }
    await adoptRemoteBatch(ctx, ledger, job, remote);
    await save();
    await check(ctx);
    return { job: summary(job) };
}
async function startBatch(ctx, ledger, body, save) {
    await check(ctx);
    if (body.confirmed !== true) throw fail('Confirm the batch upload before starting.');
    if (typeof body.model !== 'string' || !MODELS.has(body.model)) throw fail('Choose a supported Voyage text-embedding model.');
    const snapshot = validateSnapshot(await ctx.snapshot(), ctx);
    const interrupted = ledger.jobs.find(item => item.applyIntent && !item.appliedAt);
    if (interrupted) {
        await reconcilePublication(ctx, ledger, interrupted, save);
        return { job: summary(interrupted) };
    }
    const completedStale = ledger.jobs.find(item => !item.appliedAt && !item.stale && !item.applyIntent &&
        item.remoteStatus === 'completed' && item.sourceFingerprint !== snapshot.fingerprint);
    if (completedStale) { setJob(ledger, completedStale, { stale: true, status: 'stale' }); await save(); }
    const prior = ledger.jobs.find(item => !item.appliedAt && !item.stale && !['submission_failed', 'upload_failed', 'failed', 'cancelled', 'expired'].includes(item.status));
    if (prior) {
        if (prior.model !== body.model || prior.sourceFingerprint !== snapshot.fingerprint) {
            throw fail('A prior batch for this save is unresolved. Check or reconcile it before starting another.');
        }
        if (prior.status === 'upload_unknown' || prior.status === 'uploading') await reconcileUpload(ctx, ledger, prior);
        if (prior.status === 'submission_unknown' || prior.status === 'submitting') {
            await reconcileSubmission(ctx, ledger, prior);
            await save();
            return { job: summary(prior) };
        }
        if (prior.status === 'uploaded') return submitJob(ctx, ledger, prior, save);
        throw fail('A batch for this save is already active. Check its status before starting another.');
    }
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const job = {
        id, status: 'uploading', model: body.model, rowCount: snapshot.rows.length,
        sourceVersionHash: snapshot.versionHash, sourceFingerprint: snapshot.fingerprint,
        inputFileName: `stcs-voyage-${id}.jsonl`, createdAt, updatedAt: createdAt,
        inputSha256: '', inputBytes: 0, inputFileId: null, remoteId: null,
    };
    const content = inputLines(job, snapshot.rows);
    job.inputSha256 = hash(content);
    job.inputBytes = Buffer.byteLength(content, 'utf8');
    ledger.jobs.push(job);
    await check(ctx);
    await save();
    try { await check(ctx); } catch (error) { setJob(ledger, job, { status: 'upload_failed' }); await save(); throw error; }
    let uploaded;
    try {
        const file = new Blob([content], { type: 'application/jsonl' });
        uploaded = await ctx.client.uploadFile({ file, filename: job.inputFileName, purpose: 'batch' }, { signal: ctx.signal });
    } catch (error) {
        setJob(ledger, job, { status: unknownOutcome(error) ? 'upload_unknown' : 'upload_failed' });
        await save();
        throw safeFault(error);
    }
    job.inputFileId = requireRemoteId(uploaded?.id, 'input file');
    upsertFile(ledger, job.inputFileId, job, 'input', uploaded);
    setJob(ledger, job, { status: 'uploaded' });
    await save();
    return submitJob(ctx, ledger, job, save);
}
async function refreshJob(ctx, ledger, job, save) {
    if (!job.remoteId) {
        try {
            if (job.status === 'uploading' || job.status === 'upload_unknown') await reconcileUpload(ctx, ledger, job);
            if (job.status === 'submitting' || job.status === 'submission_unknown') await reconcileSubmission(ctx, ledger, job);
        } catch (error) { await save(); throw error; }
        if (!job.remoteId) { await save(); return job; }
    }
    const remote = await remoteBatch(ctx, job);
    updateFromBatch(ledger, job, remote);
    await save();
    await check(ctx);
    return job;
}
async function cancelBatch(ctx, ledger, job, save) {
    await refreshJob(ctx, ledger, job, save);
    if (!job.remoteId) return { job: summary(job) };
    if (job.remoteStatus === 'cancelled' || job.remoteStatus === 'cancelling') return { job: summary(job) };
    if (job.cancelIntent || job.cancelUnknown) {
        throw fail('Cancellation was already requested. Check batch status; it will not be sent twice.', 'reconcile-required');
    }
    if (!['validating', 'in_progress'].includes(job.remoteStatus)) {
        throw fail('Only a validating or in-progress Voyage batch can be cancelled.');
    }
    await check(ctx);
    setJob(ledger, job, { cancelIntent: true });
    await save();
    try { await check(ctx); } catch (error) { setJob(ledger, job, { cancelIntent: false }); await save(); throw error; }
    let remote;
    try { remote = await ctx.client.cancelBatch(job.remoteId, { signal: ctx.signal }); } catch (error) {
        const rejected = error instanceof VoyageApiError && ['not-sent', 'not-applied'].includes(error.remoteOutcome);
        setJob(ledger, job, { cancelIntent: !rejected, cancelUnknown: !rejected });
        await save();
        throw safeFault(error);
    }
    if (!isRecord(remote) || remote.id !== job.remoteId) {
        setJob(ledger, job, { cancelUnknown: true });
        await save();
        throw fail('Voyage cancellation response did not match this batch. Check status before retrying.', 'invalid-response');
    }
    updateFromBatch(ledger, job, remote);
    await save();
    await check(ctx);
    return { job: summary(job) };
}
// Provider pages may end on another save's ID. Keep those identifiers off the client.
const pageCursors = new Map();
function nextCursor(ctx, kind, page) {
    if (page.has_more !== true) return null;
    const id = page.data?.at(-1)?.id;
    if (typeof id !== 'string' || !id || id.length > 300) throw fail('Voyage returned an invalid page cursor.');
    const token = randomUUID();
    if (pageCursors.size >= 256) pageCursors.delete(pageCursors.keys().next().value);
    pageCursors.set(token, { save: ctx.saveId, credential: ctx.credentialId, kind, id });
    return token;
}
async function listOwned(ctx, ledger, kind, body) {
    const cursor = pageCursors.get(body.after);
    if (body.after != null && (!cursor || cursor.save !== ctx.saveId || cursor.credential !== ctx.credentialId ||
        cursor.kind !== kind)) throw fail('Page cursor expired or unavailable. Refresh the list to start again.');
    const after = cursor?.id;
    const limit = body.limit === undefined ? 20 : body.limit;
    const page = await listPage(ctx, kind, { limit, ...(after ? { after } : {}) });
    const owned = kind === 'batches'
        ? new Set(ledger.jobs.map(job => job.remoteId).filter(Boolean))
        : new Set(ledger.files.map(file => file.id));
    const data = (page.data || []).filter(item => owned.has(item.id));
    return {
        data: data.map(item => kind === 'batches'
            ? { id: item.id, status: safeStatus(item.status), endpoint: item.endpoint === '/v1/embeddings' ? item.endpoint : null,
                createdAt: item.created_at || null, inputFileId: ledger.files.some(file => file.id === item.input_file_id) ? item.input_file_id : null }
            : { id: item.id, filename: typeof item.filename === 'string' ? item.filename.slice(0, 512) : null,
                purpose: item.purpose === 'batch' ? 'batch' : null,
                bytes: Number.isSafeInteger(item.bytes) ? item.bytes : null, status: safeStatus(item.status),
                createdAt: item.created_at || null }),
        has_more: page.has_more === true,
        after: nextCursor(ctx, kind, page), kind,
    };
}
function activeFileJob(ledger, file) {
    const job = findJob(ledger, file.jobId);
    if (!job.appliedAt && !TERMINAL.has(job.remoteStatus || job.status) && !String(job.status).endsWith('_failed')) {
        throw fail('This file is attached to a batch that is not finished. Check batch status before deleting it.');
    }
    return job;
}
async function fileInfo(ctx, ledger, id, save) {
    const known = knownFile(ledger, id);
    activeFileJob(ledger, known);
    const remote = await retrieveFile(ctx, id);
    if (remote.id !== id || remote.purpose !== 'batch') throw fail('Voyage file could not be matched to this save.', 'invalid-response');
    upsertFile(ledger, id, findJob(ledger, known.jobId), known.role, remote);
    await save();
    await check(ctx);
    return { file: fileSummary(known) };
}
async function fileDownload(ctx, ledger, id) {
    const known = knownFile(ledger, id);
    activeFileJob(ledger, known);
    const remote = await retrieveFile(ctx, id);
    if (remote.id !== id || remote.purpose !== 'batch') throw fail('Voyage file could not be matched to this save.', 'invalid-response');
    const content = await readFileContent(ctx, id);
    if (typeof content !== 'string') throw fail('Voyage file content was not text. No content was returned.', 'invalid-response');
    await check(ctx);
    return { content };
}
async function deleteOne(ctx, ledger, id, save) {
    const known = knownFile(ledger, id);
    activeFileJob(ledger, known);
    const job = findJob(ledger, known.jobId);
    if (job.deleteIntents?.includes(id)) {
        const exists = await fileExists(ctx, id);
        if (!exists) {
            ledger.files = ledger.files.filter(file => file.id !== id);
            job.deleteIntents = job.deleteIntents.filter(fileId => fileId !== id);
            await save();
            return { deleted: true, ids: [id] };
        }
    }
    job.deleteIntents = [...new Set([...(job.deleteIntents || []), id])];
    await check(ctx);
    await save();
    try {
        const result = await ctx.client.deleteFile(id, { signal: ctx.signal });
        if (result?.id !== id) throw fail('Voyage deletion response did not match this file.', 'invalid-response');
    } catch (error) {
        await save();
        if (error?.publicMessage) throw error;
        throw safeFault(error);
    }
    ledger.files = ledger.files.filter(file => file.id !== id);
    job.deleteIntents = job.deleteIntents.filter(fileId => fileId !== id);
    await save();
    await check(ctx);
    return { deleted: true, ids: [id] };
}
function parseOutput(content, job, rows) {
    if (typeof content !== 'string' || !content.trim()) throw fail('Voyage output file is empty. No local vectors were applied.', 'invalid-response');
    const lines = content.trim().split(/\r?\n/u);
    if (lines.length !== job.rowCount || rows.length !== job.rowCount) throw fail('Voyage output count did not match the confirmed library. No vectors were applied.', 'invalid-response');
    const vectors = new Array(job.rowCount);
    const seen = new Set();
    for (const line of lines) {
        let item;
        try { item = JSON.parse(line); } catch { throw fail('Voyage output contains invalid JSON. No vectors were applied.', 'invalid-response'); }
        if (!isRecord(item) || typeof item.custom_id !== 'string' || !item.custom_id.startsWith(`${job.id}:`)) {
            throw fail('Voyage output contains an unknown request identity. No vectors were applied.', 'invalid-response');
        }
        const suffix = item.custom_id.slice(job.id.length + 1);
        if (!/^\d+$/u.test(suffix)) throw fail('Voyage output contains an invalid request identity. No vectors were applied.', 'invalid-response');
        const index = Number(suffix);
        if (!Number.isSafeInteger(index) || index < 0 || index >= job.rowCount || seen.has(index)) {
            throw fail('Voyage output contains duplicate or out-of-range requests. No vectors were applied.', 'invalid-response');
        }
        const response = item.response;
        const data = response?.body?.data;
        const vector = data?.[0]?.embedding;
        if (item.error || response?.error || response?.status_code !== 200 || !Array.isArray(data) || data.length !== 1 ||
            data[0]?.index !== 0 || (response?.body?.model && response.body.model !== job.model) ||
            !Array.isArray(vector) || vector.length !== 1024 ||
            !vector.every(value => typeof value === 'number' && Number.isFinite(value)) || !vector.some(value => value !== 0)) {
            throw fail('Voyage output contains a failed or invalid embedding. No local vectors were applied.', 'invalid-response');
        }
        seen.add(index);
        vectors[index] = { id: rows[index].id, vector };
    }
    if (seen.size !== job.rowCount || vectors.some(row => !row)) throw fail('Voyage output is incomplete. No local vectors were applied.', 'invalid-response');
    return vectors;
}
function publicationDigest(ctx, job) {
    return hash(JSON.stringify([ctx.saveId, ctx.credentialId, job.id, job.remoteId, job.model,
        job.sourceVersionHash, job.sourceFingerprint, job.vectorDigest]));
}

// Recovery reads the same file that accepted the vectors. Never infer publication from a model name.
async function reconcilePublication(ctx, ledger, job, save) {
    const current = await ctx.snapshot(job.id);
    await check(ctx);
    if (current.receipt === publicationDigest(ctx, job)) {
        setJob(ledger, job, { appliedAt: new Date().toISOString(), applyIntent: false, status: 'applied' });
    } else if (current.receipt !== null) {
        throw fail('The publication receipt does not match this batch. The active library was preserved.');
    } else {
        const value = validateSnapshot(current, ctx, { allowVersionMismatch: true, allowEmpty: true });
        const stale = value.fingerprint !== job.sourceFingerprint || value.versionHash !== job.sourceVersionHash;
        setJob(ledger, job, { applyIntent: false, stale, status: stale ? 'stale' : 'completed' });
    }
    await save();
}
async function applyBatch(ctx, ledger, job, save) {
    if (job.applyIntent && !job.appliedAt) await reconcilePublication(ctx, ledger, job, save);
    if (job.appliedAt) return { job: summary(job) };
    if (job.stale) throw fail('The active text library changed after submission. This batch cannot be applied.');
    await refreshJob(ctx, ledger, job, save);
    if (job.remoteStatus !== 'completed' || !job.outputFileId || job.errorFileId || job.requestCounts?.failed > 0 ||
        (job.requestCounts?.total !== undefined && job.requestCounts.total !== job.rowCount) ||
        (job.requestCounts?.completed !== undefined && job.requestCounts.completed !== job.rowCount)) {
        throw fail('Voyage batch is incomplete or has failed rows. No local vectors were applied.');
    }
    let snapshot;
    try { snapshot = validateSnapshot(await ctx.snapshot(), ctx, { allowVersionMismatch: true, allowEmpty: true }); } catch {
        setJob(ledger, job, { stale: true, status: 'stale' });
        await save();
        throw fail('The active text library changed after submission. No vectors were applied.');
    }
    if (snapshot.fingerprint !== job.sourceFingerprint || snapshot.versionHash !== job.sourceVersionHash || snapshot.version !== ctx.version) {
        setJob(ledger, job, { stale: true, status: 'stale' });
        await save();
        throw fail('The active text library changed after submission. No vectors were applied.');
    }
    const content = await readFileContent(ctx, job.outputFileId);
    const vectors = parseOutput(content, job, snapshot.rows);
    let current;
    try { current = validateSnapshot(await ctx.snapshot(), ctx, { allowVersionMismatch: true, allowEmpty: true }); } catch {
        setJob(ledger, job, { stale: true, status: 'stale' });
        await save();
        throw fail('The active text library changed before publication. No vectors were applied.');
    }
    if (current.fingerprint !== job.sourceFingerprint || current.versionHash !== job.sourceVersionHash || current.version !== ctx.version) {
        setJob(ledger, job, { stale: true, status: 'stale' });
        await save();
        throw fail('The active text library changed before publication. No vectors were applied.');
    }
    await check(ctx);
    const vectorDigest = hash(JSON.stringify(vectors));
    if (job.vectorDigest && job.vectorDigest !== vectorDigest) throw fail('Provider output changed. The active library was preserved.');
    setJob(ledger, job, { applyIntent: true, vectorDigest, status: 'applying' });
    await save();
    try {
        await ctx.publish({ version: current.version, model: job.model, rows: vectors,
            receipt: { id: job.id, digest: publicationDigest(ctx, job) } });
    } catch {
        await save();
        throw fail('Local vector publication could not be confirmed. Refresh the job to reconcile the local write before applying again.', 'apply-unknown');
    }
    setJob(ledger, job, { appliedAt: new Date().toISOString(), applyIntent: false, status: 'applied' });
    await save();
    return { job: summary(job) };
}
function isMissingRemote(error) { return error instanceof VoyageApiError && error.status === 404; }
async function fileExists(ctx, id) {
    try {
        const remote = await retrieveFileRaw(ctx, id);
        if (remote.id !== id || remote.purpose !== 'batch') throw fail('Voyage file identity could not be verified.', 'invalid-response');
        return true;
    } catch (error) {
        if (isMissingRemote(error)) return false;
        if (error?.publicMessage) throw error;
        throw safeFault(error);
    }
}
async function deleteMany(ctx, ledger, ids, save) {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) {
        throw fail('Choose between 1 and 100 distinct registered file IDs.');
    }
    const files = ids.map(id => knownFile(ledger, id));
    const jobs = [...new Set(files.map(file => activeFileJob(ledger, file)))];
    const hasIntent = jobs.some(job => ids.some(id => job.deleteIntents?.includes(id)));
    let remaining = [...ids];
    if (hasIntent) {
        const states = await Promise.all(ids.map(async id => [id, await fileExists(ctx, id)]));
        const present = new Set(states.filter(([, exists]) => exists).map(([id]) => id));
        const absent = new Set(ids.filter(id => !present.has(id)));
        ledger.files = ledger.files.filter(file => !absent.has(file.id));
        for (const job of jobs) job.deleteIntents = (job.deleteIntents || []).filter(id => !absent.has(id));
        remaining = ids.filter(id => present.has(id));
        if (!remaining.length) { await save(); return { deleted: true, ids }; }
    }
    await check(ctx);
    for (const job of jobs) job.deleteIntents = [...new Set([...(job.deleteIntents || []), ...remaining])];
    await save();
    try {
        await ctx.client.bulkDeleteFiles({ file_ids: remaining }, { signal: ctx.signal });
    } catch (error) {
        await save();
        throw safeFault(error);
    }
    const states = await Promise.all(remaining.map(async id => [id, await fileExists(ctx, id)]));
    if (states.some(([, exists]) => exists)) throw fail('Voyage bulk deletion could not be verified. Check the registered files before retrying.', 'reconcile-required');
    const removed = new Set(remaining);
    ledger.files = ledger.files.filter(file => !removed.has(file.id));
    for (const job of jobs) job.deleteIntents = (job.deleteIntents || []).filter(id => !removed.has(id));
    await save();
    await check(ctx);
    return { deleted: true, ids };
}
export async function batchAction(rawContext, rawBody) {
    const body = requireBody(rawBody);
    const ctx = validateContext(rawContext);
    try {
        return await withLedger(ctx, async (ledger, save) => {
            switch (body.action) {
                case 'batch.start': return startBatch(ctx, ledger, body, save);
                case 'batch.status': {
                    const job = findJob(ledger, requireId(body.id));
                    if (job.applyIntent && !job.appliedAt) await reconcilePublication(ctx, ledger, job, save);
                    else if (!job.appliedAt && !job.stale) await refreshJob(ctx, ledger, job, save);
                    return { job: summary(job) };
                }
                case 'batch.cancel': return cancelBatch(ctx, ledger, findJob(ledger, requireId(body.id)), save);
                case 'batch.apply': return applyBatch(ctx, ledger, findJob(ledger, requireId(body.id)), save);
                case 'batch.list': return listOwned(ctx, ledger, 'batches', body);
                case 'file.list': return listOwned(ctx, ledger, 'files', body);
                case 'file.info': return fileInfo(ctx, ledger, requireRemoteId(body.id, 'file'), save);
                case 'file.download': return fileDownload(ctx, ledger, requireRemoteId(body.id, 'file'));
                case 'file.delete': return deleteOne(ctx, ledger, requireRemoteId(body.id, 'file'), save);
                case 'file.deleteMany': return deleteMany(ctx, ledger, body.ids, save);
                default: throw fail('Choose a supported Voyage batch or file action.');
            }
        });
    } catch (error) {
        if (typeof error?.publicMessage === 'string') throw error;
        if (error instanceof VoyageApiError) throw safeFault(error);
        throw fail('The local Voyage batch record could not be read or updated. It was preserved.', 'local-state');
    }
}
export async function batchView(rawContext) {
    const ctx = validateContext(rawContext, { operations: false, requireVersion: false });
    try {
        return await withLedger(ctx, async ledger => ({
            jobs: ledger.jobs.map(summary), files: ledger.files.map(fileSummary),
        }));
    } catch (error) {
        if (typeof error?.publicMessage === 'string') throw error;
        throw fail('The local Voyage batch record could not be read. It was preserved.', 'local-state');
    }
}
