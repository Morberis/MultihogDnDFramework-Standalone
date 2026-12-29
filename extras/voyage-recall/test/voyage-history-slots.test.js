import test from 'node:test';
import assert from 'node:assert/strict';
import { historyEmbedder } from '../voyage-connector/history.mjs';

const vector = () => [1, ...Array(1023).fill(0)];
const deferred = () => Promise.withResolvers();

test('automatic history embeddings cap warm concurrency, reserve a Send slot, prioritize Send, and recheck consent',
    { timeout: 5000 }, async t => {
        const names = ['warm-a1', 'warm-b1', 'warm-a2', 'warm-b2', 'warm-cancelled', 'send-a1', 'send-b1', 'manual-migration'];
        const started = new Map(names.map(name => [name, deferred()]));
        const releases = new Map(names.map(name => [name, deferred()]));
        const requests = [];
        t.after(() => { for (const gate of releases.values()) gate.resolve(); });

        const request = async (_url, options) => {
            const body = JSON.parse(options.body);
            const name = body.inputs[0][0];
            requests.push({ name, inputType: body.input_type, body });
            started.get(name)?.resolve();
            await releases.get(name).promise;
            options.signal?.throwIfAborted();
            return Response.json({ model: body.model, data: [{ index: 0,
                data: body.inputs[0].map((_, index) => ({ index, embedding: vector() })) }] });
        };
        const makeEmbed = (chatId, priority, name) => {
            let enabled = true;
            const ctx = { key: 'synthetic-offline-key', binding: { chatId }, grant: { dimensions: 1024 },
                signal: new AbortController().signal,
                check: async () => { if (!enabled) throw Object.assign(new Error('Synthetic consent revoked.'), { status: 403 }); },
                send: request };
            return { run: (signal = ctx.signal) => historyEmbedder(ctx, null, 1024, priority)(
                [name], 'document', 'voyage-context-3', { signal }), revoke: () => { enabled = false; } };
        };
        const call = (name, chatId, priority) => makeEmbed(chatId, priority, name).run();

        const warmA1 = call('warm-a1', 'save-a', 'warm');
        const warmB1 = call('warm-b1', 'save-b', 'warm');
        const warmA2 = call('warm-a2', 'save-a', 'warm');
        await Promise.all(['warm-a1', 'warm-b1', 'warm-a2'].map(name => started.get(name).promise));

        const queuedWarm = makeEmbed('save-b', 'warm', 'warm-b2');
        const warmB2 = queuedWarm.run();
        const abort = new AbortController();
        // Install cancellation on a queued operation after its slot request is registered.
        // The context uses the supplied per-call signal while waiting for capacity.
        const cancelledContext = makeEmbed('save-c', 'warm', 'warm-cancelled');
        const cancelled = cancelledContext.run(abort.signal);
        abort.abort();
        await assert.rejects(cancelled, error => error?.name === 'AbortError');

        const sendA1 = call('send-a1', 'save-a', 'send');
        await started.get('send-a1').promise;
        assert.equal(requests.length, 4, 'three warm jobs may not occupy the reserved fourth automatic slot');
        assert.equal(requests.some(row => row.name === 'warm-b2'), false);

        const sendB1 = call('send-b1', 'save-b', 'send');
        const manual = call('manual-migration', 'save-c', null);
        await started.get('manual-migration').promise;
        assert.equal(requests.length, 5, 'explicit migration keeps its existing unbounded manual path');

        releases.get('warm-a1').resolve();
        await started.get('send-b1').promise;
        queuedWarm.revoke();
        releases.get('warm-b1').resolve();
        await assert.rejects(warmB2, /Synthetic consent revoked/u,
            'a queued warm job must recheck save consent after it acquires capacity');
        assert.equal(requests.some(row => row.name === 'warm-b2'), false);
        assert.equal(requests.some(row => row.name === 'warm-cancelled'), false,
            'aborted waiters must be removed without a provider request');

        for (const name of ['warm-a2', 'send-a1', 'send-b1', 'manual-migration']) releases.get(name).resolve();
        const results = await Promise.all([warmA1, warmB1, warmA2, sendA1, sendB1, manual]);
        assert.ok(results.every(rows => Array.isArray(rows) && rows.length === 1));
        assert.deepEqual(requests.map(row => row.name).sort(),
            ['manual-migration', 'send-a1', 'send-b1', 'warm-a1', 'warm-a2', 'warm-b1'].sort());
        assert.ok(requests.every(row => row.inputType === 'document'));
        assert.ok(requests.every(row => row.body.inputs[0].length === 1 && row.body.inputs[0][0] === row.name),
            'content stays within each caller and is never shared across bindings');
    });
