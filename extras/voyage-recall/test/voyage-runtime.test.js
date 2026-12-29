import assert from 'node:assert/strict';
import test from 'node:test';
import { hostProjectionRows } from '../src/service/voyage/native.mjs';
import { createVoyageEmbedder } from '../src/service/voyage/voyage.mjs';

const vector = Array.from({ length: 1024 }, (_, index) => index === 0 ? 1 : 0);
function syntheticUuid(value) {
    return '00000000-0000-4000-8000-' + value.toString(16).padStart(12, '0');
}
function transcriptRow({ id, ordinal, role, speaker, text }) {
    return { messageId: id, variantId: role === 'user' ? null : '66666666-6666-4666-8666-666666666666',
        ordinal, revision: 1, role, speaker, text };
}

function projectionInput() {
    return {
        signal: new AbortController().signal,
        fitsWithin: () => true,
        currentInput: transcriptRow({ id: syntheticUuid(110), ordinal: 110, role: 'user', speaker: 'Player', text: 'Continue.' }),
    };
}

test('selected assistant choices are removed before projection while retained source identity stays fixed', async () => {
    const input = projectionInput();
    const choiceOnly = transcriptRow({ id: syntheticUuid(71), ordinal: 6, role: 'assistant', speaker: 'Rowan',
        text: '<choices><button>Take the brass key east</button></choices>' });
    const narrative = transcriptRow({ id: syntheticUuid(72), ordinal: 9, role: 'assistant', speaker: 'Rowan',
        text: 'The brass key rests under the west shelf.\n<choices><button>Search the east shelf</button></choices>' });
    const history = [choiceOnly, narrative];
    const projected = hostProjectionRows({ ...input, history });
    assert.deepEqual(projected.map(row => ({ messageId: row.messageId, ordinal: row.ordinal,
        revision: row.revision, variantId: row.variantId, text: row.text })), [
        { messageId: narrative.messageId, ordinal: 9, revision: 1, variantId: narrative.variantId,
            text: 'The brass key rests under the west shelf.' },
        { messageId: input.currentInput.messageId, ordinal: input.currentInput.ordinal,
            revision: input.currentInput.revision, variantId: input.currentInput.variantId,
            text: input.currentInput.text },
    ]);
    assert.match(choiceOnly.text, /Take the brass key east/u, 'projection does not rewrite source history');
    assert.match(narrative.text, /Search the east shelf/u, 'projection does not rewrite source history');
});

test('menu projection preserves literal artifacts, inline quotations, fenced examples and malformed or arbitrary buttons', async () => {
    const input = projectionInput();
    const preserved = [
        '<choices>Keep the original artifact.</choices>',
        'He wrote "<choices><button>1. Search east</button></choices>" in ink.',
        '~~~html\n<choices>\n<button>1. Example</button>\n</choices>\n~~~',
        '<choices>\nKeep this malformed opening.',
        '<button>\nnot an option\n</button>',
    ];
    const history = preserved.map((text, index) => transcriptRow({ id: syntheticUuid(81 + index), ordinal: index + 1,
        role: 'assistant', speaker: 'Guide', text }));
    const projected = hostProjectionRows({ ...input, history });
    assert.deepEqual(projected.slice(0, -1).map(row => row.text), preserved);
});

function embeddingResponse(body) {
    return {
        ok: true, status: 200,
        async json() {
            return { data: [{ index: 0, data: body.inputs[0].map((_text, index) => ({ index, embedding: vector })) }] };
        },
    };
}

test('standalone Voyage embedding retains its 60-second request timeout', async t => {
    const timeoutDurations = [];
    const capturedSignals = [];
    t.mock.method(AbortSignal, 'timeout', duration => {
        timeoutDurations.push(duration);
        return new AbortController().signal;
    });
    const embed = createVoyageEmbedder('synthetic-key-only', async (_url, options) => {
        capturedSignals.push(options.signal);
        return embeddingResponse(JSON.parse(options.body));
    });

    await embed(['A standalone passage.'], 'query', 'voyage-context-4');

    assert.deepEqual(timeoutDurations, [60_000]);
    assert.equal(capturedSignals.length, 1);
    assert.equal(capturedSignals[0].aborted, false);
});
test('host-owned embedding timeout has no misleading standalone duration', async () => {
    const embed = createVoyageEmbedder('synthetic-key-only', async () => {
        throw new DOMException('Host deadline elapsed.', 'TimeoutError');
    }, { timeoutMs: null });

    await assert.rejects(embed(['A passage.'], 'query', 'voyage-context-4'), error => {
        assert.match(error.message, /Voyage retrieval timed out\./u);
        assert.doesNotMatch(error.message, /60 seconds/u);
        return true;
    });
});
test('remove a complete escaped menu and preserve a mixed literal block', async () => {
    const { stripStandaloneChoiceMenus } = await import('../src/service/voyage/native.mjs');
    const menu = '&lt;choices&gt;&lt;button&gt;1. North&lt;/button&gt;&lt;button&gt;2. East&lt;/button&gt;&lt;/choices&gt;';
    const literal = '<choices>\nHere is an inscription.\n1. Written in ink.\n</choices>';
    assert.equal(stripStandaloneChoiceMenus(literal + '\n' + menu), literal);
    assert.equal(stripStandaloneChoiceMenus(literal), literal);
});

test('choice stripping matches fence character and run length, ignores invalid closers, and strips only a neighboring real menu', async () => {
    const { stripStandaloneChoiceMenus } = await import('../src/service/voyage/native.mjs');
    const cases = [
        { open: '~~~~~markdown', short: '~~~~', mismatch: '```', invalid: '~~~~~ closing text', close: '~~~~~~' },
        { open: '````javascript', short: '```', mismatch: '~~~~', invalid: '```` closing text', close: '`````' },
    ];
    const actualMenu = '<choices>\n<button>1. Go north</button>\n<button>2. Go east</button>\n</choices>';
    for (const item of cases) {
        const literal = [item.open, '<choices>', '<button>1. Literal example</button>', '</choices>', item.mismatch,
            item.short, '<choices>', '<button>2. Literal after a short closer</button>', '</choices>',
            item.invalid, '<button>3. Still literal</button>', item.close].join('\n');
        const source = literal + '\n\nA genuine menu follows.\n' + actualMenu;
        assert.equal(stripStandaloneChoiceMenus(source), literal + '\n\nA genuine menu follows.');
    }
});

test('unclosed fences preserve their remaining menu-like contents', async () => {
    const { stripStandaloneChoiceMenus } = await import('../src/service/voyage/native.mjs');
    const source = '~~~~~markdown\n<choices>\n<button>1. Literal</button>\n</choices>\n'
        + '~~~~ a closer with trailing text\n<choices>\n<button>2. Also literal</button>\n</choices>';
    assert.equal(stripStandaloneChoiceMenus(source), source);
});

test('assistant projection preserves fenced examples and source rows while user choice markup remains untouched', async () => {
    const input = projectionInput();
    const assistantText = 'Narrative before the example.\n````markdown\n<choices>\n<button>1. Literal example</button>\n</choices>\n`````'
        + '\nThe actual choices follow.\n<choices>\n<button>1. Search north</button>\n<button>2. Search south</button>\n</choices>';
    const userText = 'I copied this literally: <choices><button>1. My note</button></choices>';
    const assistant = transcriptRow({ id: syntheticUuid(91), ordinal: 31, role: 'assistant', speaker: 'Rowan', text: assistantText });
    const user = transcriptRow({ id: syntheticUuid(92), ordinal: 32, role: 'user', speaker: 'Player', text: userText });
    const current = transcriptRow({ id: syntheticUuid(93), ordinal: 33, role: 'user', speaker: 'Player', text: 'Continue.' });
    const rows = hostProjectionRows({ ...input, history: [assistant, user], currentInput: current });
    assert.deepEqual(rows.map(row => ({ role: row.role, text: row.text })), [
        { role: 'assistant', text: 'Narrative before the example.\n````markdown\n<choices>\n<button>1. Literal example</button>\n</choices>\n`````\nThe actual choices follow.' },
        { role: 'user', text: userText },
        { role: 'user', text: 'Continue.' },
    ]);
    assert.equal(assistant.text, assistantText, 'projection does not rewrite source history');
    assert.equal(user.text, userText, 'user role text is not projected');
});
