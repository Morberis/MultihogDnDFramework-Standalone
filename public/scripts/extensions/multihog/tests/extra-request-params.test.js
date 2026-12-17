import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    RESERVED_REQUEST_PARAM_KEYS,
    mergeExtraRequestParams,
    parseExtraRequestParams,
} from '../../../multihog/extra-request-params.js';
import {
    bindExtraRequestParamsControl,
    validateExtraRequestParamsControl,
} from '../../../multihog/extra-request-params-ui.js';
import {
    applyCompletionPreset,
    buildGenerationProfileDraft,
    captureCompletionSampler,
} from '../../../generation-client.js';
import { buildProviderRequest } from '../../../../../src/multihog/provider-dispatch.js';
import { AppStateRepository } from '../../../../../src/app-state/repository.js';
import { ChatStateRepository } from '../../../../../src/chat-state/repository.js';
import { LorebookRepository } from '../../../../../src/lorebooks/repository.js';
import { MultihogRepository } from '../../../../../src/multihog/repository.js';

function createStubElements(initialValue = '') {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();

    const textarea = {
        value: initialValue,
        classList: {
            add: name => classes.add(name),
            remove: name => classes.delete(name),
            contains: name => classes.has(name),
        },
        setAttribute: (name, val) => attrs.set(name, String(val)),
        removeAttribute: name => attrs.delete(name),
        getAttribute: name => (attrs.has(name) ? attrs.get(name) : null),
        addEventListener: (type, fn) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(fn);
        },
        removeEventListener: (type, fn) => {
            listeners.get(type)?.delete(fn);
        },
        dispatchEvent: event => {
            const type = typeof event === 'string' ? event : event?.type;
            for (const fn of listeners.get(type) || []) fn(event);
        },
    };

    const feedback = {
        textContent: '',
        hidden: true,
        dataset: { state: '' },
    };

    return { textarea, feedback, classes, attrs, listeners };
}

describe('extra request parameters (JSON)', () => {
    const tempDirs = [];

    afterEach(() => {
        vi.restoreAllMocks();
        while (tempDirs.length) {
            fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
        }
    });

    describe('parsing & validation', () => {
        it('treats empty, whitespace, null, and undefined as a valid no-op', () => {
            for (const input of ['', '   ', '\n\t  ', null, undefined]) {
                expect(parseExtraRequestParams(input)).toEqual({
                    valid: true,
                    value: {},
                    strippedKeys: [],
                    error: null,
                });
            }
        });

        it('parses a valid JSON object cleanly', () => {
            const raw = '{"smoothing_factor": 0.25, "presence_penalty": 0.5, "provider": {"order": ["anthropic"]}}';
            expect(parseExtraRequestParams(raw)).toEqual({
                valid: true,
                value: {
                    smoothing_factor: 0.25,
                    presence_penalty: 0.5,
                    provider: { order: ['anthropic'] },
                },
                strippedKeys: [],
                error: null,
            });
        });

        it('rejects malformed JSON and non-object JSON values', () => {
            const malformed = parseExtraRequestParams('{"smoothing_factor":');
            expect(malformed.valid).toBe(false);
            expect(malformed.value).toEqual({});
            expect(malformed.error).toMatch(/Invalid JSON/i);

            for (const nonObject of ['[]', '"abc"', '42', 'true', 'false', 'null']) {
                const result = parseExtraRequestParams(nonObject);
                expect(result.valid).toBe(false);
                expect(result.value).toEqual({});
                expect(result.error).toMatch(/JSON object/i);
            }
        });

        it('strips reserved structural keys and surfaces them in strippedKeys', () => {
            const raw = JSON.stringify({
                messages: [{ role: 'user', content: 'hijack' }],
                prompt: 'hijack',
                model: 'evil-model',
                stream: false,
                tools: [],
                tool_choice: 'none',
                functions: [],
                function_call: 'none',
                smoothing_factor: 0.2,
            });
            const result = parseExtraRequestParams(raw);
            expect(result.valid).toBe(true);
            expect(result.value).toEqual({ smoothing_factor: 0.2 });
            expect(result.strippedKeys).toEqual(RESERVED_REQUEST_PARAM_KEYS);
        });

        it('protects response_format only when structured output is active and strips prototype keys', () => {
            const withFormat = '{"response_format": {"type": "text"}, "repeat_penalty": 1.15}';
            expect(parseExtraRequestParams(withFormat, { protectResponseFormat: true })).toEqual({
                valid: true,
                value: { repeat_penalty: 1.15 },
                strippedKeys: ['response_format'],
                error: null,
            });
            expect(parseExtraRequestParams(withFormat, { protectResponseFormat: false })).toEqual({
                valid: true,
                value: { response_format: { type: 'text' }, repeat_penalty: 1.15 },
                strippedKeys: [],
                error: null,
            });

            const protoAttempt = '{"__proto__": {"polluted": true}, "constructor": {}, "prototype": {}, "min_p": 0.08}';
            const protoResult = parseExtraRequestParams(protoAttempt);
            expect(protoResult.valid).toBe(true);
            expect(protoResult.value).toEqual({ min_p: 0.08 });
            expect(protoResult.strippedKeys).toEqual(['__proto__', 'constructor', 'prototype']);
            expect(({}).polluted).toBeUndefined();
        });
    });

    describe('payload merging & guardrails', () => {
        it('injects custom keys and overrides base sampler defaults without clobbering reserved fields', () => {
            const base = {
                model: 'llama-3.3-70b',
                messages: [{ role: 'user', content: 'Hi' }],
                stream: true,
                temperature: 1.0,
                presence_penalty: 0,
            };
            const merged = mergeExtraRequestParams(base, JSON.stringify({
                smoothing_factor: 0.25,
                repeat_penalty: 1.12,
                presence_penalty: 0.5,
                temperature: 0.7,
                model: 'override-attempt',
                messages: [],
                stream: false,
                tools: [{ type: 'function' }],
                tool_choice: 'required',
            }));

            expect(merged).toEqual({
                model: 'llama-3.3-70b',
                messages: [{ role: 'user', content: 'Hi' }],
                stream: true,
                temperature: 0.7,
                presence_penalty: 0.5,
                smoothing_factor: 0.25,
                repeat_penalty: 1.12,
            });
        });

        it('logs a concise warning and skips merging when invalid JSON reaches request time', () => {
            const warn = vi.fn();
            const base = { model: 'test/model', messages: [], stream: true, temperature: 0.8 };
            const merged = mergeExtraRequestParams(base, '{not-valid-json', { warn });

            expect(merged).toEqual(base);
            expect(merged).not.toBe(base);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toContain('[Extra Request Params]');
        });

        it('applies extraRequestParams safely in buildProviderRequest for Chat Completions and Responses APIs', () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            const chatReq = buildProviderRequest({
                profile: {
                    provider: 'custom',
                    config: {
                        endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
                        model: 'local-gguf',
                        temperature: 0.9,
                        presence_penalty: 0,
                        extraRequestParams: JSON.stringify({
                            smoothing_factor: 0.25,
                            repeat_penalty: 1.1,
                            presence_penalty: 0.5,
                            model: 'hijacked',
                            messages: [],
                            stream: false,
                            tools: [],
                            tool_choice: 'none',
                            response_format: { type: 'text' },
                        }),
                    },
                },
                messages: [{ role: 'user', content: 'Roll initiative' }],
                tools: [{ type: 'function', function: { name: 'roll', parameters: { type: 'object', properties: {} } } }],
                responseFormat: { type: 'json_object' },
                stream: true,
            });

            expect(chatReq.body).toMatchObject({
                model: 'local-gguf',
                messages: [{ role: 'user', content: 'Roll initiative' }],
                stream: true,
                temperature: 0.9,
                presence_penalty: 0.5,
                smoothing_factor: 0.25,
                repeat_penalty: 1.1,
                response_format: { type: 'json_object' },
            });
            expect(chatReq.body.tools).toHaveLength(1);
            expect(chatReq.body).not.toHaveProperty('tool_choice');

            const responsesReq = buildProviderRequest({
                profile: {
                    provider: 'openrouter',
                    config: {
                        apiFormat: 'responses',
                        model: 'openai/gpt-5',
                        temperature: 0.8,
                        extraRequestParams: JSON.stringify({
                            temperature: 0.4,
                            seed: 123,
                            input: 'hijack',
                            instructions: 'hijack',
                            model: 'other',
                            stream: false,
                        }),
                    },
                },
                secrets: { apiKey: 'sk-test' },
                messages: [{ role: 'system', content: 'Sys' }, { role: 'user', content: 'Hi' }],
                stream: true,
            });

            expect(responsesReq.body.model).toBe('openai/gpt-5');
            expect(responsesReq.body.stream).toBe(true);
            expect(responsesReq.body.instructions).toBe('Sys');
            expect(Array.isArray(responsesReq.body.input)).toBe(true);
            expect(responsesReq.body.temperature).toBe(0.4);
            expect(responsesReq.body.seed).toBe(123);

            const invalidReq = buildProviderRequest({
                profile: {
                    provider: 'custom',
                    config: {
                        endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
                        model: 'local-gguf',
                        temperature: 0.7,
                        extraRequestParams: '{broken',
                    },
                },
                messages: [{ role: 'user', content: 'Hello' }],
                stream: false,
            });
            expect(invalidReq.body).toMatchObject({ model: 'local-gguf', temperature: 0.7, stream: false });
            expect(warn).toHaveBeenCalledTimes(1);
        });
    });

    describe('persistence & profile/preset round-trip', () => {
        it('captures and reapplies extraRequestParams in profile drafts and sampler presets', () => {
            const rawExtra = '{"smoothing_factor": 0.25, "presence_penalty": 0.5}';
            const draft = buildGenerationProfileDraft({
                mainApi: 'openai',
                chatCompletionSettings: {
                    chat_completion_source: 'custom',
                    custom_model: 'local-qwen',
                    custom_url: 'http://127.0.0.1:8080/v1',
                    temp_openai: 0.8,
                    extraRequestParams: rawExtra,
                },
            });
            expect(draft.config.extraRequestParams).toBe(rawExtra);

            const blankDraft = buildGenerationProfileDraft({
                mainApi: 'openai',
                chatCompletionSettings: {
                    chat_completion_source: 'custom',
                    custom_model: 'local-qwen',
                    custom_url: 'http://127.0.0.1:8080/v1',
                    extraRequestParams: '   ',
                },
            });
            expect(blankDraft.config).not.toHaveProperty('extraRequestParams');

            const captured = captureCompletionSampler({
                temperature: 0.5,
                extraRequestParams: '{"repeat_penalty": 1.1}',
            });
            expect(captured.extraRequestParams).toBe('{"repeat_penalty": 1.1}');

            const applied = applyCompletionPreset(draft.config, captured);
            expect(applied.extraRequestParams).toBe('{"repeat_penalty": 1.1}');

            const cleared = applyCompletionPreset(applied, captureCompletionSampler({ extraRequestParams: '' }));
            expect(cleared).not.toHaveProperty('extraRequestParams');
        });

        it('persists and reloads extraRequestParams in SQLite generation profiles', () => {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-extra-params-'));
            tempDirs.push(root);
            const directories = {
                root,
                chats: path.join(root, 'chats'),
                groupChats: path.join(root, 'group chats'),
                groups: path.join(root, 'groups'),
                worlds: path.join(root, 'worlds'),
            };
            for (const dir of Object.values(directories)) fs.mkdirSync(dir, { recursive: true });
            const rawExtra = '{"smoothing_factor": 0.25, "presence_penalty": 0.5}';

            let app;
            let lore;
            let chats;
            let repo;
            let saved;
            const open = () => {
                app = new AppStateRepository(root);
                lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
                chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
                repo = new MultihogRepository(root);
            };
            const close = () => {
                repo?.close(); repo = null;
                chats?.close(); chats = null;
                lore?.close(); lore = null;
                app?.close(); app = null;
            };

            open();
            try {
                saved = repo.saveGenerationProfile({
                    name: 'Local Llama',
                    provider: 'custom',
                    config: {
                        endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
                        model: 'qwen-local',
                        extraRequestParams: rawExtra,
                    },
                    secretRefs: {},
                    expectedRevision: 0,
                    mutationId: 'save-extra-params-1',
                });
                expect(saved.config.extraRequestParams).toBe(rawExtra);
            } finally {
                close();
            }

            open();
            try {
                const reloaded = repo.listGenerationProfiles().find(profile => profile.id === saved.id);
                expect(reloaded).toBeDefined();
                expect(reloaded.config.extraRequestParams).toBe(rawExtra);
            } finally {
                close();
            }
        });
    });

    describe('UI control & inline validation', () => {
        it('renders inline errors on invalid/non-object JSON, warns on reserved keys, and clears on valid input', () => {
            const { textarea, feedback, classes } = createStubElements();
            const onChange = vi.fn();
            const control = bindExtraRequestParamsControl({ textarea, feedback, onChange });

            expect(feedback.hidden).toBe(true);
            expect(textarea.getAttribute('aria-invalid')).toBeNull();

            textarea.value = '{"smoothing_factor":';
            textarea.dispatchEvent('input');
            expect(onChange).toHaveBeenLastCalledWith('{"smoothing_factor":', expect.objectContaining({ valid: false }));
            expect(feedback.hidden).toBe(false);
            expect(feedback.dataset.state).toBe('error');
            expect(feedback.textContent).toMatch(/Invalid JSON/i);
            expect(textarea.getAttribute('aria-invalid')).toBe('true');
            expect(classes.has('extra-request-params-invalid')).toBe(true);

            textarea.value = '[1, 2, 3]';
            textarea.dispatchEvent('blur');
            expect(feedback.hidden).toBe(false);
            expect(feedback.dataset.state).toBe('error');
            expect(feedback.textContent).toMatch(/JSON object/i);
            expect(textarea.getAttribute('aria-invalid')).toBe('true');

            textarea.value = '{"model": "bad", "stream": false, "smoothing_factor": 0.25}';
            textarea.dispatchEvent('input');
            expect(feedback.hidden).toBe(false);
            expect(feedback.dataset.state).toBe('warning');
            expect(feedback.textContent).toContain('model, stream');
            expect(textarea.getAttribute('aria-invalid')).toBeNull();
            expect(classes.has('extra-request-params-warning')).toBe(true);
            expect(classes.has('extra-request-params-invalid')).toBe(false);

            const syncResult = control.sync('{"smoothing_factor": 0.25}');
            expect(syncResult.valid).toBe(true);
            expect(feedback.hidden).toBe(true);
            expect(feedback.textContent).toBe('');
            expect(classes.size).toBe(0);

            validateExtraRequestParamsControl(textarea, feedback);
            expect(feedback.hidden).toBe(true);

            control.dispose();
        });

        it('includes the compact drawer control markup in public/index.html', () => {
            const html = fs.readFileSync(new URL('../../../../index.html', import.meta.url), 'utf8');
            expect(html).toContain('extra-request-params-drawer');
            expect(html).toContain('inline-drawer-toggle');
            expect(html).toContain('inline-drawer-content');
            expect(html).toContain('id="extra_request_params_openai_title"');
            expect(html).toContain('id="extra_request_params_openai"');
            expect(html).toContain('Extra Request Parameters (JSON)');
            expect(html).toContain('placeholder=\'{"smoothing_factor": 0.25, "presence_penalty": 0.5}\'');
            expect(html).toContain('id="extra_request_params_openai_hint"');
            expect(html).toContain('id="extra_request_params_openai_feedback"');
        });
    });
});
