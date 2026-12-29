import fs from 'node:fs/promises';
import path from 'node:path';
import { initialState, readStateShape, UserError } from './core.mjs';

const queues = new Map();
export async function serialized(directory, operation) {
    const previous = queues.get(directory) || Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    queues.set(directory, pending);
    try { return await pending; } finally { if (queues.get(directory) === pending) queues.delete(directory); }
}
export async function readJson(file, fallback) {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch (error) {
        if (error.code === 'ENOENT') return fallback();
        throw new UserError('A local retrieval file could not be read. It was not reset or overwritten.');
    }
}
export async function atomicJson(file, content, { signal, isCurrent } = {}) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.pending`;
    await fs.writeFile(temporary, JSON.stringify(content), { mode: 0o600 });
    try {
        if (isCurrent && !await isCurrent()) throw new UserError('Recall settings changed. The previous index was preserved.');
        signal?.throwIfAborted();
        await fs.rename(temporary, file);
    } catch (error) {
        await fs.unlink(temporary).catch(() => {});
        throw error;
    }
}
export async function loadState(directory) {
    return readStateShape(await readJson(path.join(directory, 'state.json'), initialState));
}
export async function saveState(directory, state, validity) {
    const file = path.join(directory, 'state.json');
    try { await fs.copyFile(file, path.join(directory, 'state.previous.json')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    state.revision++;
    await atomicJson(file, readStateShape(state), validity);
}
export async function readKey(directory) {
    return (await readJson(path.join(directory, 'account.json'), () => ({}))).key || '';
}
export async function saveKey(directory, key) {
    if (typeof key !== 'string' || key.length < 10 || key.length > 1000 || /\s/.test(key)) throw new UserError('Enter your Voyage API key without whitespace.');
    await atomicJson(path.join(directory, 'account.json'), { key });
}
