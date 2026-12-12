import { ChatStateError } from '../chat-state/errors.js';
import { WORLD_IMPORT_BOOK_LIMIT, WORLD_IMPORT_MAX_CHUNK_TOKENS, WORLD_IMPORT_MIN_CHUNK_TOKENS,
    WORLD_IMPORT_SOURCE_LIMIT } from '../../public/scripts/multihog/world-import-limits.js';
import { measurePromptText } from './prompt-accounting.js';

const MAX_CHUNKS = 256;
const MAX_ENTRIES = 20000;
const MAX_CHUNK_CHARACTERS = 64 * 1024;

export function validateWorldImportSource(instruction, books, chunkTokens) {
    const fail = message => { throw new ChatStateError(message, 'INVALID_AGENT_OPTIONS', 400); };
    if (!Number.isSafeInteger(chunkTokens) || chunkTokens < WORLD_IMPORT_MIN_CHUNK_TOKENS || chunkTokens > WORLD_IMPORT_MAX_CHUNK_TOKENS) {
        fail(`Choose a chunk ceiling between ${WORLD_IMPORT_MIN_CHUNK_TOKENS} and ${WORLD_IMPORT_MAX_CHUNK_TOKENS} tokens.`);
    }
    if (books === null) {
        if (!instruction) fail('Choose a World Info book, a card, or enter world text.');
        if (Buffer.byteLength(instruction) > WORLD_IMPORT_SOURCE_LIMIT) fail('World import text exceeds 2 MB.');
        return;
    }
    if (instruction || !Array.isArray(books) || !books.length || books.length > WORLD_IMPORT_BOOK_LIMIT) {
        fail(`Choose up to ${WORLD_IMPORT_BOOK_LIMIT} World Info books as a single import source.`);
    }
    let bytes = 0;
    let entries = 0;
    for (const book of books) {
        if (!book || typeof book.name !== 'string' || !book.name.trim() || book.name.length > 255
            || !Array.isArray(book.entries) || !book.entries.length
            || Object.keys(book).some(key => !['name', 'entries'].includes(key))) fail('Invalid World Info book.');
        bytes += Buffer.byteLength(book.name);
        entries += book.entries.length;
        if (entries > MAX_ENTRIES) fail('Too many World Info entries in one import.');
        for (const entry of book.entries) {
            if (typeof entry !== 'string' || !entry.trim()) fail('World Info entries must contain text.');
            bytes += Buffer.byteLength(entry);
            if (bytes > WORLD_IMPORT_SOURCE_LIMIT) fail('World Info text exceeds 2 MB. Select fewer books per import.');
        }
    }
}

/** Split within each book and measure the same JSON-quoted source the agent will receive. */
export function composeWorldImportPlan(intent, scopeId) {
    const { instruction, worldBooks, chunkTokens, ...options } = intent;
    const chunks = [];
    const fits = source => source.length <= MAX_CHUNK_CHARACTERS
        && measurePromptText(JSON.stringify(source)).textTokens <= chunkTokens;
    const addChunk = (bookName, source) => {
        if (chunks.length >= MAX_CHUNKS) {
            throw new ChatStateError('This world import needs too many chunks. Raise the token ceiling or import fewer books.',
                'AGENT_PLAN_TOO_LARGE', 413);
        }
        chunks.push({ bookName, source });
    };
    const splitText = (bookName, source) => {
        if (fits(source)) {
            addChunk(bookName, source);
            return;
        }
        const middle = Math.floor(source.length / 2);
        const newline = source.lastIndexOf('\n', middle);
        const space = source.lastIndexOf(' ', middle);
        const boundary = newline >= middle / 2 && newline > 0 ? newline : space;
        let cut = boundary >= middle / 2 && boundary > 0 ? boundary : middle;
        // A Unicode code point must stay in the same chunk.
        if (/[\uDC00-\uDFFF]/.test(source.charAt(cut))) cut++;
        splitText(bookName, source.slice(0, cut));
        splitText(bookName, source.slice(cut));
    };
    const splitEntries = (bookName, entries) => {
        if (entries.length === 1) {
            splitText(bookName, entries[0]);
            return;
        }
        const source = entries.join('\n\n');
        if (fits(source)) {
            addChunk(bookName, source);
            return;
        }
        const middle = Math.floor(entries.length / 2);
        splitEntries(bookName, entries.slice(0, middle));
        splitEntries(bookName, entries.slice(middle));
    };
    if (worldBooks) {
        for (const [index, book] of worldBooks.entries()) {
            const start = chunks.length;
            splitEntries(book.name, book.entries);
            for (const [offset, chunk] of chunks.slice(start).entries()) {
                chunk.progress = { bookNumber: index + 1, bookCount: worldBooks.length,
                    chunkNumber: offset + 1, chunkCount: chunks.length - start };
            }
        }
    } else {
        splitText('', instruction);
        chunks.forEach((chunk, index) => { chunk.progress = { chunkNumber: index + 1, chunkCount: chunks.length }; });
    }
    return { ...options, scopeId, chunks, chunkTokens };
}
