import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { libraryAction, libraryView, publish, referenceCandidates, referenceVersion, snapshot } from '../voyage-connector/library.mjs';

const KEY_DOC_ID = '11111111-1111-4111-8111-111111111111';
const STALE_ID = '22222222-2222-4222-8222-222222222222';
const PNG_DATA_URI = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/t8kAAAAASUVORK5CYII=';

function unit(axis) {
    const vector = new Array(1024).fill(0);
    vector[axis] = 1;
    return vector;
}
function axisForText(text) {
    return /key|archive|blue/iu.test(text) ? 0 : 1;
}
function response(model, inputs, vectorFor) {
    return { model, data: inputs.map((input, index) => ({ index, embedding: vectorFor(input) })) };
}
async function createFixture() {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stcs-voyage-library-'));
    const calls = [];
    const state = { failTextAt: 0, failVisualAt: 0, wrongTextModel: null, wrongVisualModel: null, beforeText: null, beforeVisual: null };
    let textCount = 0;
    let visualCount = 0;
    const client = {
        async embeddings(options, requestOptions = {}) {
            textCount++;
            calls.push({ type: 'text', options, requestOptions });
            if (state.beforeText) await state.beforeText({ options, requestOptions, count: textCount });
            if (state.failTextAt === textCount) throw new Error('PRIVATE_PROVIDER_BODY synthetic-key-only');
            return response(state.wrongTextModel || options.model, options.input,
                input => unit(axisForText(input)));
        },
        async multimodalEmbeddings(options, requestOptions = {}) {
            visualCount++;
            calls.push({ type: 'visual', options, requestOptions });
            if (state.beforeVisual) await state.beforeVisual({ options, requestOptions, count: visualCount });
            if (state.failVisualAt === visualCount) throw new Error('PRIVATE_VISUAL_PROVIDER_BODY synthetic-key-only');
            const inputText = input => input?.content?.find(item => item.type === 'text')?.text || '';
            return response(state.wrongVisualModel || options.model, options.inputs,
                input => unit(axisForText(inputText(input))));
        },
    };
    const ctx = {
        dir, client, signal: new AbortController().signal,
        credentialId: 'synthetic-account-identity', revision: 7,
        async check() {},
    };
    return {
        dir, ctx, calls, state,
        async dispose() { await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 20 }); },
        async view() { return libraryView(ctx); },
        async action(action, body = {}) {
            const view = await libraryView(ctx);
            return libraryAction(ctx, { action, version: view.version, ...body });
        },
        async putDocument(fields) {
            const view = await libraryView(ctx);
            return libraryAction(ctx, { action: 'text.put', version: view.version, ...fields });
        },
    };
}
async function addDocuments(fixture, count, start = 0) {
    let view = await fixture.view();
    for (let index = 0; index < count; index++) {
        view = await libraryAction(fixture.ctx, {
            action: 'text.put', version: view.version, id: '30000000-0000-4000-8000-' + String(start + index).padStart(12, '0'),
            title: 'Entry ' + (start + index), kind: 'lore', text: 'Ordinary entry number ' + (start + index) + '.',
            active: true,
        });
    }
    return view;
}

test('the local text library defaults to Voyage 4, uses explicit indexing, and guards stale edits', async t => {
    const fixture = await createFixture();
    t.after(() => fixture.dispose());
    let view = await fixture.view();
    assert.equal(view.text.model, 'voyage-4');
    assert.deepEqual(view.models.text, ['voyage-4', 'voyage-3']);
    assert.equal(view.text.progress.status, 'empty');
    assert.deepEqual(await referenceCandidates(fixture.ctx, 'a key'), { version: 't0', rows: [] });
    assert.equal(await referenceVersion(fixture.ctx), 't0');
    assert.equal(fixture.calls.length, 0);

    const first = await libraryAction(fixture.ctx, {
        action: 'text.put', version: view.version, id: KEY_DOC_ID, title: 'Archive key',
        kind: 'lore', text: 'A brass key rests in the west archive.', active: true,
    });
    assert.equal(first.text.progress.status, 'needs-migration');
    assert.equal(first.text.progress.requiresMigration, true);
    assert.equal(fixture.calls.length, 0, 'editing text is local until explicit indexing');
    await assert.rejects(libraryAction(fixture.ctx, {
        action: 'text.put', version: view.version, title: 'Stale', kind: 'lore', text: 'Old UI edit.', active: true,
    }), /changed|reload/iu);

    const snap = await snapshot(fixture.ctx);
    assert.equal(snap.version, 't1');
    assert.deepEqual(snap.rows, [{ id: KEY_DOC_ID, text: 'Title: Archive key\nKind: lore\n\nA brass key rests in the west archive.' }]);
    view = await libraryAction(fixture.ctx, {
        action: 'text.migrate', version: first.version, model: 'voyage-3', confirmed: true,
    });
    assert.equal(view.text.model, 'voyage-3');
    assert.equal(view.text.previous, null);
    assert.equal(view.text.progress.status, 'ready');
    assert.equal(fixture.calls.length, 1);
    assert.deepEqual(fixture.calls[0].options, {
        input: snap.rows.map(row => row.text), model: 'voyage-3', input_type: 'document',
    });
    assert.equal(fixture.calls[0].requestOptions.signal, fixture.ctx.signal);
    assert.equal(await referenceVersion(fixture.ctx), 't3');

    const found = await libraryAction(fixture.ctx, { action: 'text.search', query: 'Where is the key?' });
    assert.equal(found.results[0].id, KEY_DOC_ID);
    assert.equal(found.results[0].text, 'A brass key rests in the west archive.');
    const automatic = await referenceCandidates(fixture.ctx, 'Where is the key?');
    assert.equal(automatic.version, await referenceVersion(fixture.ctx));
    assert.equal(automatic.rows[0].id, KEY_DOC_ID);
    const unrelated = await referenceCandidates(fixture.ctx, 'A map is missing.');
    assert.deepEqual(unrelated.rows, [], 'automatic candidates below the 0.2 threshold are omitted');
});

test('batch snapshot and publish use the same canonical text and compare-and-swap version', async t => {
    const fixture = await createFixture();
    t.after(() => fixture.dispose());
    let view = await fixture.putDocument({ id: KEY_DOC_ID, title: 'The key', kind: 'item', text: 'A silver key.', active: true });
    const prepared = await snapshot(fixture.ctx);
    assert.deepEqual(prepared.rows, [{ id: KEY_DOC_ID, text: 'Title: The key\nKind: item\n\nA silver key.' }]);
    const published = await publish(fixture.ctx, {
        version: prepared.version, model: 'voyage-4', rows: [{ id: KEY_DOC_ID, vector: unit(0) }],
    });
    assert.equal(published.text.model, 'voyage-4');
    assert.equal(published.text.progress.status, 'ready');
    await assert.rejects(publish(fixture.ctx, {
        version: prepared.version, model: 'voyage-4', rows: [{ id: KEY_DOC_ID, vector: unit(0) }],
    }), /changed|reload/iu);
    view = await fixture.view();
    assert.equal(view.documents.length, 1);
});

test('a failed later batch preserves the active index, resumes at saved progress, and rolls back', async t => {
    const fixture = await createFixture();
    t.after(() => fixture.dispose());
    let view = await fixture.putDocument({
        id: KEY_DOC_ID, title: 'Archive key', kind: 'lore',
        text: 'The key remains in the archive.', active: true,
    });
    view = await libraryAction(fixture.ctx, {
        action: 'text.migrate', version: view.version, model: 'voyage-3', confirmed: true,
    });
    view = await addDocuments(fixture, 17, 100);
    fixture.state.failTextAt = fixture.calls.filter(call => call.type === 'text').length + 2;
    await assert.rejects(libraryAction(fixture.ctx, {
        action: 'text.migrate', version: view.version, model: 'voyage-4', confirmed: true,
    }), error => {
        assert.doesNotMatch(error.message, /PRIVATE_PROVIDER_BODY|synthetic-key-only/u);
        return true;
    });
    view = await fixture.view();
    assert.equal(view.text.model, 'voyage-3', 'the active model stays visible during staging');
    assert.equal(view.text.progress.status, 'pending');
    assert.equal(view.text.progress.model, 'voyage-4');
    assert.equal(view.text.progress.completed, 16);
    assert.equal(view.text.progress.total, 18);

    const pending = JSON.parse(await readFile(path.join(fixture.dir, 'semantic-text-library.json'), 'utf8')).pending;
    assert.equal(new Set(pending.vectors.map(row => row.id)).size, pending.vectors.length);
    assert.ok(pending.vectors.every((row, index) => row.id === pending.sources[index].id
        && row.fingerprint === pending.sources[index].fingerprint));

    const oldMatch = await libraryAction(fixture.ctx, { action: 'text.search', query: 'Where is the archive key?' });
    assert.equal(oldMatch.results[0].id, KEY_DOC_ID, 'the old active index remains searchable while a replacement is staged');
    fixture.state.failTextAt = 0;
    const beforeResumeCalls = fixture.calls.filter(call => call.type === 'text').length;
    view = await libraryAction(fixture.ctx, { action: 'text.resume', version: view.version });
    const resumedCalls = fixture.calls.filter(call => call.type === 'text').slice(beforeResumeCalls);
    assert.deepEqual(resumedCalls.map(call => call.options.input.length), [2], 'saved vectors are reused and only the remaining inputs are sent');
    assert.equal(view.text.model, 'voyage-4');
    assert.equal(view.text.previous, 'voyage-3');
    assert.equal(view.text.progress.status, 'ready');

    view = await libraryAction(fixture.ctx, { action: 'text.rollback', version: view.version });
    assert.equal(view.text.model, 'voyage-3');
    assert.equal(view.text.previous, 'voyage-4');
});


test('visual images stay local until explicitly indexed and preview is a single explicit read', async t => {
    const fixture = await createFixture();
    t.after(() => fixture.dispose());
    let view = await fixture.view();
    assert.deepEqual(view.models.visual, ['voyage-multimodal-3.5', 'voyage-multimodal-3']);
    assert.equal(view.visual.model, 'voyage-multimodal-3.5');
    assert.equal(view.visual.enabled, false);

    await assert.rejects(libraryAction(fixture.ctx, {
        action: 'visual.put', version: view.version, title: 'Blue image', image: PNG_DATA_URI,
    }), /confirm/iu);
    view = await libraryAction(fixture.ctx, {
        action: 'visual.put', version: view.version, title: 'Blue image', image: PNG_DATA_URI, confirmed: true,
    });
    assert.equal(view.images.length, 1);
    assert.equal('dataUri' in view.images[0], false);
    assert.equal(fixture.calls.length, 0, 'local visual input does not reach the provider');
    await assert.rejects(libraryAction(fixture.ctx, { action: 'visual.search', query: 'blue' }), /activated/iu);
    assert.equal(fixture.calls.length, 0);

    view = await libraryAction(fixture.ctx, {
        action: 'visual.migrate', version: view.version, model: 'voyage-multimodal-3', confirmed: true,
    });
    assert.equal(view.visual.model, 'voyage-multimodal-3');
    assert.equal(view.visual.enabled, true);
    assert.equal(fixture.calls[0].options.model, 'voyage-multimodal-3');
    assert.equal(fixture.calls[0].options.input_type, 'document');
    assert.match(fixture.calls[0].options.inputs[0].content[1].image_base64, /^data:image\/png;base64,/u);

    const results = await libraryAction(fixture.ctx, { action: 'visual.search', query: 'blue' });
    assert.equal(results.results.length, 1);
    assert.equal(results.results[0].title, 'Blue image');
    assert.equal('image' in results.results[0], false, 'search results do not expose image data');
    const imageId = view.images[0].id;
    assert.deepEqual(await libraryAction(fixture.ctx, { action: 'visual.read', id: imageId }),
        { title: 'Blue image', image: PNG_DATA_URI });
});

test('visual replacement resumes from pinned progress and keeps the old model searchable', async t => {
    const fixture = await createFixture();
    t.after(() => fixture.dispose());
    let view = await fixture.view();
    view = await libraryAction(fixture.ctx, {
        action: 'visual.put', version: view.version, title: 'Blue original', image: PNG_DATA_URI, confirmed: true,
    });
    view = await libraryAction(fixture.ctx, {
        action: 'visual.migrate', version: view.version, model: 'voyage-multimodal-3', confirmed: true,
    });
    for (let index = 1; index < 5; index++) {
        view = await libraryAction(fixture.ctx, {
            action: 'visual.put', version: view.version, title: 'Other image ' + index, image: PNG_DATA_URI, confirmed: true,
        });
    }

    fixture.state.failVisualAt = fixture.calls.filter(call => call.type === 'visual').length + 2;
    await assert.rejects(libraryAction(fixture.ctx, {
        action: 'visual.migrate', version: view.version, model: 'voyage-multimodal-3.5', confirmed: true,
    }), /library embedding/iu);
    view = await fixture.view();
    assert.equal(view.visual.model, 'voyage-multimodal-3');
    assert.equal(view.visual.progress.completed, 4);
    assert.equal(view.visual.progress.total, 5);
    const priorSearch = await libraryAction(fixture.ctx, { action: 'visual.search', query: 'blue scene' });
    assert.equal(priorSearch.results[0].title, 'Blue original');

    fixture.state.failVisualAt = 0;
    const callCount = fixture.calls.filter(call => call.type === 'visual').length;
    view = await libraryAction(fixture.ctx, { action: 'visual.resume', version: view.version });
    const resumed = fixture.calls.filter(call => call.type === 'visual').slice(callCount);
    assert.deepEqual(resumed.map(call => call.options.inputs.length), [1]);
    assert.equal(view.visual.model, 'voyage-multimodal-3.5');
    assert.equal(view.visual.previous, 'voyage-multimodal-3');
    view = await libraryAction(fixture.ctx, { action: 'visual.rollback', version: view.version });
    assert.equal(view.visual.model, 'voyage-multimodal-3');
});

test('a deleted and re-created text identity cannot reuse a stale vector', async t => {
    const fixture = await createFixture();
    t.after(() => fixture.dispose());
    let view = await fixture.putDocument({
        id: STALE_ID, title: 'Old archive key', kind: 'item', text: 'A key is in the archive.', active: true,
    });
    view = await libraryAction(fixture.ctx, {
        action: 'text.migrate', version: view.version, model: 'voyage-4', confirmed: true,
    });
    view = await libraryAction(fixture.ctx, { action: 'text.remove', version: view.version, id: STALE_ID });
    await libraryAction(fixture.ctx, {
        action: 'text.put', version: view.version, id: STALE_ID, title: 'Old archive key',
        kind: 'item', text: 'A key is in the archive.', active: true,
    });
    const beforeSearch = fixture.calls.length;
    assert.deepEqual((await referenceCandidates(fixture.ctx, 'Where is the key?')).rows, []);
    assert.equal(fixture.calls.length, beforeSearch, 'unindexed replacement text does not trigger an automatic query');
});

test('automatic search drops late results after a concurrent deletion', async t => {
    const fixture = await createFixture();
    t.after(() => fixture.dispose());
    let view = await fixture.putDocument({
        id: KEY_DOC_ID, title: 'Archive key', kind: 'lore', text: 'The key rests in the archive.', active: true,
    });
    view = await libraryAction(fixture.ctx, {
        action: 'text.migrate', version: view.version, model: 'voyage-4', confirmed: true,
    });
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    let releaseCall;
    const waiting = new Promise(resolve => { releaseCall = resolve; });
    fixture.state.beforeText = async ({ options }) => {
        if (options.input_type === 'query') {
            fixture.state.beforeText = null;
            markStarted();
            await waiting;
        }
    };
    const search = libraryAction(fixture.ctx, { action: 'text.search', query: 'Where is the key?' });
    await started;
    view = await fixture.view();
    await libraryAction(fixture.ctx, { action: 'text.remove', version: view.version, id: KEY_DOC_ID });
    releaseCall();
    assert.deepEqual(await search, { results: [] });
});

test('interrupted staging is pinned to its credential and revision and can be rolled back', async t => {
    const fixture = await createFixture();
    t.after(() => fixture.dispose());
    let view = await fixture.putDocument({
        id: KEY_DOC_ID, title: 'Archive key', kind: 'lore', text: 'The key stays in the archive.', active: true,
    });
    fixture.state.failTextAt = 1;
    await assert.rejects(libraryAction(fixture.ctx, {
        action: 'text.migrate', version: view.version, model: 'voyage-3', confirmed: true,
    }));
    view = await fixture.view();
    assert.equal(view.text.progress.status, 'pending');
    const changedCredential = { ...fixture.ctx, credentialId: 'rotated-account' };
    await assert.rejects(libraryAction(changedCredential, { action: 'text.resume', version: view.version }), /different Voyage settings/iu);
    const changedRevision = { ...fixture.ctx, revision: fixture.ctx.revision + 1 };
    await assert.rejects(libraryAction(changedRevision, { action: 'text.resume', version: view.version }), /different Voyage settings/iu);
    const rolledBack = await libraryAction(changedCredential, { action: 'text.rollback', version: view.version });
    assert.equal(rolledBack.text.progress.status, 'needs-migration');
    assert.equal(rolledBack.text.model, 'voyage-4');
});

test('corrupt staged vectors stay separate from the readable active index and cannot resume', async t => {
    const fixture = await createFixture();
    t.after(() => fixture.dispose());
    let view = await fixture.putDocument({
        id: KEY_DOC_ID, title: 'Archive key', kind: 'lore', text: 'The key remains in the archive.', active: true,
    });
    view = await libraryAction(fixture.ctx, {
        action: 'text.migrate', version: view.version, model: 'voyage-3', confirmed: true,
    });
    view = await addDocuments(fixture, 17, 400);
    fixture.state.failTextAt = fixture.calls.filter(call => call.type === 'text').length + 2;
    await assert.rejects(libraryAction(fixture.ctx, {
        action: 'text.migrate', version: view.version, model: 'voyage-4', confirmed: true,
    }));
    const file = path.join(fixture.dir, 'semantic-text-library.json');
    const persisted = JSON.parse(await readFile(file, 'utf8'));
    persisted.pending.vectors[0].fingerprint = 'f'.repeat(64);
    await writeFile(file, JSON.stringify(persisted));
    view = await fixture.view();
    assert.equal(view.text.model, 'voyage-3');
    assert.equal(view.text.progress.status, 'invalid');
    const beforeResume = fixture.calls.filter(call => call.type === 'text').length;
    await assert.rejects(libraryAction(fixture.ctx, { action: 'text.resume', version: view.version }), /changed during migration|invalid/iu);
    assert.equal(fixture.calls.filter(call => call.type === 'text').length, beforeResume);
    const readable = await libraryAction(fixture.ctx, { action: 'text.search', query: 'Where is the archive key?' });
    assert.equal(readable.results[0].id, KEY_DOC_ID);
    view = await libraryAction(fixture.ctx, { action: 'text.rollback', version: view.version });
    assert.equal(view.text.model, 'voyage-3');
    assert.equal(view.text.progress.status, 'needs-migration');
});
