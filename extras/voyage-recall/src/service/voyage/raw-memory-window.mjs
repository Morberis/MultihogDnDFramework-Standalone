import { LIMITS, UserError, digest, requireText } from './core.mjs';

/**
 * Select recent, contiguous WHOLE source messages for raw embeddings only.
 * Input remains the full selected browser history; native chapter/companion proofs are separate.
 */
export function selectRawMemoryWindow(messages, { excludeRecentMessages = 3 } = {}) {
    if (!Array.isArray(messages)) throw new UserError('Raw memory requires the selected message history.');
    if (!Number.isSafeInteger(excludeRecentMessages) || excludeRecentMessages < 0 || excludeRecentMessages > 3) {
        throw new UserError('Raw-memory recent-message exclusion must be from 0 to 3.');
    }
    let previousIndex = -1;
    const source = messages.map((message, selectedIndex) => {
        if (!['user', 'assistant'].includes(message?.role)) throw new UserError('Unexpected chat-message role.');
        const text = requireText(message.text, 'Message', Number.MAX_SAFE_INTEGER);
        const speaker = requireText(message.speaker || message.role, 'Speaker', 200);
        const sourceIndex = message.sourceIndex ?? selectedIndex;
        if (!Number.isSafeInteger(sourceIndex) || sourceIndex <= previousIndex) {
            throw new UserError('Raw-memory source positions must be strictly increasing absolute message indices.');
        }
        previousIndex = sourceIndex;
        return { text, speaker, role: message.role, sourceIndex, selectedIndex };
    });
    const excludedRecentMessages = Math.min(excludeRecentMessages, source.length);
    const end = source.length - excludedRecentMessages;
    let start = end, indexedCharacters = 0;
    const formatted = row => `${row.speaker} (${row.role}): ${row.text}`;
    while (start > 0 && end - start < LIMITS.messages) {
        const length = formatted(source[start - 1]).length;
        if (indexedCharacters + length > LIMITS.sourceCharacters) {
            if (start === end) throw new UserError('A single eligible raw-memory message exceeds the 200,000-character window. Review or shorten that message; it was not silently dropped.');
            break;
        }
        indexedCharacters += length;
        start--;
    }
    const retained = source.slice(start, end);
    return {
        sourceHash: digest(JSON.stringify(source)),
        prefixHash: digest(JSON.stringify(source.slice(0, start))),
        passages: retained.map(row => ({ ...row, text: formatted(row), messageIndex: row.sourceIndex })),
        window: { version: 1, mode: 'recent-raw-window', totalMessages: source.length,
            indexedMessages: retained.length, indexedCharacters,
            firstSourceIndex: retained[0]?.sourceIndex ?? null, lastSourceIndex: retained.at(-1)?.sourceIndex ?? null,
            startSelectedIndex: start, endSelectedIndexExclusive: end,
            excludedOlderMessages: start, excludedRecentMessages,
            characterLimit: LIMITS.sourceCharacters, messageLimit: LIMITS.messages,
            olderReviewedCoverage: 'not-verified', sourceAuthority: 'session-selected-history' },
    };
}
