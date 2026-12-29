import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { initialState, embedRawMemoryPassages, rawMemoryGroupKeys } from '../src/service/voyage/core.mjs';
import { operate, prepareRawMemoryProgress } from '../src/service/voyage/service.mjs';

const gameId = '11111111-1111-4111-8111-111111111111';
const scopeId = '22222222-2222-4222-8222-222222222222';
const otherScopeId = '33333333-3333-4333-8333-333333333333';
const chatKey = 'campaign-one';
const model = 'voyage-context-4';

function vectorFor() {
    return [1, ...new Array(1023).fill(0)];
}

function sourceRows(start, end) {
    return Array.from({ length: end - start + 1 }, (_, offset) => {
        const sourceIndex = start + offset;
        return {
            role: 'assistant',
            speaker: 'Scout',
            sourceIndex,
            text: [201, 205].includes(sourceIndex) ? 'The duplicate passage.' : `Unique passage ${sourceIndex}.` + (sourceIndex === 207 ? '' : 'x'.repeat(400)),
        };
    });
}

async function createFixture() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'stcs-voyage-memory-cache-'));
    const state = initialState();
    state.games.push({ id: gameId, name: 'Synthetic game', documents: [] });
    state.scopes.push({
        id: scopeId,
        gameId,
        chatKey,
        name: 'Synthetic playthrough',
        referenceGameIds: [],
        referencesEnabled: false,
        memoryEnabled: true,
        referenceBudget: 1000,
        memoryBudget: 1000,
        memory: { groups: [], snapshot: '', messageCount: 0 },
    });
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'state.json'), JSON.stringify(state));
    await writeFile(path.join(root, 'account.json'), JSON.stringify({ key: 'synthetic-key-only' }));
    const calls = [];
    const embed = async (texts, kind, selectedModel) => {
        calls.push({ texts: [...texts], kind, model: selectedModel });
        return texts.map(() => vectorFor());
    };
    const retrieve = (messages, selectedScopeId = scopeId, selectedChatKey = chatKey, selectedModel = model, embedder = embed, options = {}) =>
        operate(root, 'retrieve', {
            gameId,
            scopeId: selectedScopeId,
            chatKey: selectedChatKey,
            query: 'Which passage should be recalled?',
            messages,
        }, embedder, options);
    return { root, calls, retrieve };
}

async function removeFixture(fixture) {
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
}

async function readState(root) {
    return JSON.parse(await readFile(path.join(root, 'state.json'), 'utf8'));
}

function messagesIn(scope) {
    return scope.memory.groups.flatMap(group => group.chunks);
}

test('raw memory reuses source-anchored chunks after a two-row head shift and rebuilds current metadata', async () => {
    const warm = await createFixture();
    const cold = await createFixture();
    try {
        const first = await warm.retrieve(sourceRows(0, 208));
        assert.equal(first.indexedMessages, 206);
        assert.ok(first.indexedGroups > 1);
        const firstDocumentCalls = warm.calls.filter(call => call.kind === 'document').length;
        const shifted = sourceRows(2, 210);
        const warmResult = await warm.retrieve(shifted);
        const coldResult = await cold.retrieve(shifted);

        assert.ok(warmResult.indexedGroups < first.indexedGroups,
            'the retained middle source groups reuse their validated vectors');
        assert.equal(warmResult.indexedGroups, 2,
            'only the two changed source-aligned boundary groups need document vectors');
        assert.equal(warm.calls.filter(call => call.kind === 'document').length - firstDocumentCalls, 2);
        assert.deepEqual(warm.calls.filter(call => call.kind === 'document').slice(-2).map(call => call.texts.length), [14, 16],
            'each changed boundary group is re-embedded whole');
        assert.deepEqual(warmResult.memories, coldResult.memories,
            'warm retrieval matches a cold index after the source-window shift');
        assert.deepEqual(warmResult.memories[0], {
            kind: 'memory',
            text: 'Scout (assistant): Unique passage 207.',
            source: 'Chat message 208 · Scout',
            sourceId: `${scopeId}:207`,
            sourceIndex: 207,
            selectedIndex: 205,
            messageIndex: 207,
            speaker: 'Scout',
            role: 'assistant',
            part: 0,
            score: 1,
        });

        const duplicate = warmResult.memories.find(item => item.text === 'Scout (assistant): The duplicate passage.');
        assert.equal(duplicate?.sourceIndex, 205, 'duplicate content keeps the latest selected source attribution');
        assert.equal(warmResult.memories.filter(item => item.text === 'Scout (assistant): The duplicate passage.').length, 1);
        const shiftedChunks = messagesIn((await readState(warm.root)).scopes[0]);
        assert.equal(shiftedChunks.find(chunk => chunk.sourceIndex === 100)?.selectedIndex, 98,
            'reused vectors are attached to metadata rebuilt from the shifted selected rows');

        const shiftedAgain = sourceRows(4, 212);
        const warmSecondShift = await warm.retrieve(shiftedAgain);
        const coldSecondShift = await cold.retrieve(shiftedAgain);
        assert.equal(warmSecondShift.indexedGroups, 2, 'a second head shift rebuilds both changed boundary groups');
        assert.deepEqual(warmSecondShift.memories, coldSecondShift.memories);
        const secondShiftChunks = messagesIn((await readState(warm.root)).scopes[0]);
        assert.equal(secondShiftChunks.find(chunk => chunk.sourceIndex === 100)?.selectedIndex, 96);

        const edited = shiftedAgain.map(message => message.sourceIndex === 50 ? { ...message, text: 'A revised passage at source 50.' } : message);
        const warmEdited = await warm.retrieve(edited);
        const coldEdited = await cold.retrieve(edited);
        assert.equal(warmEdited.indexedGroups, 1, 'one source-aligned group is rebuilt for a single edit');
        assert.deepEqual(warmEdited.memories, coldEdited.memories);
    } finally {
        await removeFixture(warm);
        await removeFixture(cold);
    }
});

test('raw preparation starts with the newest groups and respects its parallel request bound', async () => {
    const rows = sourceRows(0, 100);
    let active = 0, maximumActive = 0;
    const starts = [];
    const result = await embedRawMemoryPassages(rows, [], async texts => {
        active++;
        maximumActive = Math.max(maximumActive, active);
        const positions = texts.join('\n').matchAll(/Unique passage (\d+)\./gu);
        starts.push(Math.max(...[...positions].map(match => Number(match[1]))));
        await new Promise(resolve => setImmediate(resolve));
        active--;
        return texts.map(() => vectorFor());
    }, model, 'synthetic-warm', true, { concurrency: 2, newestFirst: true });
    assert.ok(maximumActive > 1, 'independent groups embed in parallel');
    assert.ok(maximumActive <= 2, 'parallelism stays within the configured bound');
    assert.ok(starts[0] > starts[1], 'the newest source group is dispatched first');
    assert.equal(result.complete, true);
});

test('raw preparation returns verified completed groups on its own deadline and preserves user cancellation', async () => {
    const rows = sourceRows(0, 60);
    const deadline = new AbortController();
    let requested = 0;
    const partial = await embedRawMemoryPassages(rows, [], async texts => {
        requested++;
        return texts.map(() => vectorFor());
    }, model, 'synthetic-partial', true, { concurrency: 1, newestFirst: true,
        deadlineSignal: deadline.signal, returnPartialOnDeadline: true,
        onProgress(progress) { if (progress.completedGroups === 1) deadline.abort(new DOMException('Synthetic budget reached.', 'TimeoutError')); },
    });
    assert.equal(partial.complete, false);
    assert.equal(partial.deadlineReached, true);
    assert.equal(partial.groups.length, 1);
    assert.equal(requested, 1);

    const cancelled = new AbortController();
    await assert.rejects(embedRawMemoryPassages(rows, [], async texts => {
        cancelled.abort(new DOMException('Synthetic cancel.', 'AbortError'));
        return texts.map(() => vectorFor());
    }, model, 'synthetic-cancel', true, { signal: cancelled.signal, concurrency: 1 }), { name: 'AbortError' });
});

test('foreground retrieval ranks verified partial newest groups inside a separate history deadline', async () => {
    const fixture = await createFixture();
    const rows = sourceRows(0, 100);
    let documentCalls = 0;
    const embed = async (texts, kind, selectedModel, { signal } = {}) => {
        if (kind === 'document' && ++documentCalls === 2) {
            await new Promise((resolve, reject) => {
                if (signal.aborted) return reject(signal.reason);
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
        }
        return texts.map(() => vectorFor());
    };
    try {
        const result = await fixture.retrieve(rows, scopeId, chatKey, model, embed, {
            persistPartialRawMemory: true, historyDimensions: 1024, historyDeadlineMs: 75, historyConcurrency: 1,
        });
        assert.equal(result.historyComplete, false);
        assert.equal(result.indexedMessages, null, 'a partial window is not reported as fully indexed');
        assert.ok(result.memories.length > 0, 'the verified newest group still produces usable matches');
        assert.equal(Math.max(...result.memories.map(row => row.sourceIndex)), result.memoryWindow.lastSourceIndex,
            'the newest verified group is ranked and returned');
        assert.equal((await readState(fixture.root)).scopes[0].memory.groups.length, 0,
            'partial memory is not published as the complete selected-history snapshot');
        const staged = await readdir(path.join(fixture.root, 'raw-memory-progress'));
        assert.equal(staged.length, 1, 'the verified group remains resumable');
    } finally {
        await removeFixture(fixture);
    }
});

test('warm window matches the next Send by source ordinal and reuses its newest groups', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'stcs-voyage-warm-window-'));
    const state = initialState();
    state.games.push({ id: scopeId, name: 'Synthetic game', documents: [] });
    state.scopes.push({ id: scopeId, gameId: scopeId, chatKey: scopeId, name: 'Synthetic playthrough',
        referenceGameIds: [], referencesEnabled: false, memoryEnabled: true, referenceBudget: 1000, memoryBudget: 1000,
        memory: { groups: [], snapshot: '', messageCount: 0 } });
    await writeFile(path.join(root, 'state.json'), JSON.stringify(state));
    const messages = sourceRows(0, 100);
    const documentCalls = [];
    const embed = async (texts, kind, selectedModel) => {
        if (kind === 'document') documentCalls.push([...texts]);
        return texts.map(() => vectorFor());
    };
    try {
        const prepared = await prepareRawMemoryProgress(root, { chatId: scopeId, messages, model, dimensions: 1024, embed });
        assert.equal(prepared.complete, true);
        assert.equal(prepared.indexedMessages, 99, 'warm preparation excludes two already-committed tail rows');
        const warmedGroups = documentCalls.length;
        assert.ok(warmedGroups > 1);
        const beforeSend = documentCalls.length;
        const currentInput = { role: 'user', speaker: 'Player', sourceIndex: 101, text: 'Synthetic current turn question.' };
        const send = await operate(root, 'retrieve', { gameId: scopeId, scopeId, chatKey: scopeId,
            query: currentInput.text, messages: [...messages, currentInput] }, embed, { persistPartialRawMemory: true, historyDimensions: 1024 });
        assert.equal(documentCalls.length, beforeSend, 'the next Send uses the prepared source-aligned groups without a duplicate document request');
        assert.equal(send.historyComplete, true);
        assert.equal(send.indexedGroups, 0);
        assert.equal(send.reusedMemoryGroups, warmedGroups);
        assert.equal(send.memoryWindow.excludedRecentMessages, 3);
        assert.equal(send.memoryWindow.lastSourceIndex, 98);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('raw-memory vector reuse is isolated by chat and model and validates stored vectors', async () => {
    const fixture = await createFixture();
    try {
        const messages = sourceRows(0, 63);
        const first = await fixture.retrieve(messages);
        assert.ok(first.indexedGroups > 0);
        const secondScope = {
            id: otherScopeId, gameId, chatKey: 'campaign-two', name: 'Other playthrough',
            referenceGameIds: [], referencesEnabled: false, memoryEnabled: true,
            referenceBudget: 1000, memoryBudget: 1000,
            memory: { groups: [], snapshot: '', messageCount: 0 },
        };
        const state = await readState(fixture.root);
        state.scopes.push(secondScope);
        await writeFile(path.join(fixture.root, 'state.json'), JSON.stringify(state));
        const otherChat = await fixture.retrieve(messages, otherScopeId, 'campaign-two');
        assert.equal(otherChat.indexedGroups, first.indexedGroups,
            'the second chat computes its own document vectors');

        const beforeCorruption = await readState(fixture.root);
        const firstScope = beforeCorruption.scopes[0];
        firstScope.memory.groups[0].chunks[0].vector = [1];
        await writeFile(path.join(fixture.root, 'state.json'), JSON.stringify(beforeCorruption));
        const repaired = await fixture.retrieve(messages);
        assert.equal(repaired.indexedGroups, 1, 'a malformed persisted vector is recomputed even with an unchanged transcript');

        const modelState = await readState(fixture.root);
        modelState.model = 'voyage-context-3';
        await writeFile(path.join(fixture.root, 'state.json'), JSON.stringify(modelState));
        const switched = await fixture.retrieve(messages, scopeId, chatKey, 'voyage-context-3');
        assert.equal(switched.indexedGroups, first.indexedGroups,
            'vectors from the prior embedding model are never reused');
    } finally {
        await removeFixture(fixture);
    }
});

test('an interrupted raw-memory rebuild leaves the previously committed snapshot intact', async () => {
    const fixture = await createFixture();
    try {
        const initial = sourceRows(0, 63);
        await fixture.retrieve(initial);
        const before = await readState(fixture.root);
        const shifted = sourceRows(2, 65);
        const failingEmbed = async (_texts, kind) => {
            if (kind === 'document') throw new Error('Synthetic interrupted document request.');
            return [vectorFor()];
        };
        await assert.rejects(fixture.retrieve(shifted, scopeId, chatKey, model, failingEmbed), /Synthetic interrupted/u);
        const after = await readState(fixture.root);
        assert.deepEqual(after, before, 'no partially rebuilt cache or window is published');
    } finally {
        await removeFixture(fixture);
    }
});

test('standalone cold recall resumes completed groups after an interrupted embedding request', async () => {
    const fixture = await createFixture();
    const marker = 'The brass key was left in the west archive.';
    const messages = sourceRows(0, 70).map(message => message.sourceIndex === 4 ? { ...message, text: marker } : message);
    const documentCalls = [];
    let controller;
    let documentCount = 0;
    const interrupted = async (texts, kind) => {
        if (kind === 'query') throw new Error('The query must wait until every history group is ready.');
        documentCount++;
        documentCalls.push([...texts]);
        if (documentCount === 2) {
            return new Promise((_resolve, reject) => {
                setTimeout(() => {
                    controller.abort(new Error('Synthetic host deadline.'));
                    reject(controller.signal.reason);
                }, 10);
            });
        }
        return texts.map(text => text.includes('brass key') ? vectorFor() : [0, 1, ...new Array(1022).fill(0)]);
    };
    try {
        controller = new AbortController();
        const options = { signal: controller.signal, isCurrent: async () => true, persistPartialRawMemory: true };
        await assert.rejects(fixture.retrieve(messages, scopeId, chatKey, model, interrupted, options), /Synthetic host deadline/u);
        const stageDirectory = path.join(fixture.root, 'raw-memory-progress');
        const stagedFiles = await readdir(stageDirectory);
        assert.equal(stagedFiles.length, 1, 'one completed group is staged per save before the next request fails');
        const savedGroup = JSON.parse(await readFile(path.join(stageDirectory, stagedFiles[0]), 'utf8'));
        assert.deepEqual(savedGroup.chunks.map(chunk => chunk.text), documentCalls[0]);
        assert.equal((await readState(fixture.root)).scopes[0].memory.groups.length, 0,
            'partial groups do not become a completed search index');

        const resumeCalls = [];
        const complete = async (texts, kind) => {
            if (kind === 'document') resumeCalls.push([...texts]);
            if (kind === 'query') return [vectorFor()];
            return texts.map(text => text.includes('brass key') ? vectorFor() : [0, 1, ...new Array(1022).fill(0)]);
        };
        const result = await fixture.retrieve(messages, scopeId, chatKey, model, complete,
            { signal: new AbortController().signal, isCurrent: async () => true, persistPartialRawMemory: true });
        assert.ok(result.memories.some(row => row.text.includes('west archive')),
            'the fitting historical fact is eligible after the staged groups are complete');
        assert.ok(resumeCalls.length > 0, 'only unfinished document groups are requested on resume');
        assert.ok(resumeCalls.every(texts => JSON.stringify(texts) !== JSON.stringify(documentCalls[0])));
        await assert.rejects(readdir(stageDirectory), { code: 'ENOENT' },
            'staging is cleared after a complete index and query are committed');
    } finally {
        await removeFixture(fixture);
    }
});

test('staged group lookup covers sparse histories above 64 groups', async () => {
    const fixture = await createFixture();
    const sparseMessages = [];
    for (let base = 0; base < 11 * 256; base += 256) {
        const offsets = [0, 1, 2, 4, 8, 16, 32, 64, 128];
        for (const [index, offset] of offsets.entries()) {
            sparseMessages.push({ role: 'assistant', speaker: 'Scout', sourceIndex: base + offset,
                text: index === 0 ? 'A'.repeat(10001) : `Earlier detail ${base + offset}.` + 'x'.repeat(180) });
        }
    }
    const cacheIdentity = JSON.stringify([gameId, scopeId, chatKey, model]);
    const expectedGroups = rawMemoryGroupKeys(sparseMessages.slice(0, -3), model, cacheIdentity);
    assert.ok(expectedGroups.length > 64, 'the sparse ordinal layout yields more than 64 independent groups');
    const controller = new AbortController();
    let documentCalls = 0;
    const firstTexts = [];
    try {
        const interrupted = async (texts, kind) => {
            if (kind === 'query') throw new Error('The query must wait for all history groups.');
            documentCalls++;
            firstTexts.push([...texts]);
            if (documentCalls === 71) {
                controller.abort(new Error('Synthetic deadline after 70 groups.'));
                throw controller.signal.reason;
            }
            return texts.map(() => vectorFor());
        };
        await assert.rejects(fixture.retrieve(sparseMessages, scopeId, chatKey, model, interrupted,
            { signal: controller.signal, isCurrent: async () => true, persistPartialRawMemory: true }), /Synthetic deadline/u);
        const stageDirectory = path.join(fixture.root, 'raw-memory-progress');
        const stagedFiles = (await readdir(stageDirectory)).filter(name => /^[a-f0-9]{64}\.json$/u.test(name));
        assert.equal(stagedFiles.length, 70, 'all 70 completed groups are staged across the 64-group boundary');

        const resumedCalls = [];
        const resumed = async (texts, kind) => {
            if (kind === 'document') resumedCalls.push([...texts]);
            return texts.map(() => vectorFor());
        };
        const result = await fixture.retrieve(sparseMessages, scopeId, chatKey, model, resumed,
            { signal: new AbortController().signal, isCurrent: async () => true, persistPartialRawMemory: true });
        assert.equal(resumedCalls.length, expectedGroups.length - 70,
            'resume requests only groups that had not completed before the interruption');
        assert.ok(result.memories.length > 0);
        await assert.rejects(readdir(stageDirectory), { code: 'ENOENT' });
    } finally {
        await removeFixture(fixture);
    }
});

test('adaptive groups keep dense windows compact and isolate sparse, oversized and boundary edits', async () => {
    const calls = [];
    async function embed(texts) {
        const length = texts.reduce((n, text) => n + text.length, 0);
        calls.push({ count: texts.length, length });
        assert.ok(length <= 10000);
        // Simulate contextual output so partial reuse in an edited group is detectable.
        return texts.map((text, index) => [length, index, text.length, ...new Array(1021).fill(0)]);
    }
    const run = (passages, groups = []) => embedRawMemoryPassages(passages, groups, embed, model, chatKey);
    const rows = Array.from({ length: 808 }, (_, sourceIndex) => ({
        sourceIndex, selectedIndex: sourceIndex, text: 'passage ' + sourceIndex, speaker: 'Scout', role: 'assistant',
    }));
    const original = await run(rows);
    assert.equal(original.requestedGroups, 4);
    for (const offset of [2, 4]) {
        const shifted = rows.slice(offset).map((row, selectedIndex) => ({ ...row, selectedIndex }));
        const warm = await run(shifted, original.groups);
        assert.equal(warm.requestedGroups, 1);
        assert.equal(calls.at(-1).count, 256 - offset);
        assert.ok(calls.at(-1).length < 3100);
        assert.deepEqual(warm.groups, (await run(shifted)).groups);
    }
    const edited = rows.map(row => row.sourceIndex === 301 ? { ...row, text: '長'.repeat(9500) } : row);
    const split = await run(edited, original.groups);
    assert.ok(split.requestedGroups > 1);
    assert.equal(split.requestedGroups, split.groups.length - 3);
    assert.deepEqual(split.groups, (await run(edited)).groups);
    const merged = await run(rows, split.groups);
    assert.equal(merged.requestedGroups, 1);
    assert.deepEqual(merged.groups, original.groups);
    const sparse = [rows[0], { ...rows[301], text: '🎲'.repeat(11250) }, rows[807]];
    const cold = await run(sparse);
    const warm = await run(sparse, cold.groups);
    assert.equal(warm.requestedGroups, 0);
    assert.deepEqual(warm.groups, cold.groups);
    const parts = warm.groups.flatMap(group => group.chunks).filter(chunk => chunk.sourceIndex === 301);
    assert.equal(parts.map(chunk => chunk.text).join(''), sparse[1].text);
    assert.ok(parts.every(chunk => chunk.text.isWellFormed()));
});
