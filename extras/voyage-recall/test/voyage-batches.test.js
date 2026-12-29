import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { VoyageApiError } from '../src/service/voyage/api.mjs';
import { batchAction, batchView } from '../voyage-connector/batches.mjs';
import { libraryAction, libraryView, publish, snapshot } from '../voyage-connector/library.mjs';

const credentialId = 'a'.repeat(64);

test('remote page cursors conceal unrelated resources and cannot be reused across save, operation or key', async t => {
    const hooks = {};
    const h = await harness({ hooks });
    t.after(h.cleanup);
    const { job } = await start(h);
    hooks.listFiles = ({ after }, files) => {
        if (!after) return { data: [{ id: 'file-unrelated' }], has_more: true };
        assert.equal(after, 'file-unrelated');
        return { data: [files.get(job.inputFileId)], has_more: false };
    };
    const first = await batchAction(h.ctx, { action: 'file.list' });
    assert.deepEqual(first.data, []);
    assert.ok(first.after);
    assert.doesNotMatch(JSON.stringify(first), /unrelated/);
    const next = { action: 'file.list', after: first.after };
    const other = await harness();
    t.after(other.cleanup);
    for (const [ctx, body] of [[other.ctx, next], [{ ...h.ctx, credentialId: 'b'.repeat(64) }, next],
        [h.ctx, { ...next, action: 'batch.list' }], [h.ctx, { ...next, after: 'file-unrelated' }]]) {
        await assert.rejects(batchAction(ctx, body), e => /cursor/i.test(e.publicMessage));
    }
    const second = await batchAction(h.ctx, next);
    assert.equal(second.data[0].id, job.inputFileId);
    assert.equal(second.after, null);
});


for (const failure of ['before', 'after', 'before-edit', 'after-edit']) {
    test('interrupted batch publication reconciles ' + failure + ' without repeating provider work', async t => {
        const h = await harness();
        t.after(h.cleanup);
        const ctx = { ...h.ctx, revision: 1 };
        let commits = 0;
        let interrupt = true;
        ctx.snapshot = id => snapshot(ctx, id);
        ctx.publish = async replacement => {
            if (interrupt && failure.startsWith('before')) throw new Error('before commit');
            await publish(ctx, replacement);
            commits++;
            if (interrupt) throw new Error('after commit');
        };
        async function edit(title) {
            const library = await libraryView(ctx);
            await libraryAction(ctx, { action: 'text.put', title, text: 'test', kind: 'lore',
                active: true, version: library.version });
            ctx.version = (await ctx.snapshot()).version;
        }
        await edit('Entry');
        await edit('Second');
        const { job } = await start({ ctx });
        const remote = h.batches.get(job.remoteId);
        remote.status = 'completed';
        remote.request_counts = { total: 2, completed: 2, failed: 0 };
        remote.output_file_id = 'file-output';
        h.files.set('file-output', { id: 'file-output', filename: 'output.jsonl', purpose: 'batch', bytes: 0,
            content: [embeddingLine(job.id, 1, 0.75), embeddingLine(job.id, 0, 0.25)].join('\n'), status: 'processed' });
        const apply = { action: 'batch.apply', id: job.id };
        await assert.rejects(batchAction(ctx, apply), e => e.publicMessage.includes('publication'));
        interrupt = false;
        if (failure.endsWith('-edit')) await edit('Later edit');
        ctx.version = (await ctx.snapshot()).version;
        const reopened = { ...ctx };
        if (failure === 'before-edit') {
            await assert.rejects(batchAction(reopened, apply), e => /changed/.test(e.publicMessage));
            assert.equal(commits, 0);
            assert.equal((await batchView(reopened)).jobs[0].status, 'stale');
        } else {
            const recovered = await batchAction(reopened, apply);
            assert.equal(recovered.job.applied, true);
            assert.equal((await batchAction(reopened, apply)).job.applied, true);
            assert.equal(commits, 1);
        }
        if (failure.endsWith('-edit')) {
            assert.equal((await libraryView(ctx)).documents.at(-1).title, 'Later edit');
        }
        assert.equal(h.calls.upload.length, 1);
        assert.equal(h.calls.create.length, 1);
        ctx.version = (await ctx.snapshot()).version;
        assert.notEqual((await start({ ctx })).job.id, job.id);
    });
}

const initialRows = [
    { id: 'entry-one', text: 'Synthetic first source passage.' },
    { id: 'entry-two', text: 'Synthetic second source passage.' },
];
function apiError(kind = 'transport', status = null) {
    return new VoyageApiError('provider-private-message-do-not-show', {
        operation: 'synthetic batch', kind, status, remoteOutcome: 'unknown',
    });
}
async function harness({ rows = initialRows, version = 'library-v1', hooks = {} } = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stcs-voyage-batch-'));
    const state = { version, rows: rows.map(row => ({ ...row })) };
    const files = new Map();
    const batches = new Map();
    const calls = { upload: [], create: [], listFiles: 0, listBatches: 0, cancel: 0, bulkDelete: 0 };
    let nextFile = 0;
    let nextBatch = 0;
    const client = {
        async uploadFile({ file, filename, purpose }) {
            calls.upload.push({ filename, purpose, content: await file.text() });
            if (hooks.upload) return hooks.upload({ file, filename, purpose }, { files, calls });
            const id = `file-${++nextFile}`;
            const record = { id, filename, purpose, bytes: Buffer.byteLength(await file.text()), content: await file.text(), status: 'processed' };
            files.set(id, record);
            return record;
        },
        async createBatch(options) {
            calls.create.push(structuredClone(options));
            if (hooks.create) return hooks.create(options, { batches, calls });
            const id = `batch-${++nextBatch}`;
            const record = {
                id, status: 'in_progress', endpoint: options.endpoint, input_file_id: options.input_file_id,
                metadata: options.metadata, request_counts: { total: initialRows.length, completed: 0, failed: 0 },
            };
            batches.set(id, record);
            return { ...record };
        },
        async listFiles(options = {}) {
            calls.listFiles++;
            if (hooks.listFiles) return hooks.listFiles(options, files);
            return { object: 'list', data: [...files.values()].map(({ content, ...item }) => item), has_more: false };
        },
        async listBatches() {
            calls.listBatches++;
            if (hooks.listBatches) return hooks.listBatches(batches);
            return { object: 'list', data: [...batches.values()].map(item => ({ ...item })), has_more: false };
        },
        async retrieveBatch(id) {
            const item = batches.get(id);
            if (!item) throw new VoyageApiError('missing', { operation: 'batch retrieval', kind: 'http', status: 404 });
            return { ...item };
        },
        async cancelBatch(id) {
            calls.cancel++;
            const item = batches.get(id);
            item.status = 'cancelling';
            return { ...item };
        },
        async retrieveFile(id) {
            const item = files.get(id);
            if (!item) throw new VoyageApiError('missing', { operation: 'file retrieval', kind: 'http', status: 404 });
            const metadata = { ...item };
            delete metadata.content;
            return metadata;
        },
        async retrieveFileContent(id) {
            const item = files.get(id);
            if (!item) throw new VoyageApiError('missing', { operation: 'file content retrieval', kind: 'http', status: 404 });
            return item.content;
        },
        async deleteFile(id) {
            files.delete(id);
            return { id, object: 'file' };
        },
        async bulkDeleteFiles({ file_ids }) {
            calls.bulkDelete++;
            for (const id of file_ids) files.delete(id);
            return { object: 'list', data: [] };
        },
    };
    const publications = [];
    const ctx = {
        dir, client, credentialId, version,
        async check() { if (hooks.check) return hooks.check(); },
        async snapshot() { return { version: state.version, rows: state.rows.map(row => ({ ...row })) }; },
        async publish(value) { publications.push(structuredClone(value)); if (hooks.publish) return hooks.publish(value); },
    };
    return { dir, state, files, batches, calls, ctx, publications, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}
async function start(h) {
    return batchAction(h.ctx, { action: 'batch.start', confirmed: true, model: 'voyage-4' });
}
function embeddingLine(jobId, index, value) {
    const vector = new Array(1024).fill(0);
    vector[0] = value;
    return JSON.stringify({
        batch_id: 'batch-1', custom_id: `${jobId}:${index}`,
        response: { status_code: 200, body: { object: 'list', data: [{ object: 'embedding', index: 0, embedding: vector }], model: 'voyage-4' }, error: null },
    });
}

test('batch start requires explicit confirmation and keeps provider metadata and local ledger scoped', async t => {
    const h = await harness();
    t.after(h.cleanup);
    await assert.rejects(batchAction(h.ctx, { action: 'batch.start', model: 'voyage-4' }), error => error.publicMessage.includes('Confirm'));
    assert.equal(h.calls.upload.length, 0);
    const result = await start(h);
    assert.equal(result.job.status, 'in_progress');
    assert.equal(h.calls.upload.length, 1);
    assert.equal(h.calls.create.length, 1);
    assert.equal(h.calls.create[0].request_params.output_dimension, 1024);
    assert.equal(h.calls.create[0].request_params.output_dtype, 'float');
    assert.deepEqual(Object.keys(h.calls.create[0].metadata).sort(), ['stcs_input_sha256', 'stcs_job']);
    const ledgerPath = path.join(h.dir, `.voyage-batch-${credentialId}.json`);
    const ledger = await fs.readFile(ledgerPath, 'utf8');
    assert.equal(ledger.includes(initialRows[0].text), false);
    assert.equal(ledger.includes('synthetic-key'), false);
    const view = await batchView({ dir: h.dir, credentialId, version: undefined });
    assert.equal(view.jobs.length, 1);
    assert.equal(view.jobs[0].id, result.job.id);
    assert.deepEqual(view.files.map(file => file.role), ['input']);
});

test('unknown create acknowledgment reconciles by job and input digest without resubmitting', async t => {
    let returnedLostAck = false;
    const h = await harness({ hooks: {
        create(options, { batches, calls }) {
            const id = 'batch-reconciled';
            const record = { id, status: 'in_progress', endpoint: options.endpoint, input_file_id: options.input_file_id,
                metadata: options.metadata, request_counts: { total: initialRows.length, completed: 0, failed: 0 } };
            batches.set(id, record);
            if (!returnedLostAck) { returnedLostAck = true; throw apiError(); }
            return { ...record };
        },
    } });
    t.after(h.cleanup);
    await assert.rejects(start(h), error => error.code === 'transport' && !error.message.includes('provider-private-message-do-not-show'));
    const view = await batchView({ dir: h.dir, credentialId });
    const job = view.jobs[0];
    const recovered = await batchAction(h.ctx, { action: 'batch.start', confirmed: true, model: 'voyage-4' });
    assert.equal(recovered.job.remoteId, 'batch-reconciled');
    assert.equal(h.calls.create.length, 1);
    assert.equal(h.calls.listBatches, 1);
    assert.equal(job.status, 'submission_unknown');
});

test('unknown upload acknowledgment is content-hash reconciled before batch submission', async t => {
    let lostAck = false;
    const h = await harness({ hooks: {
        async upload({ file, filename, purpose }, { files }) {
            const content = await file.text();
            const record = { id: 'file-reconciled', filename, purpose, bytes: Buffer.byteLength(content), content, status: 'processed' };
            files.set(record.id, record);
            if (!lostAck) { lostAck = true; throw apiError(); }
            return record;
        },
    } });
    t.after(h.cleanup);
    await assert.rejects(start(h), error => error.code === 'transport' && !error.message.includes('provider-private-message-do-not-show'));
    assert.equal(h.calls.create.length, 0);
    const result = await start(h);
    assert.equal(result.job.inputFileId, 'file-reconciled');
    assert.equal(h.calls.upload.length, 1);
    assert.equal(h.calls.listFiles, 1);
    assert.equal(h.calls.create.length, 1);
});

test('apply restores provider output order and requires an exact 1024-float match', async t => {
    const h = await harness();
    t.after(h.cleanup);
    const { job } = await start(h);
    const remote = h.batches.get(job.remoteId);
    remote.status = 'completed';
    remote.request_counts = { total: initialRows.length, completed: initialRows.length, failed: 0 };
    remote.output_file_id = 'file-output';
    h.files.set('file-output', { id: 'file-output', filename: 'output.jsonl', purpose: 'batch', bytes: 0,
        content: [embeddingLine(job.id, 1, 0.75), embeddingLine(job.id, 0, 0.25)].join('\n'), status: 'processed' });
    const applied = await batchAction(h.ctx, { action: 'batch.apply', id: job.id });
    assert.equal(applied.job.status, 'applied');
    assert.equal(applied.job.applied, true);
    assert.equal(h.publications.length, 1);
    assert.deepEqual(h.publications[0].rows.map(row => row.id), initialRows.map(row => row.id));
    assert.equal(h.publications[0].version, h.ctx.version);
    assert.equal(h.publications[0].rows[0].vector[0], 0.25);
    assert.equal(h.publications[0].rows[1].vector[0], 0.75);
    assert.equal(h.calls.create[0].request_params.model, 'voyage-4');
    assert.equal('request_params' in remote, false, 'official list response can omit request_params');
});

test('stale active library blocks apply and malformed output never publishes partial vectors', async t => {
    const h = await harness();
    t.after(h.cleanup);
    const { job } = await start(h);
    const remote = h.batches.get(job.remoteId);
    remote.status = 'completed';
    remote.request_counts = { total: initialRows.length, completed: initialRows.length, failed: 0 };
    remote.output_file_id = 'file-output';
    h.files.set('file-output', { id: 'file-output', filename: 'output.jsonl', purpose: 'batch', bytes: 0,
        content: [embeddingLine(job.id, 0, 0.1)].join('\n'), status: 'processed' });
    await assert.rejects(batchAction(h.ctx, { action: 'batch.apply', id: job.id }), error => error.publicMessage.includes('count'));
    assert.equal(h.publications.length, 0);
    const job2Harness = await harness();
    t.after(job2Harness.cleanup);
    const { job: job2 } = await start(job2Harness);
    const remote2 = job2Harness.batches.get(job2.remoteId);
    remote2.status = 'completed';
    remote2.request_counts = { total: initialRows.length, completed: initialRows.length, failed: 0 };
    remote2.output_file_id = 'file-output';
    job2Harness.files.set('file-output', { id: 'file-output', filename: 'output.jsonl', purpose: 'batch', bytes: 0,
        content: [embeddingLine(job2.id, 1, 0.5), embeddingLine(job2.id, 0, 0.5)].join('\n'), status: 'processed' });
    await batchAction(job2Harness.ctx, { action: 'batch.status', id: job2.id });
    job2Harness.state.rows[0].text += ' changed after submit';
    const rebuilt = await start(job2Harness);
    assert.notEqual(rebuilt.job.id, job2.id);
    const view = await batchView({ dir: job2Harness.dir, credentialId });
    assert.equal(view.jobs.find(item => item.id === job2.id).status, 'stale');
    assert.equal(view.jobs.find(item => item.id === job2.id).canApply, false);
    await assert.rejects(batchAction(job2Harness.ctx, { action: 'batch.apply', id: job2.id }), error => error.publicMessage.includes('cannot be applied'));
    assert.equal(job2Harness.publications.length, 0);
});

test('save and credential ledger boundaries prevent cross-scope file access', async t => {
    const h = await harness();
    t.after(h.cleanup);
    const { job } = await start(h);
    const otherCredential = { ...h.ctx, credentialId: 'b'.repeat(64) };
    const empty = await batchView(otherCredential);
    assert.deepEqual(empty, { jobs: [], files: [] });
    await assert.rejects(batchAction(otherCredential, { action: 'file.download', id: job.inputFileId }),
        error => error.publicMessage.includes('active save and credential'));
    const filtered = await batchAction(h.ctx, { action: 'batch.list' });
    assert.equal(filtered.data.length, 1);
    assert.equal(filtered.data[0].id, job.remoteId);
});

test('only a definite rejection permits a second deliberate cancellation', async t => {
    for (const outcome of ['not-sent', 'not-applied', 'unknown']) {
        const h = await harness();
        t.after(h.cleanup);
        const { job } = await start(h);
        let attempts = 0;
        const cancel = h.ctx.client.cancelBatch;
        h.ctx.client.cancelBatch = async id => {
            if (++attempts === 1) throw new VoyageApiError('test rejection', {
                operation: 'batch cancellation', kind: 'http', status: 429, remoteOutcome: outcome,
            });
            return cancel(id);
        };
        const action = { action: 'batch.cancel', id: job.id };
        await assert.rejects(batchAction(h.ctx, action));
        if (outcome === 'unknown') await assert.rejects(batchAction(h.ctx, action));
        else assert.equal((await batchAction(h.ctx, action)).job.status, 'cancelling');
        assert.equal(attempts, outcome === 'unknown' ? 1 : 2);
    }
});

test('status and cancellation use local job identity and never repeat an uncertain cancel', async t => {
    const h = await harness();
    t.after(h.cleanup);
    const { job } = await start(h);
    const status = await batchAction(h.ctx, { action: 'batch.status', id: job.id });
    assert.equal(status.job.status, 'in_progress');
    const cancelled = await batchAction(h.ctx, { action: 'batch.cancel', id: job.id });
    assert.equal(cancelled.job.status, 'cancelling');
    const checked = await batchAction(h.ctx, { action: 'batch.cancel', id: job.id });
    assert.equal(checked.job.status, 'cancelling');
    assert.equal(h.calls.cancel, 1);
});

test('file info and download require a registered batch file and return content only on explicit download', async t => {
    const h = await harness();
    t.after(h.cleanup);
    const { job } = await start(h);
    const remote = h.batches.get(job.remoteId);
    remote.status = 'completed';
    remote.request_counts = { total: initialRows.length, completed: initialRows.length, failed: 0 };
    remote.output_file_id = 'file-output';
    const output = 'synthetic JSONL output';
    h.files.set('file-output', { id: 'file-output', filename: 'output.jsonl', purpose: 'batch', bytes: output.length, content: output, status: 'processed' });
    await batchAction(h.ctx, { action: 'batch.status', id: job.id });
    const info = await batchAction(h.ctx, { action: 'file.info', id: job.inputFileId });
    assert.equal(info.file.id, job.inputFileId);
    assert.equal(info.file.role, 'input');
    assert.deepEqual(await batchAction(h.ctx, { action: 'file.download', id: 'file-output' }), { content: output });
    await assert.rejects(batchAction(h.ctx, { action: 'file.info', id: 'file-unregistered' }),
        error => error.publicMessage.includes('not registered'));
});

test('file list intersects provider pages with known local resources and bulk deletion verifies results', async t => {
    const h = await harness();
    t.after(h.cleanup);
    const { job } = await start(h);
    const remote = h.batches.get(job.remoteId);
    remote.status = 'completed';
    remote.request_counts = { total: initialRows.length, completed: initialRows.length, failed: 0 };
    remote.output_file_id = 'file-output';
    h.files.set('file-output', { id: 'file-output', filename: 'output.jsonl', purpose: 'batch', bytes: 2, content: '{}', status: 'processed' });
    h.files.set('file-unrelated', { id: 'file-unrelated', filename: 'other.jsonl', purpose: 'batch', bytes: 9, content: 'private', status: 'processed' });
    await batchAction(h.ctx, { action: 'batch.status', id: job.id });
    const listed = await batchAction(h.ctx, { action: 'file.list' });
    assert.deepEqual(new Set(listed.data.map(file => file.id)), new Set([job.inputFileId, 'file-output']));
    const deleted = await batchAction(h.ctx, { action: 'file.deleteMany', ids: [job.inputFileId, 'file-output'] });
    assert.equal(deleted.deleted, true);
    assert.deepEqual(new Set(deleted.ids), new Set([job.inputFileId, 'file-output']));
    assert.equal(h.calls.bulkDelete, 1);
    assert.equal(h.files.has('file-unrelated'), true);
    const view = await batchView({ dir: h.dir, credentialId });
    assert.equal(view.files.some(file => file.id === 'file-output'), false);
});

test('single deletion reconciles a lost acknowledgment without blind duplicate requests', async t => {
    let lostAck = false;
    const h = await harness();
    t.after(h.cleanup);
    const { job } = await start(h);
    const remote = h.batches.get(job.remoteId);
    remote.status = 'completed';
    await batchAction(h.ctx, { action: 'batch.status', id: job.id });
    const originalDelete = h.ctx.client.deleteFile;
    h.ctx.client.deleteFile = async id => {
        if (!lostAck) {
            lostAck = true;
            h.files.delete(id);
            throw apiError();
        }
        return originalDelete(id);
    };
    await assert.rejects(batchAction(h.ctx, { action: 'file.delete', id: job.inputFileId }), error => error.code === 'transport');
    const reconciled = await batchAction(h.ctx, { action: 'file.delete', id: job.inputFileId });
    assert.equal(reconciled.deleted, true);
    assert.equal(h.files.has(job.inputFileId), false);
});

test('start requires the snapshot version to equal the caller version before upload', async t => {
    const h = await harness({ version: 'snapshot-v1' });
    t.after(h.cleanup);
    h.ctx.version = 'caller-v2';
    await assert.rejects(start(h), error => error.publicMessage.includes('changed'));
    assert.equal(h.calls.upload.length, 0);
    assert.equal(h.calls.create.length, 0);
});
