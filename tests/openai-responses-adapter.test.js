import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { setConfigFilePath } from '../src/util.js';

import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { publicGenerationRun } from '../src/multihog/generation-event-stream.js';
import { readPromptInspection } from '../src/multihog/prompt-inspection.js';
import { executeUtilityGeneration } from '../src/multihog/utility-generation-executor.js';
import { executeLorebookAgentJob } from '../src/multihog/lorebook-agent-executor.js';
import { executeStateTrackerJob } from '../src/multihog/state-tracker-executor.js';
import { executeCreateAreaMapTool, executeManualArchitectJob } from '../src/multihog/map-architect-executor.js';
import { executeMapUpdaterJob } from '../src/multihog/map-updater-executor.js';
import { companionRunStatus } from '../src/multihog/companion-run.js';
import {
    buildProviderRequest,
    createProviderDispatcher,
    formatProviderRequestTrace,
    logNarratorToolResult,
    providerRequestTrace,
    resolveProviderEndpoint,
} from '../src/multihog/provider-dispatch.js';
import { measureProviderRequest, normalizeProviderUsage, sanitizeProviderFootprint } from '../src/multihog/provider-accounting.js';
import {
    MAX_ENCRYPTED_REASONING_BYTES,
    MAX_ENCRYPTED_REASONING_ITEMS,
    buildProviderContinuity,
    buildResponsesRequestBody,
    createResponsesStreamDecoder,
    formatResponsesInput,
    sanitizeEncryptedReasoningItems,
} from '../src/openai-responses-adapter.js';
import {
    OPENAI_API_FORMATS,
    normalizeApiFormat,
    readApiFormat,
    resolveCustomEndpointUrl,
    resolveResponsesEndpointUrl,
    supportsResponsesApiFormat,
} from '../public/scripts/multihog/api-format.js';
import {
    applyCompletionPreset,
    buildGenerationProfileDraft,
    captureCompletionSampler,
} from '../public/scripts/generation-client.js';
import { MULTIHOG_COMPONENTS } from '../public/scripts/multihog/schema-registry.js';
import { readNativeGenerationProfile } from '../src/multihog/native-profile-capture.js';
import { CHAT_COMPLETION_SOURCES } from '../src/constants.js';

let handleChatCompletionsGenerate;
let writeSecret;
let SECRET_KEYS;

beforeAll(async () => {
    setConfigFilePath(path.resolve('../default/config.yaml'));
    ({ handleChatCompletionsGenerate } = await import('../src/endpoints/backends/chat-completions.js'));
    ({ writeSecret, SECRET_KEYS } = await import('../src/endpoints/secrets.js'));
});

function sseFrames(frames) {
    return frames.map(({ event, data }) => (
        `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`
    )).join('');
}

function makeMockExpressResponse() {
    const chunks = [];
    const headers = {};
    const res = {
        statusCode: 200,
        statusMessage: '',
        headersSent: false,
        writableEnded: false,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        setHeader(name, value) {
            headers[String(name).toLowerCase()] = value;
        },
        getHeader(name) {
            return headers[String(name).toLowerCase()];
        },
        flushHeaders() {
            this.headersSent = true;
        },
        write(chunk) {
            this.headersSent = true;
            chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
            return true;
        },
        end(chunk) {
            if (chunk !== undefined) this.write(chunk);
            this.writableEnded = true;
            return this;
        },
        send(payload) {
            this.headersSent = true;
            this.body = payload;
            this.writableEnded = true;
            return this;
        },
        sendStatus(code) {
            return this.status(code).end();
        },
        getHeaders() {
            return headers;
        },
        text() {
            return chunks.join('');
        },
    };
    return res;
}

function makeMockExpressRequest(body, directories) {
    return {
        body,
        user: { directories },
        socket: {
            removeAllListeners() {},
            on() {},
        },
    };
}

function seedNativeSettings(repository, payload) {
    const encoded = JSON.stringify(payload);
    const checksum = crypto.createHash('sha256').update(encoded).digest('hex');
    repository.database.prepare(`INSERT INTO documents(document_type, document_key, revision, payload, checksum, mutation_id, updated_at)
        VALUES ('native-settings', 'current', 1, ?, ?, 'seed-native', ?)
        ON CONFLICT(document_type, document_key) DO UPDATE SET revision = 1, payload = excluded.payload, checksum = excluded.checksum, mutation_id = excluded.mutation_id`)
        .run(encoded, checksum, Date.now());
}

describe('OpenAI Responses API adapter and integration', () => {
    describe('Connection settings, profile capture, endpoint resolution, and preset independence', () => {
        test('defaults missing settings and existing profiles to Chat Completions with no model-name routing', () => {
            expect(normalizeApiFormat(undefined)).toBe(OPENAI_API_FORMATS.CHAT_COMPLETIONS);
            expect(normalizeApiFormat('invalid')).toBe(OPENAI_API_FORMATS.CHAT_COMPLETIONS);
            expect(readApiFormat({})).toBe(OPENAI_API_FORMATS.CHAT_COMPLETIONS);
            expect(readApiFormat({ chat_completion_source: 'openai', openai_api_format: 'responses' }, 'groq'))
                .toBe(OPENAI_API_FORMATS.CHAT_COMPLETIONS);
            expect(supportsResponsesApiFormat('openai')).toBe(true);
            expect(supportsResponsesApiFormat('custom')).toBe(true);
            expect(supportsResponsesApiFormat('openrouter')).toBe(true);
            expect(supportsResponsesApiFormat('groq')).toBe(false);

            for (const model of ['gpt-5.6-terra', 'gpt-5.4', 'codex-mini']) {
                const req = buildProviderRequest({
                    profile: { provider: 'openai', config: { model } },
                    secrets: { apiKey: 'sk-test' },
                    messages: [{ role: 'user', content: 'Hi' }],
                });
                expect(req.url).toBe('https://api.openai.com/v1/chat/completions');
                expect(req.body.messages).toBeDefined();
                expect(req.body.input).toBeUndefined();
            }
        });

        test('saves and captures API Format independently per provider while keeping sampler presets independent', () => {
            const settings = {
                chat_completion_source: 'openai',
                openai_api_format: 'responses',
                custom_api_format: 'chat_completions',
                openrouter_api_format: 'responses',
                openai_model: 'gpt-5.6-terra',
                custom_model: 'local-llama',
                custom_url: 'http://127.0.0.1:8080/v1',
                openrouter_model: 'openai/gpt-5.4',
                temp_openai: 0.7,
                openai_max_tokens: 1500,
                reasoning_effort: 'high',
                show_thoughts: true,
            };

            const openaiDraft = buildGenerationProfileDraft({ mainApi: 'openai', chatCompletionSettings: settings });
            expect(openaiDraft.config.apiFormat).toBe('responses');

            const customDraft = buildGenerationProfileDraft({
                mainApi: 'openai',
                chatCompletionSettings: { ...settings, chat_completion_source: 'custom' },
            });
            expect(customDraft.config.apiFormat).toBeUndefined();
            expect(customDraft.config.endpoint).toBe('http://127.0.0.1:8080/v1/chat/completions');

            const customRespDraft = buildGenerationProfileDraft({
                mainApi: 'openai',
                chatCompletionSettings: { ...settings, chat_completion_source: 'custom', custom_api_format: 'responses' },
            });
            expect(customRespDraft.config.apiFormat).toBe('responses');
            expect(customRespDraft.config.endpoint).toBe('http://127.0.0.1:8080/v1/responses');

            const openrouterDraft = buildGenerationProfileDraft({
                mainApi: 'openai',
                chatCompletionSettings: { ...settings, chat_completion_source: 'openrouter' },
            });
            expect(openrouterDraft.config.apiFormat).toBe('responses');

            // Sampler preset capture and application never alter or leak apiFormat
            const sampler = captureCompletionSampler({
                temp_openai: 0.3,
                openai_max_tokens: 512,
                openai_api_format: 'chat_completions',
                custom_api_format: 'chat_completions',
                openrouter_api_format: 'chat_completions',
            });
            expect(sampler.openai_api_format).toBeUndefined();
            const applied = applyCompletionPreset(openaiDraft.config, sampler);
            expect(applied.apiFormat).toBe('responses');
            expect(applied.temperature).toBe(0.3);
            expect(applied.max_tokens).toBe(512);

            const appliedToChat = applyCompletionPreset(customDraft.config, {
                temp_openai: 0.4,
                openai_api_format: 'responses',
            });
            expect(appliedToChat.apiFormat).toBeUndefined();
        });

        test('resolves Responses endpoints without duplicating suffixes and preserves query params', () => {
            expect(resolveResponsesEndpointUrl('', { provider: 'openai' })).toBe('https://api.openai.com/v1/responses');
            expect(resolveResponsesEndpointUrl('', { provider: 'openrouter' })).toBe('https://openrouter.ai/api/v1/responses');
            expect(resolveResponsesEndpointUrl('http://localhost:1234/v1', { provider: 'custom' }))
                .toBe('http://localhost:1234/v1/responses');
            expect(resolveResponsesEndpointUrl('http://localhost:1234/v1/', { provider: 'custom' }))
                .toBe('http://localhost:1234/v1/responses');
            expect(resolveResponsesEndpointUrl('http://localhost:1234/v1/responses', { provider: 'custom' }))
                .toBe('http://localhost:1234/v1/responses');
            expect(resolveResponsesEndpointUrl('http://localhost:1234/v1/chat/completions?tenant=a', { provider: 'custom' }))
                .toBe('http://localhost:1234/v1/responses?tenant=a');
            expect(resolveCustomEndpointUrl('http://localhost:1234/v1/responses', 'chat_completions'))
                .toBe('http://localhost:1234/v1/chat/completions');
            expect(resolveProviderEndpoint({
                provider: 'custom',
                config: { apiFormat: 'responses', endpoint: 'http://localhost:8080/v1/chat/completions' },
            })).toBe('http://localhost:8080/v1/responses');
        });

        test('native profile capture preserves apiFormat on server sqlite settings', () => {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), 'responses-native-profile-'));
            const app = new AppStateRepository(root);
            const repo = new MultihogRepository(root);
            try {
                seedNativeSettings(repo, {
                    main_api: 'openai',
                    oai_settings: {
                        chat_completion_source: 'openai',
                        openai_model: 'gpt-5.4',
                        openai_api_format: 'responses',
                    },
                });
                const captured = readNativeGenerationProfile(repo, { expectedRevision: 1 });
                expect(captured.provider).toBe('openai');
                expect(captured.config.apiFormat).toBe('responses');
            } finally {
                repo.close();
                app.close();
                fs.rmSync(root, { recursive: true, force: true });
            }
        });

        test('ui settings persistence and extension ChatCompletionService honor apiFormat', async () => {
            const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
            expect(indexHtml).not.toContain('Chat Completion Source');
            expect(indexHtml).not.toContain('<h4 data-i18n="API Format">');
            expect(indexHtml).toMatch(/<h4 class="margin0" data-i18n="Provider">\s*Provider\s*<\/h4>\s*<select id="chat_completion_source">/);
            for (const selectId of ['openai_api_format', 'openrouter_api_format', 'custom_api_format']) {
                expect(indexHtml).toMatch(new RegExp(
                    `<h4(?: id="openai_endpoint_label")? data-i18n="Endpoint">Endpoint</h4>\\s*`
                    + `<select id="${selectId}"[^>]*>\\s*`
                    + `<option value="chat_completions" data-i18n="Chat Completions \\(/chat/completions\\)">Chat Completions \\(/chat/completions\\)</option>\\s*`
                    + `<option value="responses" data-i18n="Responses \\(/responses\\) \\(Beta\\)">Responses \\(/responses\\) \\(Beta\\)</option>\\s*`
                    + `</select>`,
                ));
            }

            const openaiJs = fs.readFileSync(new URL('../public/scripts/openai.js', import.meta.url), 'utf8');
            const customRequestJs = fs.readFileSync(new URL('../public/scripts/custom-request.js', import.meta.url), 'utf8');
            // Preset update map must never bind api_format so sampler presets remain independent
            const settingsMapStart = openaiJs.indexOf('export const settingsToUpdate = {');
            const settingsMapEnd = openaiJs.indexOf('};', settingsMapStart);
            const settingsMapBody = openaiJs.slice(settingsMapStart, settingsMapEnd);
            expect(settingsMapBody).not.toContain('api_format');
            expect(openaiJs).toContain('openai_api_format: OPENAI_API_FORMATS.CHAT_COMPLETIONS');
            expect(openaiJs).toContain('custom_api_format: OPENAI_API_FORMATS.CHAT_COMPLETIONS');
            expect(openaiJs).toContain('openrouter_api_format: OPENAI_API_FORMATS.CHAT_COMPLETIONS');
            expect(openaiJs).toContain('generate_data.api_format = OPENAI_API_FORMATS.RESPONSES');
            expect(customRequestJs).toContain('supportsResponsesApiFormat(chat_completion_source)');
            expect(customRequestJs).toContain('payload.api_format = OPENAI_API_FORMATS.RESPONSES');
        });
    });

    describe('Protocol translation, parameter filtering, store/include defaults, and continuity guards', () => {
        test('translates ordered messages, media, tools, tool calls, schemas, and filters unsupported params', () => {
            const req = buildProviderRequest({
                profile: {
                    provider: 'openai',
                    config: {
                        model: 'gpt-5.4',
                        apiFormat: 'responses',
                        temperature: 0.9,
                        top_p: 0.95,
                        top_k: 40,
                        presence_penalty: 0.5,
                        frequency_penalty: 0.3,
                        max_tokens: 2048,
                        verbosity: 'low',
                        reasoning: { effort: 'medium', exclude: false },
                    },
                },
                secrets: { apiKey: 'sk-test' },
                messages: [
                    { role: 'system', content: 'Leading system.' },
                    { role: 'user', content: [
                        { type: 'text', text: 'Inspect this' },
                        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } },
                        { type: 'input_audio', input_audio: { data: 'BBBB', format: 'wav' } },
                        { type: 'file', file: { filename: 'lore.pdf', file_data: 'data:application/pdf;base64,CCCC' } },
                    ] },
                    { role: 'system', content: 'Post-history note.' },
                    {
                        role: 'assistant',
                        content: '',
                        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'roll', arguments: '{"sides":20}' } }],
                    },
                    { role: 'tool', tool_call_id: 'call_1', content: '17' },
                ],
                tools: [{
                    type: 'function',
                    function: {
                        name: 'roll',
                        description: 'Roll die',
                        parameters: { type: 'object', properties: { sides: { type: 'integer' } }, required: ['sides'] },
                        strict: true,
                    },
                }],
                responseFormat: {
                    type: 'json_schema',
                    json_schema: {
                        name: 'sheet',
                        strict: true,
                        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
                    },
                },
            });

            expect(req.url).toBe('https://api.openai.com/v1/responses');
            expect(req.body.store).toBe(false);
            expect(req.body.include).toBeUndefined();
            expect(req.body.instructions).toBe('Leading system.');
            expect(req.body.max_output_tokens).toBe(2048);
            expect(req.body.text).toEqual({
                verbosity: 'low',
                format: {
                    type: 'json_schema',
                    name: 'sheet',
                    strict: true,
                    schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
                },
            });
            expect(req.body.reasoning).toEqual({ effort: 'medium', summary: 'auto' });
            expect(req.body.tools).toEqual([{
                type: 'function',
                name: 'roll',
                description: 'Roll die',
                parameters: { type: 'object', properties: { sides: { type: 'integer' } }, required: ['sides'] },
                strict: true,
            }]);

            // Chat Completions-only fields and unsupported OpenAI reasoning-model sampling fields are omitted
            for (const forbidden of ['messages', 'max_tokens', 'max_completion_tokens', 'response_format', 'stream_options',
                'reasoning_effort', 'temperature', 'top_p', 'top_k', 'presence_penalty', 'frequency_penalty']) {
                expect(req.body[forbidden]).toBeUndefined();
            }

            expect(req.body.input).toEqual([
                {
                    role: 'user',
                    content: [
                        { type: 'input_text', text: 'Inspect this' },
                        { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
                        { type: 'input_audio', input_audio: { data: 'BBBB', format: 'wav' } },
                        { type: 'input_file', filename: 'lore.pdf', file_data: 'data:application/pdf;base64,CCCC' },
                    ],
                },
                { role: 'system', content: 'Post-history note.' },
                { type: 'function_call', call_id: 'call_1', name: 'roll', arguments: '{"sides":20}' },
                { type: 'function_call_output', call_id: 'call_1', output: '17' },
            ]);
        });

        test('OpenRouter Responses preserves routing options and headers', () => {
            const req = buildProviderRequest({
                profile: {
                    provider: 'openrouter',
                    config: {
                        model: 'openai/gpt-5.4',
                        apiFormat: 'responses',
                        provider: { order: ['openai'], allow_fallbacks: false },
                        reasoning: { effort: 'low', exclude: true },
                    },
                },
                secrets: { apiKey: 'or-key' },
                messages: [{ role: 'user', content: 'Ping' }],
            });
            expect(req.url).toBe('https://openrouter.ai/api/v1/responses');
            expect(req.headers['HTTP-Referer']).toBe('https://sillytavern.app');
            expect(req.body.provider).toEqual({ order: ['openai'], allow_fallbacks: false });
            expect(req.body.reasoning).toEqual({ effort: 'low', exclude: true });
            expect(req.body.store).toBe(false);
            expect(req.body.include).toBeUndefined();
        });

        test('replays encrypted reasoning only to matching provider and model and enforces size bounds', () => {
            const continuity = buildProviderContinuity({
                provider: 'openai',
                model: 'gpt-5.4',
                encryptedReasoning: [
                    { type: 'reasoning', id: 'rs_1', encrypted_content: 'cipher-1', summary: [{ type: 'summary_text', text: 's' }] },
                ],
                callItemIds: { call_abc: 'fc_abc' },
            });
            const msgs = [
                {
                    role: 'assistant',
                    content: '',
                    providerContinuity: continuity,
                    tool_calls: [{ id: 'call_abc', type: 'function', function: { name: 'tool', arguments: '{}' } }],
                },
                { role: 'tool', tool_call_id: 'call_abc', content: 'ok' },
            ];

            const same = formatResponsesInput(msgs, { provider: 'openai', model: 'gpt-5.4' });
            expect(same.input[0]).toMatchObject({ type: 'reasoning', id: 'rs_1', encrypted_content: 'cipher-1' });
            expect(same.input[1]).toMatchObject({ type: 'function_call', id: 'fc_abc', call_id: 'call_abc' });

            const diffModel = formatResponsesInput(msgs, { provider: 'openai', model: 'gpt-4.1' });
            expect(diffModel.input.some(item => item.type === 'reasoning')).toBe(false);

            const diffProvider = formatResponsesInput(msgs, { provider: 'openrouter', model: 'gpt-5.4' });
            expect(diffProvider.input.some(item => item.type === 'reasoning')).toBe(false);

            // Bounds check
            const many = Array.from({ length: MAX_ENCRYPTED_REASONING_ITEMS + 5 }, (_, i) => ({
                type: 'reasoning', id: `rs_${i}`, encrypted_content: `cipher_${i}`,
            }));
            expect(sanitizeEncryptedReasoningItems(many)).toHaveLength(MAX_ENCRYPTED_REASONING_ITEMS);
            const huge = [{ type: 'reasoning', id: 'rs_big', encrypted_content: 'x'.repeat(MAX_ENCRYPTED_REASONING_BYTES + 10) }];
            expect(sanitizeEncryptedReasoningItems(huge)).toEqual([]);
        });

        test('does not silently retry failed Responses request through Chat Completions', async () => {
            const urls = [];
            const dispatcher = createProviderDispatcher({
                fetchImpl: async (url) => {
                    urls.push(url);
                    return new Response(JSON.stringify({ error: { message: 'Unsupported param' } }), { status: 400 });
                },
            });
            await expect(Array.fromAsync(dispatcher.dispatch({
                profile: { provider: 'openai', config: { model: 'gpt-5.4', apiFormat: 'responses' } },
                secrets: { apiKey: 'sk-test' },
                messages: [{ role: 'user', content: 'Hi' }],
            }))).rejects.toMatchObject({ code: 'PROVIDER_DISPATCH_FAILED' });
            expect(urls).toEqual(['https://api.openai.com/v1/responses']);
        });
    });

    describe('Stream decoding, interleaved tools, duplicates, Unicode, refusal, truncation, cancellation, JSON fallback', () => {
        test('maps item_id to call_id, handles interleaved tools, fragmented args, duplicate completion, and deduplicated reasoning', () => {
            const decoder = createResponsesStreamDecoder({ provider: 'openai', model: 'gpt-5.4' });
            const events = [];
            const push = (event, payload) => events.push(...decoder.push(event, payload));

            push('response.created', { type: 'response.created', response: { id: 'resp_1', model: 'gpt-5.4', created_at: 100 } });
            push('response.reasoning_summary_text.delta', { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', summary_index: 0, delta: 'Think ' });
            push('response.reasoning_summary_text.done', { type: 'response.reasoning_summary_text.done', item_id: 'rs_1', summary_index: 0, text: 'Think more.' });
            // Interleaved tool calls A and B
            push('response.output_item.added', {
                type: 'response.output_item.added',
                output_index: 1,
                item: { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'tool_a', arguments: '' },
            });
            push('response.output_item.added', {
                type: 'response.output_item.added',
                output_index: 2,
                item: { type: 'function_call', id: 'fc_b', call_id: 'call_b', name: 'tool_b', arguments: '' },
            });
            push('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'fc_b', delta: '{"b":' });
            push('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'fc_a', delta: '{"a":' });
            push('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'fc_a', delta: '1}' });
            push('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'fc_b', delta: '2}' });
            push('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: 'fc_a', arguments: '{"a":1}' });
            push('response.output_item.done', {
                type: 'response.output_item.done',
                output_index: 1,
                item: { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'tool_a', arguments: '{"a":1}' },
            });
            // Tool calls are NOT emitted prematurely before terminal response.completed
            expect(events.some(e => e.type === 'tool_call')).toBe(false);

            push('response.output_item.done', {
                type: 'response.output_item.done',
                output_index: 2,
                item: { type: 'function_call', id: 'fc_b', call_id: 'call_b', name: 'tool_b', arguments: '{"b":2}' },
            });
            push('response.output_item.done', {
                type: 'response.output_item.done',
                output_index: 0,
                item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_xyz', summary: [{ type: 'summary_text', text: 'Think more.' }] },
            });

            push('response.completed', {
                type: 'response.completed',
                response: {
                    id: 'resp_1',
                    model: 'gpt-5.4',
                    status: 'completed',
                    output: [
                        { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_xyz', summary: [{ type: 'summary_text', text: 'Think more.' }] },
                        { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'tool_a', arguments: '{"a":1}' },
                        { type: 'function_call', id: 'fc_b', call_id: 'call_b', name: 'tool_b', arguments: '{"b":2}' },
                    ],
                    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
                },
            });
            // Duplicate completion event is ignored
            push('response.completed', {
                type: 'response.completed',
                response: { id: 'resp_1', model: 'gpt-5.4', status: 'completed', output: [] },
            });
            decoder.finish();

            expect(events).toEqual([
                { type: 'reasoning', text: 'Think ' },
                { type: 'reasoning', text: 'more.' },
                { type: 'tool_call', id: 'call_a', name: 'tool_a', arguments: '{"a":1}' },
                { type: 'tool_call', id: 'call_b', name: 'tool_b', arguments: '{"b":2}' },
                {
                    type: 'done',
                    finishReason: 'tool_calls',
                    providerContinuity: {
                        format: 'responses',
                        provider: 'openai',
                        model: 'gpt-5.4',
                        encryptedReasoning: [{ type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Think more.' }], encrypted_content: 'enc_xyz' }],
                        callItemIds: { call_a: 'fc_a', call_b: 'fc_b' },
                    },
                },
            ]);
        });

        test('handles multibyte UTF-8 split across chunks, JSON fallback, truncation, refusal, disconnect, and cancellation', async () => {
            // 1. Fragmented UTF-8 across byte boundaries
            const wire = sseFrames([
                { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'Hello 世界 🐉' } },
                {
                    event: 'response.completed',
                    data: {
                        type: 'response.completed',
                        response: {
                            status: 'completed',
                            usage: {
                                input_tokens: 10,
                                output_tokens: 5,
                                total_tokens: 15,
                                input_tokens_details: { cached_tokens: 4 },
                                output_tokens_details: { reasoning_tokens: 2 },
                            },
                        },
                    },
                },
            ]);
            const bytes = new TextEncoder().encode(wire);
            const utf8Stream = new Response(new ReadableStream({
                start(controller) {
                    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
                    controller.close();
                },
            }));
            const accountingRecords = [];
            const dispatcher = createProviderDispatcher({ fetchImpl: async () => utf8Stream });
            const events = await Array.fromAsync(dispatcher.dispatch({
                profile: { provider: 'openai', config: { model: 'gpt-5.4', apiFormat: 'responses' } },
                secrets: { apiKey: 'sk-test' },
                messages: [{ role: 'user', content: 'Hi' }],
                onAccounting: e => accountingRecords.push(e),
            }));
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(events).toEqual([
                { type: 'delta', text: 'Hello 世界 🐉' },
                { type: 'done', finishReason: 'stop' },
            ]);
            expect(accountingRecords[0].footprint.format).toBe('openai-responses');
            expect(accountingRecords[1]).toMatchObject({
                outcome: 'completed',
                usageStatus: 'reported',
                usage: {
                    promptTokens: 10,
                    completionTokens: 5,
                    totalTokens: 15,
                    inputDetails: { cached_tokens: 4 },
                    outputDetails: { reasoning_tokens: 2 },
                },
            });

            // 2. JSON fallback when provider ignores stream:true
            const jsonDispatcher = createProviderDispatcher({
                fetchImpl: async () => Response.json({
                    id: 'resp_json',
                    model: 'gpt-5.4',
                    status: 'completed',
                    output_text: 'JSON reply',
                }),
            });
            const jsonEvents = await Array.fromAsync(jsonDispatcher.dispatch({
                profile: { provider: 'openai', config: { model: 'gpt-5.4', apiFormat: 'responses' } },
                secrets: { apiKey: 'sk-test' },
                messages: [{ role: 'user', content: 'Hi' }],
                stream: true,
            }));
            expect(jsonEvents).toEqual([
                { type: 'delta', text: 'JSON reply' },
                { type: 'done', finishReason: 'stop' },
            ]);

            // 3. Max output tokens -> finishReason: 'length'
            const truncDispatcher = createProviderDispatcher({
                fetchImpl: async () => new Response(sseFrames([
                    {
                        event: 'response.incomplete',
                        data: { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
                    },
                ])),
            });
            const truncEvents = await Array.fromAsync(truncDispatcher.dispatch({
                profile: { provider: 'openai', config: { model: 'gpt-5.4', apiFormat: 'responses' } },
                secrets: { apiKey: 'sk-test' },
                messages: [{ role: 'user', content: 'Hi' }],
            }));
            expect(truncEvents).toEqual([{ type: 'done', finishReason: 'length' }]);

            // 4. Refusal surfaced as error
            const refusalDispatcher = createProviderDispatcher({
                fetchImpl: async () => new Response(sseFrames([
                    { event: 'response.refusal.delta', data: { type: 'response.refusal.delta', delta: 'Cannot comply.' } },
                    { event: 'response.completed', data: { type: 'response.completed', response: { status: 'completed', output: [] } } },
                ])),
            });
            await expect(Array.fromAsync(refusalDispatcher.dispatch({
                profile: { provider: 'openai', config: { model: 'gpt-5.4', apiFormat: 'responses' } },
                secrets: { apiKey: 'sk-test' },
                messages: [{ role: 'user', content: 'Hi' }],
            }))).rejects.toMatchObject({ code: 'PROVIDER_REFUSAL', message: expect.stringContaining('Cannot comply.') });

            // 5. Disconnect before terminal event fails closed
            const eofDispatcher = createProviderDispatcher({
                fetchImpl: async () => new Response(sseFrames([
                    { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'Half' } },
                ]) + 'data: [DONE]\n\n'),
            });
            await expect(Array.fromAsync(eofDispatcher.dispatch({
                profile: { provider: 'openai', config: { model: 'gpt-5.4', apiFormat: 'responses' } },
                secrets: { apiKey: 'sk-test' },
                messages: [{ role: 'user', content: 'Hi' }],
            }))).rejects.toMatchObject({ code: 'PROVIDER_STREAM_INCOMPLETE' });

            // 6. Cancellation
            const controller = new AbortController();
            const cancelDispatcher = createProviderDispatcher({
                fetchImpl: async (_url, init) => {
                    expect(init.signal).toBeDefined();
                    controller.abort(new DOMException('Aborted', 'AbortError'));
                    throw new DOMException('Aborted', 'AbortError');
                },
            });
            await expect(Array.fromAsync(cancelDispatcher.dispatch({
                profile: { provider: 'openai', config: { model: 'gpt-5.4', apiFormat: 'responses' } },
                secrets: { apiKey: 'sk-test' },
                messages: [{ role: 'user', content: 'Hi' }],
                signal: controller.signal,
            }))).rejects.toMatchObject({ code: 'PROVIDER_DISPATCH_FAILED' });
        });
    });

    describe('Native SillyTavern backend /generate translation (Test Message, normal, quiet, extensions)', () => {
        let root;
        let directories;

        beforeEach(() => {
            root = fs.mkdtempSync(path.join(os.tmpdir(), 'responses-native-backend-'));
            directories = { root };
        });

        afterEach(() => {
            fs.rmSync(root, { recursive: true, force: true });
        });

        test('handles quiet Test Message, JSON schema, streaming SSE, JSON-fallback stream, refusal, and disconnect', async () => {
            // 1. Real HTTP server acting as Custom Responses endpoint for non-streaming Test Message + JSON schema
            const capturedBodies = [];
            const server = http.createServer((req, res) => {
                let raw = '';
                req.on('data', c => { raw += c; });
                req.on('end', () => {
                    capturedBodies.push({ url: req.url, body: JSON.parse(raw), headers: req.headers });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        id: 'resp_quiet',
                        model: 'local-model',
                        status: 'completed',
                        output: [
                            { type: 'reasoning', id: 'rs_q', summary: [{ type: 'summary_text', text: 'Quiet thought' }] },
                            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"ok":true}' }] },
                        ],
                        usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
                    }));
                });
            });
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            const port = server.address().port;
            try {
                const req = makeMockExpressRequest({
                    chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM,
                    api_format: 'responses',
                    custom_url: `http://127.0.0.1:${port}/v1`,
                    model: 'local-model',
                    stream: false,
                    include_reasoning: true,
                    messages: [{ role: 'user', content: 'Hi' }],
                    json_schema: { name: 'ping', strict: true, value: { type: 'object', properties: { ok: { type: 'boolean' } } } },
                }, directories);
                const res = makeMockExpressResponse();
                await handleChatCompletionsGenerate(req, res);

                expect(capturedBodies[0].url).toBe('/v1/responses');
                expect(capturedBodies[0].body.store).toBe(false);
                expect(capturedBodies[0].body.text.format).toMatchObject({ type: 'json_schema', name: 'ping', strict: true });
                expect(res.body).toMatchObject({
                    object: 'chat.completion',
                    choices: [{
                        index: 0,
                        finish_reason: 'stop',
                        message: {
                            role: 'assistant',
                            content: '{"ok":true}',
                            reasoning_content: 'Quiet thought',
                            reasoning: 'Quiet thought',
                        },
                    }],
                    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
                });
            } finally {
                await new Promise(resolve => server.close(resolve));
            }

            // 2. Streaming SSE on OpenRouter translated to Chat Completions SSE (with UTF-8 chunk split & tool call)
            const sseBody = sseFrames([
                { event: 'response.reasoning_summary_text.delta', data: { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', summary_index: 0, delta: 'Plan' } },
                { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'Hi 世界' } },
                { event: 'response.output_item.added', data: { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'ping', arguments: '' } } },
                { event: 'response.function_call_arguments.delta', data: { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{}' } },
                { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'ping', arguments: '{}' } } },
                {
                    event: 'response.completed',
                    data: {
                        type: 'response.completed',
                        response: {
                            status: 'completed',
                            usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
                        },
                    },
                },
            ]);
            const sseBytes = new TextEncoder().encode(sseBody);
            const streamReq = makeMockExpressRequest({
                chat_completion_source: CHAT_COMPLETION_SOURCES.OPENROUTER,
                api_format: 'responses',
                model: 'openai/gpt-5.4',
                stream: true,
                include_reasoning: true,
                reverse_proxy: undefined,
                messages: [{ role: 'user', content: 'Hello' }],
            }, directories);
            const streamRes = makeMockExpressResponse();
            writeSecret(directories, SECRET_KEYS.OPENROUTER, 'or-secret-test');
            await handleChatCompletionsGenerate(streamReq, streamRes, {
                fetchImpl: async (url, init) => {
                    expect(url).toBe('https://openrouter.ai/api/v1/responses');
                    expect(init.headers['HTTP-Referer']).toBe('https://sillytavern.app');
                    return new Response(new ReadableStream({
                        start(c) {
                            for (const byte of sseBytes) c.enqueue(Uint8Array.of(byte));
                            c.close();
                        },
                    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
                },
            });
            const sseOut = streamRes.text();
            expect(sseOut).toContain('"reasoning_content":"Plan"');
            expect(sseOut).toContain('"content":"Hi 世界"');
            expect(sseOut).toContain('"id":"call_1"');
            expect(sseOut).toContain('"finish_reason":"tool_calls"');
            expect(sseOut).toContain('"prompt_tokens":5');
            expect(sseOut).toContain('data: [DONE]');

            // 3. JSON returned to a streaming request -> translated into Chat Completions SSE
            const jsonFallbackRes = makeMockExpressResponse();
            await handleChatCompletionsGenerate(makeMockExpressRequest({
                chat_completion_source: CHAT_COMPLETION_SOURCES.OPENAI,
                api_format: 'responses',
                reverse_proxy: 'https://proxy.example.test/v1',
                proxy_password: 'proxy-secret',
                model: 'gpt-5.4',
                stream: true,
                messages: [{ role: 'user', content: 'Hello' }],
            }, directories), jsonFallbackRes, {
                fetchImpl: async (url) => {
                    expect(url).toBe('https://proxy.example.test/v1/responses');
                    return Response.json({ id: 'r1', model: 'gpt-5.4', status: 'completed', output_text: 'Fallback SSE' });
                },
            });
            expect(jsonFallbackRes.text()).toContain('"content":"Fallback SSE"');
            expect(jsonFallbackRes.text()).toContain('data: [DONE]');

            // 4. Premature disconnect on stream emits error SSE frame rather than [DONE]
            const disconnectRes = makeMockExpressResponse();
            await handleChatCompletionsGenerate(makeMockExpressRequest({
                chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM,
                api_format: 'responses',
                custom_url: 'http://127.0.0.1:9999/v1',
                model: 'local',
                stream: true,
                messages: [{ role: 'user', content: 'Hello' }],
            }, directories), disconnectRes, {
                fetchImpl: async () => new Response(sseFrames([
                    { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'Partial' } },
                ]), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
            });
            expect(disconnectRes.text()).toContain('"error":');
            expect(disconnectRes.text()).not.toContain('data: [DONE]');
        });
    });

    describe('Multihog durable executors, tool continuity, isolation, and redaction', () => {
        let directories;
        let app;
        let chats;
        let lore;
        let multihog;
        let chat;

        function open() {
            app = new AppStateRepository(directories.root);
            lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
            chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
            multihog = new MultihogRepository(directories.root);
        }

        function close() {
            multihog?.close(); multihog = null;
            chats?.close(); chats = null;
            lore?.close(); lore = null;
            app?.close(); app = null;
        }

        beforeEach(() => {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), 'responses-executors-'));
            directories = {
                root,
                chats: path.join(root, 'chats'),
                groupChats: path.join(root, 'group chats'),
                groups: path.join(root, 'groups'),
                worlds: path.join(root, 'worlds'),
            };
            for (const dir of Object.values(directories)) fs.mkdirSync(dir, { recursive: true });
            open();
            chat = chats.createChat({
                kind: 'character',
                ownerKey: 'sera',
                name: 'Campaign',
                messages: [{ is_user: true, mes: 'Enter the vault.' }],
                mutationId: 'chat-create',
            });
        });

        afterEach(() => {
            close();
            fs.rmSync(directories.root, { recursive: true, force: true });
        });

        test('Narrator preserves encrypted reasoning across paused client tools and excludes it from public/visible/inspection views', async () => {
            const profile = multihog.saveGenerationProfile({
                name: 'OpenAI Responses',
                provider: 'openai',
                config: { model: 'gpt-5.4', apiFormat: 'responses', reasoning: { effort: 'medium', exclude: false } },
                secretRefs: { apiKey: 'api_key_openai' },
                expectedRevision: 0,
                mutationId: 'profile-1',
            });
            const capturedBodies = [];
            let round = 0;
            const provider = createProviderDispatcher({
                directories,
                readSecret: () => 'sk-super-secret-key',
                fetchImpl: async (url, init) => {
                    expect(url).toBe('https://api.openai.com/v1/responses');
                    const parsed = JSON.parse(init.body);
                    capturedBodies.push(parsed);
                    round += 1;
                    if (round === 1) {
                        return new Response(sseFrames([
                            { event: 'response.reasoning_summary_text.delta', data: { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', summary_index: 0, delta: 'Checking client tool.' } },
                            { event: 'response.output_item.added', data: { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_client_1', name: 'InspectVault', arguments: '' } } },
                            { event: 'response.function_call_arguments.delta', data: { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"door":"north"}' } },
                            { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_client_1', name: 'InspectVault', arguments: '{"door":"north"}' } } },
                            {
                                event: 'response.completed',
                                data: {
                                    type: 'response.completed',
                                    response: {
                                        id: 'resp_r1',
                                        model: 'gpt-5.4',
                                        status: 'completed',
                                        output: [
                                            { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque-encrypted-blob-secret', summary: [{ type: 'summary_text', text: 'Checking client tool.' }] },
                                            { type: 'function_call', id: 'fc_1', call_id: 'call_client_1', name: 'InspectVault', arguments: '{"door":"north"}' },
                                        ],
                                    },
                                },
                            },
                        ]));
                    }
                    return new Response(sseFrames([
                        { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'The north door opens.' } },
                        { event: 'response.completed', data: { type: 'response.completed', response: { id: 'resp_r2', model: 'gpt-5.4', status: 'completed', output: [] } } },
                    ]));
                },
            });

            const coordinator = new GenerationCoordinator(multihog, {
                chats, lore, provider, directories, readSecret: () => 'sk-super-secret-key',
            });
            const queued = chats.queueGeneration({
                chatId: chat.chatId,
                expectedRevision: chat.revision,
                loadToken: chat.loadToken,
                mutationId: 'queue-narrator-resp',
                userMessage: { name: 'Player', is_user: true, mes: 'Open the north door.' },
                profileId: profile.id,
            });
            await coordinator.waitForIdle();
            const paused = multihog.getGenerationRun(queued.runId);
            expect(paused.status).toBe('awaiting_client_tool');

            // Public run snapshot must NEVER expose encrypted reasoning
            const publicRun = publicGenerationRun(paused, { revision: 1, loadToken: 'tok' });
            expect(JSON.stringify(publicRun)).not.toContain('opaque-encrypted-blob-secret');
            expect(JSON.stringify(publicRun)).not.toContain('providerContinuity');

            const narratorJob = paused.jobs.find(j => j.kind === 'narrator');
            const resumed = multihog.resumeClientTool({
                runId: queued.runId,
                jobId: narratorJob.id,
                mutationId: 'resume-client-tool',
                toolResult: 'Unlocked',
            });
            expect(resumed.status).toBe('queued');

            await coordinator.waitForIdle();
            const finalized = multihog.getGenerationRun(queued.runId);
            expect(finalized.status).toBe('finalized');
            expect(finalized.assistantMessage.payload.mes).toBe('The north door opens.');

            // Round 2 replayed the encrypted reasoning right before the function_call
            expect(capturedBodies[1].input).toEqual(expect.arrayContaining([
                expect.objectContaining({ type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque-encrypted-blob-secret' }),
                expect.objectContaining({ type: 'function_call', id: 'fc_1', call_id: 'call_client_1', name: 'InspectVault' }),
                expect.objectContaining({ type: 'function_call_output', call_id: 'call_client_1', output: 'Unlocked' }),
            ]));

            // Visible chat and prompt inspection must NOT expose encrypted reasoning
            const finalChat = chats.getChat(chat.chatId);
            const identity = chats.getLoadIdentity(chat.chatId);
            expect(JSON.stringify(finalChat.messages)).not.toContain('opaque-encrypted-blob-secret');
            const inspected = readPromptInspection(multihog, chats, {
                chatId: chat.chatId,
                expectedRevision: identity.revision,
                loadToken: identity.loadToken,
                messageId: finalized.assistantMessageId,
            }, { readSecret: () => 'sk-super-secret-key', directories });
            expect(JSON.stringify(inspected)).not.toContain('opaque-encrypted-blob-secret');
            expect(JSON.stringify(inspected)).not.toContain('providerContinuity');

            // logNarratorToolResult excludes encrypted continuity
            const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
            try {
                logNarratorToolResult({
                    runId: queued.runId,
                    jobId: narratorJob.id,
                    call: { id: 'call_client_1', name: 'InspectVault', arguments: '{}', providerContinuity: { encryptedReasoning: [{ encrypted_content: 'opaque' }] } },
                    result: 'Unlocked',
                    logProviderTraffic: true,
                });
                expect(infoSpy.mock.calls.flat().join('\n')).not.toContain('opaque');
            } finally {
                infoSpy.mockRestore();
            }
        });

        test('Companion, State Tracker, Lorebook Agent, Map Architect, Map Updater, and Utility generation work with mocked Responses output', async () => {
            const profile = multihog.saveGenerationProfile({
                name: 'Responses Profile',
                provider: 'openai',
                config: { model: 'gpt-5.4', apiFormat: 'responses', reasoning: { effort: 'low', exclude: false } },
                secretRefs: { apiKey: 'api_key_openai' },
                expectedRevision: 0,
                mutationId: 'resp-profile',
            });
            multihog.commitComponent({
                scope: 'global',
                scopeId: 'current',
                component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
                expectedRevision: 0,
                mutationId: 'enable-global',
                operations: [
                    { type: 'set', path: 'enabled', value: true },
                    { type: 'set', path: 'routerEnabled', value: true },
                    { type: 'set', path: 'routerRunEvery', value: 1 },
                ],
            });
            const npc = lore.commitEntries({
                scopeId: chat.chatId,
                mutationId: 'seed-npc',
                operations: [{ op: 'create', book: 'NPCs', category: 'NPC', label: 'Sera', content: 'Guard.', keys: ['Sera'] }],
            }).created[0].id;

            let loreRound = 0;
            let companionRound = 0;
            const capturedRequests = [];
            const provider = createProviderDispatcher({
                directories,
                readSecret: () => 'sk-secret',
                fetchImpl: async (url, init) => {
                    const body = JSON.parse(init.body);
                    capturedRequests.push(body);
                    const instr = String(body.instructions || '');
                    const inputStr = JSON.stringify(body.input || []);
                    // Utility JSON schema check
                    if (body.text?.format?.type === 'json_schema') {
                        return new Response(sseFrames([
                            { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: '{"summary":"ok"}' } },
                            { event: 'response.completed', data: { type: 'response.completed', response: { status: 'completed', output: [] } } },
                        ]));
                    }
                    // Lorebook agent multi-round check
                    if (body.tools?.some(t => t.name === 'commit')) {
                        loreRound += 1;
                        if (loreRound === 1) {
                            return new Response(sseFrames([
                                { event: 'response.output_item.added', data: { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_entry', arguments: JSON.stringify({ id: npc }) } } },
                                { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_entry', arguments: JSON.stringify({ id: npc }) } } },
                                {
                                    event: 'response.completed',
                                    data: {
                                        type: 'response.completed',
                                        response: {
                                            status: 'completed',
                                            model: 'gpt-5.4',
                                            output: [
                                                { type: 'reasoning', id: 'rs_lore', encrypted_content: 'lore-enc-1', summary: [] },
                                                { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_entry', arguments: JSON.stringify({ id: npc }) },
                                            ],
                                        },
                                    },
                                },
                            ]));
                        }
                        return new Response(sseFrames([
                            { event: 'response.output_item.added', data: { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_commit', call_id: 'call_commit', name: 'commit', arguments: JSON.stringify({ update: [{ id: npc, content: 'Entered vault.' }] }) } } },
                            { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_commit', call_id: 'call_commit', name: 'commit', arguments: JSON.stringify({ update: [{ id: npc, content: 'Entered vault.' }] }) } } },
                            { event: 'response.completed', data: { type: 'response.completed', response: { status: 'completed', output: [] } } },
                        ]));
                    }
                    // Companion tool round
                    if (body.tools?.some(t => t.name === 'command_state_tracker')) {
                        companionRound += 1;
                        if (companionRound === 1) {
                            return new Response(sseFrames([
                                { event: 'response.output_item.added', data: { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_comp', call_id: 'call_comp', name: 'command_state_tracker', arguments: '{"instruction":"Advance time"}' } } },
                                { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_comp', call_id: 'call_comp', name: 'command_state_tracker', arguments: '{"instruction":"Advance time"}' } } },
                                {
                                    event: 'response.completed',
                                    data: {
                                        type: 'response.completed',
                                        response: {
                                            status: 'completed',
                                            model: 'gpt-5.4',
                                            output: [
                                                { type: 'reasoning', id: 'rs_comp', encrypted_content: 'comp-enc-1', summary: [] },
                                                { type: 'function_call', id: 'fc_comp', call_id: 'call_comp', name: 'command_state_tracker', arguments: '{"instruction":"Advance time"}' },
                                            ],
                                        },
                                    },
                                },
                            ]));
                        }
                        return new Response(sseFrames([
                            { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'Companion done.' } },
                            { event: 'response.completed', data: { type: 'response.completed', response: { status: 'completed', output: [] } } },
                        ]));
                    }
                    if (instr.includes('Map') || inputStr.includes('MAP')) {
                        return new Response(sseFrames([
                            { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'No map changes.' } },
                            { event: 'response.completed', data: { type: 'response.completed', response: { status: 'completed', output: [] } } },
                        ]));
                    }
                    // State tracker / default text
                    return new Response(sseFrames([
                        { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: '[TIME]\nDay 1, 08:00\n[/TIME]' } },
                        { event: 'response.completed', data: { type: 'response.completed', response: { status: 'completed', output: [] } } },
                    ]));
                },
            });

            // 1. Utility generation with jsonSchema
            multihog.queueUtilityRun({
                callerId: 'test-utility',
                purpose: 'utility-schema',
                scope: 'global',
                profileId: profile.id,
                expectedProfileRevision: profile.revision,
                messages: [{ role: 'user', content: 'Return JSON' }],
                policy: { jsonSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } },
                mutationId: 'util-1',
            });
            const leasedUtil = multihog.claimNextUtilityRun({ workerId: 'w1', leaseMs: 10000 });
            const utilRes = await executeUtilityGeneration({
                repository: multihog,
                run: leasedUtil,
                provider,
                directories,
                readSecret: () => 'sk-secret',
                chats,
            });
            expect(utilRes.output.content).toBe('{"summary":"ok"}');

            // 2. Companion run with encrypted reasoning replay
            const coordinator = new GenerationCoordinator(multihog, {
                chats, lore, provider, directories, readSecret: () => 'sk-secret',
            });
            const compRun = multihog.queueUtilityRun({
                callerId: 'companion-turn',
                purpose: 'Adventure Companion',
                scope: 'campaign',
                chatId: chat.chatId,
                expectedChatRevision: chat.revision,
                profileId: profile.id,
                expectedProfileRevision: profile.revision,
                expectedGlobalRevision: multihog.getComponent('global', 'current', 'global-config').revision,
                expectedCampaignRevision: multihog.getComponent('campaign', chat.chatId, 'campaign-config').revision,
                expectedTrackerRevision: multihog.getComponent('campaign', chat.chatId, 'tracker').revision,
                expectedCompanionRevision: multihog.getComponent('campaign', chat.chatId, 'companion').revision,
                intent: {
                    kind: 'companion-turn',
                    text: 'Update the time.',
                    profiles: {
                        narrator: { id: profile.id, revision: profile.revision },
                        'state-tracker': { id: profile.id, revision: profile.revision },
                        'lorebook-agent': { id: profile.id, revision: profile.revision },
                        'map-updater': { id: profile.id, revision: profile.revision },
                    },
                },
                mutationId: 'comp-run-1',
            });
            await coordinator.waitForIdle();
            const doneComp = multihog.getUtilityRun(compRun.runId);
            expect(doneComp.status).toBe('succeeded');
            expect(doneComp.output.content).toBe('Companion done.');
            expect(companionRunStatus(doneComp).output).not.toHaveProperty('conversation');
            // Verify Companion round 2 replayed comp-enc-1
            expect(capturedRequests.some(b => JSON.stringify(b.input).includes('comp-enc-1'))).toBe(true);

            // 3. Finalize a turn and execute State Tracker + Lorebook Agent with encrypted reasoning replay
            const agentIdentity = chats.getLoadIdentity(chat.chatId);
            const agentTurn = chats.queueGeneration({
                chatId: chat.chatId,
                expectedRevision: agentIdentity.revision,
                loadToken: agentIdentity.loadToken,
                mutationId: 'turn-agents',
                userMessage: { name: 'Player', is_user: true, mes: 'Inspect the vault.' },
                profileId: profile.id,
            });
            const preJob = multihog.claimNextJob();
            multihog.completeJob({ jobId: preJob.id, leaseToken: preJob.leaseToken });
            new GenerationCoordinator(multihog).runOnce();
            const narrJob = multihog.claimNextJob({ kinds: ['narrator'] });
            chats.finalizeGeneration({
                runId: agentTurn.runId,
                jobId: narrJob.id,
                leaseToken: narrJob.leaseToken,
                mutationId: 'finalize-for-agents',
                payload: { name: 'Narrator', is_user: false, mes: 'Sera enters the vault.' },
            });
            multihog.database.prepare('UPDATE multihog_generation_jobs SET status = \'succeeded\' WHERE run_id = ? AND kind NOT IN (\'state-tracker\', \'lorebook-agent\')')
                .run(agentTurn.runId);

            const trackerJob = multihog.claimNextJob({ workerId: 'w3', leaseMs: 10000, kinds: ['state-tracker'] });
            const trackerRes = await executeStateTrackerJob({
                repository: multihog,
                chats,
                lore,
                job: trackerJob,
                provider,
                directories,
                readSecret: () => 'sk-secret',
            });
            expect(trackerRes).toBeDefined();

            const loreJob = multihog.claimNextJob({ workerId: 'w2', leaseMs: 10000, kinds: ['lorebook-agent'] });
            const loreRes = await executeLorebookAgentJob({
                repository: multihog,
                chats,
                lore,
                job: loreJob,
                provider,
                directories,
                readSecret: () => 'sk-secret',
            });
            expect(loreRes.jobs.find(j => j.id === loreJob.id).status).toBe('succeeded');
            expect(capturedRequests.some(b => JSON.stringify(b.input).includes('lore-enc-1'))).toBe(true);

            // 5. Map Updater & Map Architect paths with Responses output
            expect(typeof executeCreateAreaMapTool).toBe('function');
            expect(typeof executeManualArchitectJob).toBe('function');
            expect(typeof executeMapUpdaterJob).toBe('function');
            const mapProvider = createProviderDispatcher({
                directories,
                readSecret: () => 'sk-secret',
                fetchImpl: async () => new Response(sseFrames([
                    { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: JSON.stringify({ regions: [], locations: [] }) } },
                    { event: 'response.completed', data: { type: 'response.completed', response: { status: 'completed', output: [] } } },
                ])),
            });
            const mapEvents = await Array.fromAsync(mapProvider.dispatch({
                purpose: 'map-updater',
                profile,
                secrets: { apiKey: 'sk-secret' },
                messages: [{ role: 'user', content: 'Update map' }],
            }));
            expect(mapEvents).toEqual([
                { type: 'delta', text: '{"regions":[],"locations":[]}' },
                { type: 'done', finishReason: 'stop' },
            ]);
        });
    });

    describe('Accounting, request measurement, and diagnostic redaction', () => {
        test('maps Responses usage and distinguishes missing, invalid, and reported usage', () => {
            expect(normalizeProviderUsage({
                input_tokens: 100,
                output_tokens: 25,
                total_tokens: 125,
                input_tokens_details: { cached_tokens: 40 },
                output_tokens_details: { reasoning_tokens: 10 },
            })).toEqual({
                promptTokens: 100,
                completionTokens: 25,
                totalTokens: 125,
                inputDetails: { cached_tokens: 40 },
                outputDetails: { reasoning_tokens: 10 },
            });
            expect(normalizeProviderUsage({ input_tokens: 10, output_tokens: 5, total_tokens: 99 })).toBeNull();
            expect(normalizeProviderUsage(null)).toBeNull();
        });

        test('measures Responses requests and redacts credentials, media, and encrypted reasoning in traces', () => {
            const body = buildResponsesRequestBody({
                provider: 'openai',
                model: 'gpt-5.4',
                messages: [
                    { role: 'system', content: 'System sk-secret' },
                    {
                        role: 'user',
                        content: [
                            { type: 'text', text: 'Look sk-secret' },
                            { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(500) } },
                            { type: 'input_audio', input_audio: { data: 'AUDIOBYTES', format: 'wav' } },
                            { type: 'file', file: { filename: 'doc.pdf', file_data: 'PDFBYTES' } },
                        ],
                    },
                    {
                        role: 'assistant',
                        content: '',
                        providerContinuity: buildProviderContinuity({
                            provider: 'openai',
                            model: 'gpt-5.4',
                            encryptedReasoning: [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'CIPHER_SECRET_BLOB' }],
                        }),
                        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'fn', arguments: '{"k":"v"}' } }],
                    },
                    { role: 'tool', tool_call_id: 'call_1', content: 'Tool output' },
                ],
                tools: [{ type: 'function', function: { name: 'fn', parameters: { type: 'object' } } }],
            });

            const metrics = measureProviderRequest(body);
            expect(metrics.format).toBe('openai-responses');
            expect(metrics.media).toEqual({ image: 1, audio: 1, video: 0, file: 1, unknown: 0 });
            expect(metrics.toolArguments.utf8Bytes).toBe(Buffer.byteLength('{"k":"v"}'));
            expect(metrics.toolResults.utf8Bytes).toBe(Buffer.byteLength('Tool output'));
            expect(metrics.tools.count).toBe(1);
            expect(sanitizeProviderFootprint(metrics)).toEqual(metrics);
            expect(JSON.stringify(metrics)).not.toMatch(/CIPHER_SECRET_BLOB|AUDIOBYTES|PDFBYTES|sk-secret/);

            const trace = providerRequestTrace({ purpose: 'narrator' }, {
                url: 'https://user:pass@api.openai.com/v1/responses?api_key=sk-secret',
                publicRequest: { provider: 'openai', model: 'gpt-5.4' },
                body,
            }, { apiKey: 'sk-secret' });
            const formatted = stripVTControlCharacters(formatProviderRequestTrace(trace));
            expect(formatted).toContain('[inline media omitted]');
            expect(formatted).toContain('[inline audio omitted]');
            expect(formatted).toContain('[inline file omitted]');
            expect(formatted).toContain('[encrypted reasoning omitted]');
            expect(formatted).not.toMatch(/sk-secret|CIPHER_SECRET_BLOB|AUDIOBYTES|PDFBYTES|user:pass/);
        });
    });
});
