import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import express from 'express';
import { write } from '../src/character-card-parser.js';
import { Jimp } from '../src/jimp.js';
import { setConfigFilePath } from '../src/util.js';

const avatar = fs.readFileSync(new URL('../public/img/ai4.png', import.meta.url));
const originalCard = write(avatar, JSON.stringify({ name: 'Test', chat: 'Campaign' }));
let server, baseUrl, root, directories, avatarPath;
let closeAppStateRepository, initializeAppStateRoot;
let closeChatStateRepository, getChatStateRepository;

beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-character-write-'));
    const configPath = path.join(root, 'config.yaml');
    fs.writeFileSync(configPath, 'performance:\n  useDiskCache: false\n');
    setConfigFilePath(configPath);

    ({ closeAppStateRepository, initializeAppStateRoot } = await import('../src/app-state/registry.js'));
    ({ closeChatStateRepository, getChatStateRepository } = await import('../src/chat-state/registry.js'));
    const { router } = await import('../src/endpoints/characters.js');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { profile: { handle: 'test-user' }, directories };
        next();
    });
    app.use('/api/characters', router);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/characters`;
});

afterAll(async () => {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
    const userRoot = fs.mkdtempSync(path.join(root, 'user-'));
    directories = { root: userRoot };
    for (const directory of ['characters', 'chats', 'groupChats', 'groups', 'worlds']) {
        directories[directory] = path.join(userRoot, directory);
        fs.mkdirSync(directories[directory]);
    }
    avatarPath = path.join(directories.characters, 'Test.png');
    fs.writeFileSync(avatarPath, originalCard);

    const image = new Jimp({ width: 1, height: 1 });
    jest.spyOn(image, 'cover').mockReturnValue(image);
    jest.spyOn(image, 'getBuffer').mockResolvedValue(avatar);
    jest.spyOn(Jimp, 'read').mockResolvedValue(image);
});

afterEach(() => {
    jest.restoreAllMocks();
    closeChatStateRepository(directories.root);
    closeAppStateRepository(directories.root);
});

function failCardWrite(target) {
    const renameSync = fs.renameSync;
    const error = Object.assign(new Error('Character card write failed'), { code: 'ENOSPC' });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        if (destination === target) throw error;
        return renameSync(source, destination);
    });
    return error;
}

function post(endpoint, data) {
    return fetch(`${baseUrl}/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar_url: 'Test.png', ...data }),
    });
}

test('a failed rename preserves the old card and its SQLite chat owner', async () => {
    initializeAppStateRoot(directories.root);
    const repository = getChatStateRepository(directories);
    const { chatId } = repository.createChat({ kind: 'character', ownerKey: 'Test', name: 'Campaign', mutationId: 'create' });
    const renamedPath = path.join(directories.characters, 'Renamed.png');
    const error = failCardWrite(renamedPath);

    const response = await post('rename', { new_name: 'Renamed' });

    expect(response.status).toBe(500);
    expect(console.error).toHaveBeenCalledWith(error);
    expect(fs.readFileSync(avatarPath)).toEqual(originalCard);
    expect(fs.existsSync(renamedPath)).toBe(false);
    expect(repository.listChats({ kind: 'character', ownerKey: 'Test' }).map(chat => chat.chatId)).toEqual([chatId]);
});

test('an edit without an avatar upload reports a failed card write', async () => {
    const error = failCardWrite(avatarPath);

    const response = await post('edit', { ch_name: 'Test', description: 'Updated description' });

    expect(response.status).toBe(500);
    expect(console.error).toHaveBeenCalledWith(error);
    expect(fs.readFileSync(avatarPath)).toEqual(originalCard);
});
