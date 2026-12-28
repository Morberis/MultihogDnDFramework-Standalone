import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { setConfigFilePath } from '../src/util.js';
import { describe, expect, test } from '@jest/globals';
import { prepareGameplayRoll, projectGameplayPrompt } from '../src/multihog/gameplay-turn.js';
import { attachGameplay, captureGameplay, gameplayGroup, gameplayProvider, publicFacts } from '../src/multihog/gameplay-provider.js';

const digest = 'a'.repeat(64);
const ruling = { prepare: value => value };
const sample = { version: 1, revision: 'example-1', groups: { ruling } };
const provider = (api = sample, hash = digest) => gameplayProvider('example', api, hash);

describe('optional gameplay provider', () => {
    test('absence and invalid declarations leave new turns native', () => {
        expect(captureGameplay({})).toEqual({});
        for (const api of [{}, { ...sample, version: 2 }, { ...sample, groups: {} }, { ...sample, groups: { prompt: {} } }]) {
            expect(provider(api)).toBeNull();
        }
        expect(provider(sample, '')).toBeNull();
        expect(gameplayGroup({}, { promptSnapshot: {} }, 'ruling')).toBeNull();
    });
    test('a pinned turn retains its selected capability and rejects a replacement with the same label', () => {
        let available = provider();
        const chats = {}, repository = {};
        attachGameplay(repository, chats, () => available);
        const run = { promptSnapshot: JSON.parse(JSON.stringify(captureGameplay(chats))) };
        expect(run.promptSnapshot.gameplay.packageDigest).toBe(digest);
        expect(gameplayGroup(repository, run, 'ruling').prepare(4)).toBe(4);
        expect(gameplayGroup(repository, run, 'map')).toBeNull();
        for (available of [null, provider(sample, 'c'.repeat(64)), provider({ ...sample, revision: 'replacement' })]) {
            expect(() => gameplayGroup(repository, run, 'ruling')).toThrow(/restore/i);
        }
        available = null;
        expect(captureGameplay(chats)).toEqual({});
    });
    test('public facts are detached and immutable', () => {
        const state = { components: [{ text: 'original' }] };
        const facts = publicFacts(state);
        expect(() => { facts.components[0].text = 'overwrite'; }).toThrow();
        expect(state.components[0].text).toBe('original');
    });
});

describe('native controls at the gameplay boundary', () => {
    test('a modifier cannot replace dice, targets or actors', () => {
        const source = { formula: '1d20+2+1d4', who: 'Rae', for: 'Persuasion', dc: 33, compare: 'gte' };
        const repository = {};
        for (const result of [{ dc: 2 }, { formula: 'invalid' }, { formula: '1d20+3', who: 'Someone' },
            { formula: '1d12+3' }, { formula: '1d20+3' }]) {
            attachGameplay(repository, null, () => provider({ ...sample, groups: { ruling: { prepare: () => result } } }));
            const run = { promptSnapshot: captureGameplay(repository) };
            expect(() => prepareGameplayRoll(repository, run, 'RollTheDice', source)).toThrow(/invalid proposal/);
        }
        expect(source.formula).toBe('1d20+2+1d4');
    });

    test('custom prompts, hidden rows, tools and a disabled history filter stay outside the projection', () => {
        const seen = [];
        const repository = {};
        attachGameplay(repository, null, () => provider({ ...sample, groups: { prompt: {
            project({ text }) { seen.push(text); return 'new'; },
        } } }));
        const messages = [
            { is_user: true, mes: 'user' }, { is_user: false, is_system: true, mes: 'system' },
            { is_user: false, is_hidden: true, mes: 'hidden' }, { is_user: false, extra: { tool_invocations: [{}] }, mes: 'tool' },
            { is_user: false, extra: { private: true }, mes: 'private' }, { payload: { is_user: false, mes: 'public' } },
        ];
        const snapshot = { ...captureGameplay(repository), chat: { messages }, contributions: [{ kind: 'cyoa', choiceCount: 3, content: 'custom' }] };
        projectGameplayPrompt(repository, snapshot, { cyoaConfig: { stripOldChoicesFromPrompt: false, useCustomPrompt: true } });
        expect(seen).toEqual([]);
        projectGameplayPrompt(repository, snapshot, { cyoaConfig: { useCustomPrompt: true } });
        expect(seen).toEqual(['public']);
        expect(snapshot.chat.messages.at(-1).payload.mes).toBe('new');
        expect(messages.at(-1).payload.mes).toBe('public');
        expect(snapshot.contributions[0].content).toBe('custom');
    });
});

test('the loader selects one initialized package and detects a changed dependency', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gameplay-plugin-'));
    try {
        const config = path.join(root, 'config.yaml');
        fs.writeFileSync(config, 'enableServerPlugins: true\nenableServerPluginsAutoUpdate: false\ngameplayPlugin: archive\n');
        setConfigFilePath(config);
        const { getGameplayProvider, loadPlugins } = await import('../src/plugin-loader.js');
        expect(getGameplayProvider()).toBeNull();
        const dependency = path.join(root, 'policy.json');
        fs.writeFileSync(dependency, '{}');
        for (const id of ['archive', 'other']) {
            fs.writeFileSync(path.join(root, id + '.mjs'), `
                export const info = { id: '${id}', name: 'Fixture', description: 'Gameplay example' };
                let ready = false;
                export function init() { ready = true; }
                export const gameplayV1 = { version: 1, revision: '1', files: ['policy.json'],
                    groups: { prompt: { project() { return ready && info.id; } } } };
            `);
        }
        const cleanup = await loadPlugins(express(), root);
        const selected = getGameplayProvider();
        expect(selected.hooks.prompt.project()).toBe('archive');
        expect(getGameplayProvider({ pluginId: 'other' }).pin.pluginId).toBe('other');
        const { gameplayPackageDigest } = await import('../src/plugin-loader.js');
        const entry = path.join(root, 'archive.mjs');
        expect(gameplayPackageDigest(entry, ['policy.json'])).toBe(selected.pin.packageDigest);
        fs.writeFileSync(dependency, '{"revised":true}');
        expect(gameplayPackageDigest(entry, ['policy.json'])).not.toBe(selected.pin.packageDigest);
        expect(() => gameplayPackageDigest(entry, ['../policy.json'])).toThrow();
        await cleanup();
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
