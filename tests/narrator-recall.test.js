import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { expect, test } from '@jest/globals';
import { setConfigFilePath } from '../src/util.js';

test('only the configured, initialized server plugin can provide Narrator recall', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'narrator-recall-'));
    try {
        const config = path.join(root, 'config.yaml');
        fs.writeFileSync(config, 'enableServerPlugins: true\nenableServerPluginsAutoUpdate: false\nnarratorRecallPlugin: archive\n');
        setConfigFilePath(config);
        const { getNarratorRecallProvider, loadPlugins } = await import('../src/plugin-loader.js');
        expect(getNarratorRecallProvider()).toBeNull();
        for (const id of ['archive', 'other']) {
            fs.writeFileSync(path.join(root, id + '.mjs'), `
                export const info = { id: '${id}', name: 'Fixture', description: 'Test recall' };
                let ready = false;
                export function init() { ready = true; }
                export function provideNarratorRecall() { return ready && info.id; }
            `);
        }
        const cleanup = await loadPlugins(express(), root);
        expect(getNarratorRecallProvider()()).toBe('archive');
        await cleanup();
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
