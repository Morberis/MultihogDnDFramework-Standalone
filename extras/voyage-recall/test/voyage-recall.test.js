import assert from 'node:assert/strict';
import test from 'node:test';

import { createVoyageRecallService } from '../src/service/voyage-recall.js';
import { UserError } from '../src/service/voyage/core.mjs';

const ids = {
    chatId: '11111111-1111-4111-8111-111111111111',
    gameId: '22222222-2222-4222-8222-222222222222',
    scopeId: '33333333-3333-4333-8333-333333333333',
    runId: '44444444-4444-4444-8444-444444444444',
    currentInputId: '55555555-5555-4555-8555-555555555555',
    firstMessageId: '66666666-6666-4666-8666-666666666666',
    firstOccurrenceId: '77777777-7777-4777-8777-777777777777',
    firstVariantId: '88888888-8888-4888-8888-888888888888',
    privateMessageId: '99999999-9999-4999-8999-999999999999',
    privateOccurrenceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    unselectedMessageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    unselectedOccurrenceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    recentUserMessageId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    recentUserOccurrenceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    recentAssistantMessageId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    recentAssistantOccurrenceId: '12121212-1212-4121-8121-121212121212',
};

function sourceRow({
    messageId = ids.firstMessageId,
    ordinal = 0,
    revision = 1,
    occurrenceId = ids.firstOccurrenceId,
    variantId = ids.firstVariantId,
    role = 'assistant',
    speaker = 'Rowan',
    text = 'The brass key was placed in the west archive.',
    audienceIds = ['narrator'],
    selected = true,
    committed = true,
} = {}) {
    return { messageId, ordinal, revision, occurrenceId, variantId, role, speaker, text, audienceIds, selected, committed };
}

function hostInput(sourceRows = [sourceRow(), recentUserRow(), recentAssistantRow(), currentInputRow()]) {
    return {
        userRoot: 'D:/synthetic/multihog/user-a',
        chatId: ids.chatId,
        chatRevision: 8,
        runId: ids.runId,
        currentInput: { messageId: ids.currentInputId, text: 'Where did the brass key go?' },
        sourceRows,
        memoryBudget: 1000,
        fitsWithin: candidate => candidate.length <= 4096,
    };
}

function recentUserRow() {
    return sourceRow({
        messageId: ids.recentUserMessageId,
        ordinal: 1,
        occurrenceId: ids.recentUserOccurrenceId,
        variantId: null,
        role: 'user',
        speaker: 'Player',
        text: 'I check the shelves for tracks.',
    });
}

function recentAssistantRow() {
    return sourceRow({
        messageId: ids.recentAssistantMessageId,
        ordinal: 2,
        occurrenceId: ids.recentAssistantOccurrenceId,
        role: 'assistant',
        speaker: 'Rowan',
        text: 'Dust marks the lower cabinet.',
    });
}

function currentInputRow() {
    return sourceRow({
        messageId: ids.currentInputId,
        ordinal: 3,
        occurrenceId: '13131313-1313-4131-8131-131313131313',
        variantId: null,
        role: 'user',
        speaker: 'Player',
        text: 'Where did the brass key go?',
    });
}

function syntheticUuid(value) {
    return `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`;
}

function memoryCandidate(source, scopeId = ids.scopeId, overrides = {}) {
    const sourceIndex = source.ordinal ?? source.sourceIndex;
    const formattedText = source.formattedText ?? `${source.speaker} (${source.role}): ${source.text}`;
    const part = overrides.part ?? 0;
    const text = Array.from(formattedText).slice(part * 1400, (part + 1) * 1400).join('');
    return {
        kind: 'memory',
        text,
        sourceId: scopeId + ':' + sourceIndex,
        sourceIndex,
        part,
        score: 0.83,
        ...overrides,
    };
}

function createService(overrides = {}) {
    const calls = [];
    const service = createVoyageRecallService({
        timeoutMs: 100,
        async resolveScope() {
            return { enabled: true, chatId: ids.chatId, scenarioId: 'sanctuary', gameId: ids.gameId, scopeId: ids.scopeId, audienceId: 'narrator' };
        },
        async retrieve(request) {
            calls.push(request);
            return {
                binding: request.binding,
                turn: request.turn,
                sourceDigest: request.sourceDigest,
                memories: request.sources.map(source => memoryCandidate(source)),
            };
        },
        ...overrides,
    });
    return { service, calls };
}

test('disabled per-chat recall sends no history to the retrieval service', async () => {
    const { service, calls } = createService({
        async resolveScope() {
            return { enabled: false, chatId: ids.chatId, scenarioId: 'sanctuary', gameId: ids.gameId, scopeId: ids.scopeId, audienceId: 'narrator' };
        },
    });

    const privateRow = sourceRow();
    Object.defineProperty(privateRow, 'text', { get() { throw new Error('Disabled recall read history.'); } });
    const result = await service.provideNarratorRecall(hostInput([privateRow]));

    assert.equal(result.status, 'disabled');
    assert.deepEqual(result.contributions, []);
    assert.equal(calls.length, 0);
});

test('recall forwards only committed selected history visible to the narrator', async () => {
    const unqualified = sourceRow({
        messageId: ids.privateMessageId,
        ordinal: 4,
        occurrenceId: ids.privateOccurrenceId,
        variantId: null,
        audienceIds: ['specific-npc'],
    });
    Object.defineProperty(unqualified, 'text', {
        get() {
            throw new Error('Private source text was read before audience filtering.');
        },
    });
    const unselected = sourceRow({
        messageId: ids.unselectedMessageId,
        ordinal: 5,
        occurrenceId: ids.unselectedOccurrenceId,
        variantId: null,
        selected: false,
        text: 'An unselected alternative gives the key to someone else.',
    });
    const { service, calls } = createService();

    const result = await service.provideNarratorRecall(hostInput([sourceRow(), recentUserRow(), recentAssistantRow(), currentInputRow(), unqualified, unselected]));

    assert.equal(result.status, 'ready');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].messages.map(({ sourceIndex, text }) => ({ sourceIndex, text })), [
        { sourceIndex: 0, text: 'The brass key was placed in the west archive.' },
        { sourceIndex: 1, text: 'I check the shelves for tracks.' },
        { sourceIndex: 2, text: 'Dust marks the lower cabinet.' },
        { sourceIndex: 3, text: 'Where did the brass key go?' },
    ]);
    assert.deepEqual(calls[0].sources.map(({ sourceIndex, messageId }) => ({ sourceIndex, messageId })), [
        { sourceIndex: 0, messageId: ids.firstMessageId },
    ]);
    assert.equal(calls[0].binding.chatId, ids.chatId);
    assert.equal(calls[0].binding.scenarioId, 'sanctuary');
    assert.equal(calls[0].binding.scopeId, ids.scopeId);
    assert.equal(calls[0].turn.runId, ids.runId);
    assert.equal(result.contributions.length, 1);
    assert.equal(result.contributions[0].kind, 'voyage-recall');
    assert.equal(result.contributions[0].sources[0].messageId, ids.firstMessageId);
    assert.equal(result.contributions[0].sources[0].occurrenceId, ids.firstOccurrenceId);
    assert.equal(result.contributions[0].sources[0].variantId, ids.firstVariantId);
});

test('the native user-message variant may be null while assistant variants remain exact', async () => {
    const opener = sourceRow({ role: 'user', speaker: 'Player', variantId: null, text: 'The sanctuary doors open.' });
    const { service } = createService();

    const result = await service.provideNarratorRecall(hostInput([opener, recentUserRow(), recentAssistantRow(), currentInputRow()]));

    assert.equal(result.status, 'ready');
    assert.equal(result.contributions[0].sources[0].variantId, null);
});

test('scope, chat, revision and turn identity must be echoed by Voyage results', async () => {
    const { service } = createService({
        async retrieve(request) {
            return { binding: { ...request.binding, chatId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
                turn: request.turn, sourceDigest: request.sourceDigest, memories: [memoryCandidate(sourceRow())] };
        },
    });

    const result = await service.provideNarratorRecall(hostInput());

    assert.equal(result.status, 'fallback');
    assert.equal(result.reason, 'scope-mismatch');
    assert.deepEqual(result.contributions, []);
});

test('provider failure leaves native generation free to continue without Voyage context', async () => {
    const { service } = createService({
        async retrieve() {
            throw new Error('Synthetic Voyage transport failure.');
        },
    });

    const result = await service.provideNarratorRecall(hostInput());

    assert.equal(result.status, 'fallback');
    assert.equal(result.reason, 'retrieval-failed');
    assert.deepEqual(result.contributions, []);
});

test('deadline aborts retrieval and produces the native fallback verdict', async () => {
    let signalObserved;
    const { service } = createService({
        timeoutMs: 5,
        async retrieve(request) {
            signalObserved = request.signal;
            await new Promise((resolve, reject) => {
                request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
            });
        },
    });

    const result = await service.provideNarratorRecall(hostInput());

    assert.equal(result.status, 'fallback');
    assert.equal(result.reason, 'timeout');
    assert.equal(signalObserved.aborted, true);
    assert.deepEqual(result.contributions, []);
});

test('a caller cancellation is passed through and never yields a late contribution', async () => {
    const controller = new AbortController();
    let signalObserved;
    const { service } = createService({
        async retrieve(request) {
            signalObserved = request.signal;
            await new Promise((resolve, reject) => {
                request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
            });
        },
    });
    const pending = service.provideNarratorRecall({ ...hostInput(), signal: controller.signal });
    await new Promise(resolve => setImmediate(resolve));
    controller.abort(new Error('Native generation changed during retrieval.'));
    const result = await pending;

    assert.equal(result.status, 'fallback');
    assert.equal(result.reason, 'cancelled');
    assert.equal(signalObserved.aborted, true);
    assert.deepEqual(result.contributions, []);
});

test('stale or malformed memory candidates cannot be attached to the current turn', async () => {
    const { service } = createService({
        async retrieve(request) {
            return {
                binding: request.binding,
                turn: { ...request.turn, chatRevision: request.turn.chatRevision - 1 },
                sourceDigest: request.sourceDigest,
                memories: [memoryCandidate(sourceRow())],
            };
        },
    });

    const result = await service.provideNarratorRecall(hostInput());

    assert.equal(result.status, 'fallback');
    assert.equal(result.reason, 'turn-mismatch');
    assert.deepEqual(result.contributions, []);
});

test('recall contribution is bounded and drops rows with wrong scope, low score, or wrong source type', async () => {
    const longSource = sourceRow({ text: 'A'.repeat(5000) });
    const { service } = createService({
        async retrieve(request) {
            return {
                binding: request.binding,
                turn: request.turn,
                sourceDigest: request.sourceDigest,
                memories: [
                    memoryCandidate(longSource),
                    memoryCandidate(longSource, ids.scopeId, { part: 1 }),
                    memoryCandidate(longSource, ids.scopeId, { part: 2 }),
                    memoryCandidate(longSource, ids.scopeId, { part: 3 }),
                    memoryCandidate(longSource, ids.scopeId, { sourceId: 'other-scope:0' }),
                    memoryCandidate(longSource, ids.scopeId, { score: 0.19 }),
                    memoryCandidate(longSource, ids.scopeId, { kind: 'reference' }),
                ],
            };
        },
    });

    const result = await service.provideNarratorRecall(hostInput([longSource, recentUserRow(), recentAssistantRow(), currentInputRow()]));

    assert.equal(result.status, 'ready');
    assert.ok(result.contributions[0].content.length <= 4096);
    assert.ok(result.contributions[0].sources.length > 1);
    assert.ok(result.contributions[0].sources.every(source => source.messageId === ids.firstMessageId));
});

test('long campaigns retain Voyage’s trailing 3000-message memory window', async () => {
    const rows = Array.from({ length: 3504 }, (_, ordinal) => {
        const isCurrent = ordinal === 3503;
        const role = isCurrent || ordinal % 2 === 1 ? 'user' : 'assistant';
        return sourceRow({
            messageId: isCurrent ? ids.currentInputId : syntheticUuid(ordinal + 1000),
            ordinal,
            revision: 1,
            occurrenceId: syntheticUuid(ordinal + 10000),
            variantId: role === 'user' ? null : syntheticUuid(ordinal + 20000),
            role,
            speaker: role === 'user' ? 'Player' : 'Rowan',
            text: isCurrent ? 'What did we learn?' : `Selected history entry ${ordinal}.`,
        });
    });
    const { service, calls } = createService();

    const result = await service.provideNarratorRecall({
        ...hostInput(rows),
        currentInput: { messageId: ids.currentInputId, text: 'What did we learn?' },
    });

    assert.equal(result.status, 'ready');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].messages.length, 3003);
    assert.equal(calls[0].messages[0].sourceIndex, 501);
    assert.equal(calls[0].sources.length, 3000);
    assert.equal(calls[0].sources[0].sourceIndex, 501);
    assert.equal(result.contributions[0].sources[0].ordinal, 501);
});

test('host fit checks receive complete whole passages and the saved Voyage budget', async () => {
    const attempts = [];
    const first = sourceRow({ text: 'The brass key was placed in the west archive.' });
    const { service } = createService();
    const second = sourceRow({ messageId: syntheticUuid(800), ordinal: 1, occurrenceId: syntheticUuid(801), variantId: null, role: 'user', speaker: 'Player', text: 'I check the shelves for tracks.' });
    const input = hostInput([first, second, { ...recentUserRow(), ordinal: 2 }, { ...recentAssistantRow(), ordinal: 3 }, { ...currentInputRow(), ordinal: 4 }]);
    input.memoryBudget = 1000;
    input.fitsWithin = (candidate, tokenCap) => {
        attempts.push({ candidate, tokenCap });
        return candidate.length <= 70;
    };

    const result = await service.provideNarratorRecall(input);

    assert.equal(result.status, 'ready');
    assert.equal(result.contributions[0].content, 'Rowan (assistant): The brass key was placed in the west archive.');
    assert.equal(attempts[0].candidate, result.contributions[0].content);
    assert.equal(attempts[0].tokenCap, 1000);
    assert.ok(attempts.some(({ candidate }) => candidate.includes('\n')),
        'combined passages are fitted with their exact separator');
});

test('host fit rejection omits complete passages rather than truncating them', async () => {
    const { service } = createService();
    const input = hostInput();
    const attempts = [];
    input.fitsWithin = (candidate, tokenCap) => {
        attempts.push({ candidate, tokenCap });
        return false;
    };

    const result = await service.provideNarratorRecall(input);

    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'no-matching-memories');
    assert.deepEqual(result.contributions, []);
    assert.ok(attempts.length > 0);
    assert.ok(attempts.every(({ tokenCap }) => tokenCap === 1000));
});

test('whole fitted passages are not clipped to the former character ceiling', async () => {
    const longSource = sourceRow({ text: 'A'.repeat(20000) });
    const { service } = createService({
        async retrieve(request) {
            return {
                binding: request.binding,
                turn: request.turn,
                sourceDigest: request.sourceDigest,
                memories: Array.from({ length: 12 }, (_, part) => memoryCandidate(longSource, ids.scopeId, { part })),
            };
        },
    });
    const input = hostInput([longSource, recentUserRow(), recentAssistantRow(), currentInputRow()]);
    input.fitsWithin = () => true;
    const result = await service.provideNarratorRecall(input);

    assert.equal(result.status, 'ready');
    const content = result.contributions[0].content;
    assert.ok(content.length > 4096);
    assert.equal(content.endsWith('…'), false);
    assert.ok(content.endsWith(memoryCandidate(longSource, ids.scopeId, { part: 11 }).text));
});

test('fitted recall safely falls back when the host fit callback is unavailable', async () => {
    const { service, calls } = createService();
    const input = hostInput();
    delete input.fitsWithin;

    const result = await service.provideNarratorRecall(input);

    assert.equal(result.status, 'fallback');
    assert.equal(result.reason, 'invalid-input');
    assert.deepEqual(result.contributions, []);
    assert.equal(calls.length, 0);
});
test('standalone recall keeps its default 1500ms retrieval deadline', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let retrievalSignal;
    const { service } = createService({
        timeoutMs: undefined,
        async retrieve(request) {
            retrievalSignal = request.signal;
            await new Promise((_resolve, reject) => {
                request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
            });
        },
    });
    let settled = false;
    const pending = service.provideNarratorRecall(hostInput());
    pending.then(() => { settled = true; }, () => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1499);
    await Promise.resolve();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    const result = await pending;

    assert.equal(result.status, 'fallback');
    assert.equal(result.reason, 'timeout');
    assert.equal(retrievalSignal.aborted, true);
});
test('recall fallback propagates only allowlisted codes from trusted Voyage errors', async () => {
    const trustedFailure = Object.assign(new UserError('PRIVATE_PROVIDER_TEXT synthetic-key-only'), { faultCode: 'rate-limited' });
    const trusted = createService({ async retrieve() { throw trustedFailure; } });
    const trustedResult = await trusted.service.provideNarratorRecall(hostInput());
    assert.equal(trustedResult.status, 'fallback');
    assert.equal(trustedResult.reason, 'retrieval-failed');
    assert.equal(trustedResult.faultCode, 'rate-limited');
    assert.equal(JSON.stringify(trustedResult).includes('PRIVATE_PROVIDER_TEXT'), false);

    const untrustedFailure = Object.assign(new Error('PRIVATE_PROVIDER_TEXT synthetic-key-only'), { faultCode: 'rate-limited' });
    const untrusted = createService({ async retrieve() { throw untrustedFailure; } });
    const untrustedResult = await untrusted.service.provideNarratorRecall(hostInput());
    assert.equal(untrustedResult.status, 'fallback');
    assert.equal(untrustedResult.reason, 'retrieval-failed');
    assert.equal('faultCode' in untrustedResult, false);
    assert.equal(JSON.stringify(untrustedResult).includes('PRIVATE_PROVIDER_TEXT'), false);
});
