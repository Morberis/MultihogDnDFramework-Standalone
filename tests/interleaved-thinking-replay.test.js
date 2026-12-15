import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { stripVTControlCharacters } from 'node:util';

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';

import { setConfigFilePath } from '../src/util.js';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { publicGenerationRun } from '../src/multihog/generation-event-stream.js';
import { readPromptInspection } from '../src/multihog/prompt-inspection.js';
import {
    buildProviderRequest,
    createProviderDispatcher,
    formatProviderRequestTrace,
    providerRequestTrace,
} from '../src/multihog/provider-dispatch.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import {
    buildChatReasoningContinuity,
    collectReasoningDetails,
    extractVisibleReasoningFromDetails,
    prepareChatCompletionMessages,
} from '../src/chat-reasoning-replay.js';
import { buildProviderContinuity, formatResponsesInput } from '../src/openai-responses-adapter.js';
import {
    applyCompletionPreset,
    buildGenerationProfileDraft,
    captureCompletionSampler,
} from '../public/scripts/generation-client.js';

let handleChatCompletionsGenerate;
let addOpenRouterSignatures;
let writeSecret;
let SECRET_KEYS;

beforeAll(async () => {
    setConfigFilePath(path.resolve('../default/config.yaml'));
    ({ handleChatCompletionsGenerate } = await import('../src/endpoints/backends/chat-completions.js'));
    ({ addOpenRouterSignatures } = await import('../src/prompt-converters.js'));
    ({ writeSecret, SECRET_KEYS } = await import('../src/endpoints/secrets.js'));
});

function chatSse(chunks) {
    return chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function responsesSse(frames) {
    return frames
        .map(({ event, data }) => `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`)
        .join('');
}

function createMockExpressResponse() {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.headersSent = false;
    res.writableEnded = false;
    res.chunks = [];
    res.jsonBody = undefined;
    res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value; };
    res.flushHeaders = () => { res.headersSent = true; };
    res.status = (code) => { res.statusCode = code; return res; };
    res.write = (chunk) => {
        res.headersSent = true;
        res.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
    };
    res.send = (body) => {
        res.headersSent = true;
        res.writableEnded = true;
        res.jsonBody = body;
        return res;
    };
    res.end = (chunk) => {
        if (chunk !== undefined) res.write(chunk);
        res.headersSent = true;
        res.writableEnded = true;
        return res;
    };
    return res;
}

describe('Interleaved Thinking & Responses reasoning replay', () => {
    describe('profile capture and preset propagation', () => {
        test('requests reasoning with automatic effort and ignores legacy opt-outs', () => {
            const draft = buildGenerationProfileDraft({
                mainApi: 'openai',
                chatCompletionSettings: {
                    chat_completion_source: 'openrouter',
                    openrouter_model: 'anthropic/claude-sonnet-4.5',
                    openrouter_api_format: 'responses',
                    reasoning_effort: 'auto',
                    show_thoughts: true,
                    tool_reasoning_mode: 'active_chain',
                },
            });
            expect(draft.config).toMatchObject({
                model: 'anthropic/claude-sonnet-4.5',
                apiFormat: 'responses',
                includeReasoning: true,
                toolReasoningMode: 'active_chain',
            });
            expect(draft.config.reasoning).toBeUndefined();

            const legacyDraft = buildGenerationProfileDraft({
                mainApi: 'openai',
                chatCompletionSettings: {
                    chat_completion_source: 'openrouter',
                    openrouter_model: 'anthropic/claude-sonnet-4.5',
                    reasoning_effort: 'high',
                    show_thoughts: false,
                    tool_reasoning_mode: 'active_chain',
                },
            });
            expect(legacyDraft.config.reasoning).toEqual({ effort: 'high', exclude: false });
            expect(legacyDraft.config.toolReasoningMode).toBe('active_chain');

            const sampler = captureCompletionSampler({
                reasoning_effort: 'medium',
                show_thoughts: true,
                tool_reasoning_mode: 'since_last_user',
            });
            expect(sampler).toEqual({
                reasoning_effort: 'medium',
                tool_reasoning_mode: 'since_last_user',
            });
            const applied = applyCompletionPreset(draft.config, sampler);
            expect(applied.apiFormat).toBe('responses');
            expect(applied.reasoning).toEqual({ effort: 'medium', exclude: false });
            expect(applied.toolReasoningMode).toBe('since_last_user');

            const legacyPreset = applyCompletionPreset({ ...applied, reasoning: { effort: 'medium', exclude: true } }, { show_thoughts: false });
            expect(legacyPreset.reasoning).toEqual({ effort: 'medium', exclude: false });
            expect(legacyPreset.toolReasoningMode).toBe('since_last_user');
        });
    });

    describe('OpenRouter reasoning_details accumulation and provider isolation', () => {
        test('accumulates streamed reasoning_details cleanly preserving order, types, signatures, and encrypted payloads', () => {
            let details = [];
            details = collectReasoningDetails(details, [
                { type: 'reasoning.text', text: 'First ', format: 'anthropic-claude-v1', index: 0 },
            ]);
            details = collectReasoningDetails(details, [
                { type: 'reasoning.text', text: 'thought.', format: 'anthropic-claude-v1', index: 0 },
            ]);
            details = collectReasoningDetails(details, [
                { type: 'reasoning.text', signature: 'SIG_BLOCK_0', format: 'anthropic-claude-v1', index: 0 },
            ]);
            details = collectReasoningDetails(details, [
                { type: 'reasoning.summary', id: 'rs_1', summary: 'Summary ', format: 'openai-responses-v1', index: 1 },
            ]);
            details = collectReasoningDetails(details, [
                { type: 'reasoning.summary', id: 'rs_1', summary: 'part.', format: 'openai-responses-v1', index: 1 },
            ]);
            // Same index and id as summary, different type -> MUST stay separate in exact order
            details = collectReasoningDetails(details, [
                { type: 'reasoning.encrypted', id: 'rs_1', data: 'ENCRYPTED_PAYLOAD_A', format: 'openai-responses-v1', index: 1 },
            ]);
            details = collectReasoningDetails(details, [
                { type: 'reasoning.encrypted', id: 'call_2', data: 'ENCRYPTED_PAYLOAD_B', format: 'google-gemini-v1', index: 2 },
            ]);

            expect(details).toEqual([
                { type: 'reasoning.text', text: 'First thought.', signature: 'SIG_BLOCK_0', format: 'anthropic-claude-v1', index: 0 },
                { type: 'reasoning.summary', id: 'rs_1', summary: 'Summary part.', format: 'openai-responses-v1', index: 1 },
                { type: 'reasoning.encrypted', id: 'rs_1', data: 'ENCRYPTED_PAYLOAD_A', format: 'openai-responses-v1', index: 1 },
                { type: 'reasoning.encrypted', id: 'call_2', data: 'ENCRYPTED_PAYLOAD_B', format: 'google-gemini-v1', index: 2 },
            ]);

            // Visible extraction MUST exclude encrypted payloads and signatures
            const visible = extractVisibleReasoningFromDetails(details);
            expect(visible).toBe('First thought.Summary part.');
            expect(visible).not.toContain('SIG_BLOCK_0');
            expect(visible).not.toContain('ENCRYPTED_PAYLOAD_A');
            expect(visible).not.toContain('ENCRYPTED_PAYLOAD_B');
        });

        test('enforces provider and model isolation and redacts encrypted details from traces', () => {
            const continuity = buildChatReasoningContinuity({
                provider: 'openrouter',
                model: 'anthropic/claude-sonnet-4.5',
                reasoningDetails: [
                    { type: 'reasoning.text', text: 'Private plan', signature: 'SECRET_SIG_123', index: 0 },
                    { type: 'reasoning.encrypted', id: 'rs_enc', data: 'OPAQUE_CIPHER_BLOB', index: 1 },
                ],
                reasoning: 'Private plan',
                reasoningField: 'reasoning',
            });
            const messages = [
                { role: 'user', content: 'Roll' },
                {
                    role: 'assistant',
                    content: '',
                    providerContinuity: continuity,
                    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'RollTheDice', arguments: '{}' } }],
                },
                { role: 'tool', tool_call_id: 'c1', content: '18' },
            ];

            // Same provider + model -> replays reasoning_details intact, no reasoning_content
            const same = prepareChatCompletionMessages(messages, {
                provider: 'openrouter',
                model: 'anthropic/claude-sonnet-4.5',
                config: { toolReasoningMode: 'active_chain', includeReasoning: true },
            });
            expect(same[1].reasoning_details).toEqual(continuity.reasoningDetails);
            expect(same[1]).not.toHaveProperty('reasoning_content');
            expect(same[1]).not.toHaveProperty('reasoning');
            expect(same[1]).not.toHaveProperty('providerContinuity');

            // Different model on OpenRouter -> MUST NOT replay
            const diffModel = prepareChatCompletionMessages(messages, {
                provider: 'openrouter',
                model: 'google/gemini-2.5-pro',
                config: { toolReasoningMode: 'active_chain', includeReasoning: true },
            });
            expect(diffModel[1]).not.toHaveProperty('reasoning_details');
            expect(diffModel[1]).not.toHaveProperty('reasoning');
            expect(diffModel[1]).not.toHaveProperty('reasoning_content');

            // Different provider -> MUST NOT replay
            const diffProvider = prepareChatCompletionMessages(messages, {
                provider: 'custom',
                model: 'anthropic/claude-sonnet-4.5',
                config: { toolReasoningMode: 'active_chain', includeReasoning: true },
            });
            expect(diffProvider[1]).not.toHaveProperty('reasoning_details');
            expect(diffProvider[1]).not.toHaveProperty('reasoning_content');

            // Trace redaction omits encrypted data and signature
            const prepared = buildProviderRequest({
                profile: {
                    provider: 'openrouter',
                    config: {
                        model: 'anthropic/claude-sonnet-4.5',
                        includeReasoning: true,
                        toolReasoningMode: 'active_chain',
                    },
                },
                secrets: { apiKey: 'sk-or-secret' },
                messages,
            });
            const trace = providerRequestTrace({ purpose: 'narrator' }, prepared, { apiKey: 'sk-or-secret' });
            const formatted = stripVTControlCharacters(formatProviderRequestTrace(trace));
            expect(formatted).toContain('[encrypted reasoning omitted]');
            expect(formatted).toContain('[reasoning signature omitted]');
            expect(formatted).not.toContain('OPAQUE_CIPHER_BLOB');
            expect(formatted).not.toContain('SECRET_SIG_123');
        });

        test('honors since_last_user and disabled modes on both Chat Completions and Responses', () => {
            const orContinuityOld = buildChatReasoningContinuity({
                provider: 'openrouter',
                model: 'anthropic/claude-sonnet-4.5',
                reasoning: 'Old turn thought',
                reasoningField: 'reasoning',
            });
            const orContinuityMid = buildChatReasoningContinuity({
                provider: 'openrouter',
                model: 'anthropic/claude-sonnet-4.5',
                reasoning: 'Post-user prose thought',
                reasoningField: 'reasoning',
            });
            const orContinuityActive = buildChatReasoningContinuity({
                provider: 'openrouter',
                model: 'anthropic/claude-sonnet-4.5',
                reasoningDetails: [{ type: 'reasoning.text', text: 'Active chain thought', index: 0 }],
            });
            const chatMsgs = [
                { role: 'user', content: 'Turn 1' },
                { role: 'assistant', content: 'Old reply', providerContinuity: orContinuityOld },
                { role: 'user', content: 'Turn 2' },
                { role: 'assistant', content: 'Mid reply', providerContinuity: orContinuityMid },
                {
                    role: 'assistant',
                    content: '',
                    providerContinuity: orContinuityActive,
                    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'roll', arguments: '{}' } }],
                },
                { role: 'tool', tool_call_id: 'c1', content: '12' },
            ];

            const activeChain = prepareChatCompletionMessages(chatMsgs, {
                provider: 'openrouter',
                model: 'anthropic/claude-sonnet-4.5',
                config: { includeReasoning: true, toolReasoningMode: 'active_chain' },
            });
            expect(activeChain[1]).not.toHaveProperty('reasoning');
            expect(activeChain[3]).not.toHaveProperty('reasoning');
            expect(activeChain[4].reasoning_details).toEqual([{ type: 'reasoning.text', text: 'Active chain thought', index: 0 }]);

            const sinceLastUser = prepareChatCompletionMessages(chatMsgs, {
                provider: 'openrouter',
                model: 'anthropic/claude-sonnet-4.5',
                config: { includeReasoning: true, toolReasoningMode: 'since_last_user' },
            });
            expect(sinceLastUser[1]).not.toHaveProperty('reasoning');
            expect(sinceLastUser[3].reasoning).toBe('Post-user prose thought');
            expect(sinceLastUser[4].reasoning_details).toEqual([{ type: 'reasoning.text', text: 'Active chain thought', index: 0 }]);

            // Responses respects active_chain vs disabled vs since_last_user
            const respOld = buildProviderContinuity({
                provider: 'openrouter',
                model: 'openai/gpt-5.4',
                reasoningItems: [{ type: 'reasoning', id: 'rs_old', summary: [{ type: 'summary_text', text: 'Old' }] }],
            });
            const respActive = buildProviderContinuity({
                provider: 'openrouter',
                model: 'openai/gpt-5.4',
                reasoningItems: [{ type: 'reasoning', id: 'rs_active', encrypted_content: 'ENC_ACTIVE', summary: [] }],
            });
            const respMsgs = [
                { role: 'user', content: 'Turn 1' },
                { role: 'assistant', content: 'Old reply', providerContinuity: respOld },
                { role: 'user', content: 'Turn 2' },
                {
                    role: 'assistant',
                    content: '',
                    providerContinuity: respActive,
                    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'roll', arguments: '{}' } }],
                },
                { role: 'tool', tool_call_id: 'c1', content: '12' },
            ];

            const respActiveChain = formatResponsesInput(respMsgs, {
                provider: 'openrouter',
                model: 'openai/gpt-5.4',
                toolReasoningMode: 'active_chain',
            });
            expect(respActiveChain.input.filter(i => i.type === 'reasoning').map(i => i.id)).toEqual(['rs_active']);

            const respDisabled = formatResponsesInput(respMsgs, {
                provider: 'openrouter',
                model: 'openai/gpt-5.4',
                toolReasoningMode: 'disabled',
            });
            expect(respDisabled.input.some(i => i.type === 'reasoning')).toBe(false);
        });
    });

    describe('Multi-step sequential tool calls through Narrator coordinator', () => {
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
            const root = fs.mkdtempSync(path.join(os.tmpdir(), 'interleaved-replay-'));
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
                messages: [
                    { is_user: true, mes: 'Earlier player turn.' },
                    {
                        is_user: false,
                        is_system: false,
                        mes: 'Earlier completed assistant reply.',
                        extra: {
                            api: 'openrouter',
                            model: 'anthropic/claude-sonnet-4.5',
                            reasoning: 'Historical thought from completed prior turn.',
                        },
                    },
                ],
                mutationId: 'create-chat',
            });
            multihog.commitComponent({
                scope: 'campaign',
                scopeId: chat.chatId,
                component: 'campaign-config',
                expectedRevision: 0,
                mutationId: 'enable-dice-tools',
                operations: [
                    { type: 'set', path: 'diceFunctionTool', value: true },
                    { type: 'set', path: 'rngToolD20', value: true },
                ],
            });
        });

        afterEach(() => {
            close();
            fs.rmSync(directories.root, { recursive: true, force: true });
        });

        test.each([true, false])('OpenRouter Chat Completions 2-step tool chain captures and replays reasoning_details while omitting historical turns (stream=%s)', async (stream) => {
            const profile = multihog.saveGenerationProfile({
                name: 'OR Chat Interleaved',
                provider: 'openrouter',
                config: {
                    model: 'anthropic/claude-sonnet-4.5',
                    stream,
                    reasoning: { effort: 'medium', exclude: false },
                    toolReasoningMode: 'active_chain',
                },
                secretRefs: { apiKey: 'api_key_openrouter' },
                expectedRevision: 0,
                mutationId: 'profile-or-chat',
            });

            const step1Details = [
                { type: 'reasoning.text', text: 'Step 1 thinking.', signature: 'SIG_STEP_1', format: 'anthropic-claude-v1', index: 0 },
                { type: 'reasoning.encrypted', id: 'rs_step1', data: 'CIPHER_STEP_1', format: 'anthropic-claude-v1', index: 1 },
            ];
            const captured = [];
            let round = 0;
            const provider = createProviderDispatcher({
                directories,
                readSecret: () => 'sk-or-test-key',
                fetchImpl: async (url, init) => {
                    const body = JSON.parse(init.body);
                    captured.push({ url, body });
                    if (!body.tools?.length) {
                        if (stream) {
                            return new Response(chatSse([
                                { choices: [{ delta: { content: 'NO_CHANGES_DETECTED' }, finish_reason: 'stop' }] },
                            ]));
                        }
                        return Response.json({
                            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'NO_CHANGES_DETECTED' } }],
                        });
                    }
                    round += 1;
                    if (round === 1) {
                        if (stream) {
                            return new Response(chatSse([
                                { choices: [{ delta: { reasoning: 'Step 1 ', reasoning_details: [{ type: 'reasoning.text', text: 'Step 1 ', format: 'anthropic-claude-v1', index: 0 }] } }] },
                                { choices: [{ delta: { reasoning: 'thinking.', reasoning_details: [{ type: 'reasoning.text', text: 'thinking.', format: 'anthropic-claude-v1', index: 0 }] } }] },
                                { choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', signature: 'SIG_STEP_1', format: 'anthropic-claude-v1', index: 0 }, { type: 'reasoning.encrypted', id: 'rs_step1', data: 'CIPHER_STEP_1', format: 'anthropic-claude-v1', index: 1 }] } }] },
                                { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_step_1', type: 'function', function: { name: 'RollTheDice', arguments: '{"who":"DM","for":"Perception","formula":"1d20","dc":12,"compare":"gte"}' } }] }, finish_reason: 'tool_calls' }] },
                            ]));
                        }
                        return Response.json({
                            choices: [{
                                finish_reason: 'tool_calls',
                                message: {
                                    role: 'assistant',
                                    content: '',
                                    reasoning: 'Step 1 thinking.',
                                    reasoning_details: step1Details,
                                    tool_calls: [{ id: 'call_step_1', type: 'function', function: { name: 'RollTheDice', arguments: '{"who":"DM","for":"Perception","formula":"1d20","dc":12,"compare":"gte"}' } }],
                                },
                            }],
                        });
                    }
                    if (round === 2) {
                        // Step 2 returns plaintext reasoning only (no reasoning_details) + second sequential tool call
                        if (stream) {
                            return new Response(chatSse([
                                { choices: [{ delta: { reasoning: 'Step 2 plain thought.' } }] },
                                { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_step_2', type: 'function', function: { name: 'RollTheDice', arguments: '{"who":"DM","for":"Stealth","formula":"1d20","dc":14,"compare":"gte"}' } }] }, finish_reason: 'tool_calls' }] },
                            ]));
                        }
                        return Response.json({
                            choices: [{
                                finish_reason: 'tool_calls',
                                message: {
                                    role: 'assistant',
                                    content: '',
                                    reasoning: 'Step 2 plain thought.',
                                    tool_calls: [{ id: 'call_step_2', type: 'function', function: { name: 'RollTheDice', arguments: '{"who":"DM","for":"Stealth","formula":"1d20","dc":14,"compare":"gte"}' } }],
                                },
                            }],
                        });
                    }
                    if (stream) {
                        return new Response(chatSse([
                            { choices: [{ delta: { content: 'Both checks resolved.' }, finish_reason: 'stop' }] },
                        ]));
                    }
                    return Response.json({
                        choices: [{
                            finish_reason: 'stop',
                            message: { role: 'assistant', content: 'Both checks resolved.' },
                        }],
                    });
                },
            });

            const coordinator = new GenerationCoordinator(multihog, {
                chats, lore, provider, directories, readSecret: () => 'sk-or-test-key',
            });
            const queued = chats.queueGeneration({
                chatId: chat.chatId,
                expectedRevision: chat.revision,
                loadToken: chat.loadToken,
                mutationId: `queue-or-chat-${stream}`,
                userMessage: { name: 'Player', is_user: true, mes: 'Scout ahead carefully.' },
                profileId: profile.id,
            });
            await coordinator.waitForIdle();

            const finalized = multihog.getGenerationRun(queued.runId);
            expect(finalized.status).toBe('finalized');
            expect(finalized.assistantMessage.payload.mes).toBe('Both checks resolved.');
            const narratorCaptured = captured.filter(req => req.body.tools?.length);
            expect(narratorCaptured).toHaveLength(3);

            for (const req of narratorCaptured) {
                expect(req.url).toBe('https://openrouter.ai/api/v1/chat/completions');
                // No assistant message anywhere may ever receive reasoning_content on OpenRouter
                for (const msg of req.body.messages) {
                    expect(msg).not.toHaveProperty('reasoning_content');
                    expect(msg).not.toHaveProperty('providerContinuity');
                }
                // Completed historical assistant turn NEVER gets reasoning under Active Tool Chain
                const historical = req.body.messages.find(m => m.role === 'assistant' && m.content === 'Earlier completed assistant reply.');
                expect(historical).toBeDefined();
                expect(historical).not.toHaveProperty('reasoning_details');
                expect(historical).not.toHaveProperty('reasoning');
                expect(historical).not.toHaveProperty('reasoning_content');
            }

            // Round 2 replays Step 1's reasoning_details unmodified
            const round2Step1 = narratorCaptured[1].body.messages.find(m => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_step_1');
            expect(round2Step1.reasoning_details).toEqual(step1Details);
            expect(round2Step1).not.toHaveProperty('reasoning');
            expect(round2Step1).not.toHaveProperty('reasoning_content');

            // Round 3 replays BOTH Step 1's reasoning_details AND Step 2's plaintext reasoning
            const round3Step1 = narratorCaptured[2].body.messages.find(m => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_step_1');
            const round3Step2 = narratorCaptured[2].body.messages.find(m => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_step_2');
            expect(round3Step1.reasoning_details).toEqual(step1Details);
            expect(round3Step2.reasoning).toBe('Step 2 plain thought.');
            expect(round3Step2).not.toHaveProperty('reasoning_details');
            expect(round3Step2).not.toHaveProperty('reasoning_content');

            // Encrypted blobs and signatures must NOT appear in visible UI messages, public run, or prompt inspection
            const finalChat = chats.getChat(chat.chatId);
            expect(JSON.stringify(finalChat.messages)).not.toContain('CIPHER_STEP_1');
            expect(JSON.stringify(finalChat.messages)).not.toContain('SIG_STEP_1');
            const publicView = publicGenerationRun(finalized, { revision: 1, loadToken: 'tok' });
            expect(JSON.stringify(publicView)).not.toContain('CIPHER_STEP_1');
            expect(JSON.stringify(publicView)).not.toContain('SIG_STEP_1');
            const identity = chats.getLoadIdentity(chat.chatId);
            const inspected = readPromptInspection(multihog, chats, {
                chatId: chat.chatId,
                expectedRevision: identity.revision,
                loadToken: identity.loadToken,
                messageId: finalized.assistantMessageId,
            }, { readSecret: () => 'sk-or-test-key', directories });
            expect(JSON.stringify(inspected)).not.toContain('CIPHER_STEP_1');
            expect(JSON.stringify(inspected)).not.toContain('SIG_STEP_1');
        });

        test('disabling Interleaved Thinking omits reasoning from outgoing OpenRouter tool-chain requests', async () => {
            const profile = multihog.saveGenerationProfile({
                name: 'OR Interleaved Off',
                provider: 'openrouter',
                config: {
                    model: 'anthropic/claude-sonnet-4.5',
                    reasoning: { effort: 'medium', exclude: false },
                    toolReasoningMode: 'disabled',
                },
                secretRefs: { apiKey: 'api_key_openrouter' },
                expectedRevision: 0,
                mutationId: 'profile-or-disabled',
            });

            const captured = [];
            let round = 0;
            const provider = createProviderDispatcher({
                directories,
                readSecret: () => 'sk-or-test-key',
                fetchImpl: async (url, init) => {
                    captured.push({ url, body: JSON.parse(init.body) });
                    round += 1;
                    if (round === 1) {
                        return new Response(chatSse([
                            { choices: [{ delta: { reasoning: 'Hidden thought.', reasoning_details: [{ type: 'reasoning.encrypted', id: 'rs_1', data: 'ENC_1', index: 0 }] } }] },
                            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'RollTheDice', arguments: '{"who":"DM","for":"Check","formula":"1d20","dc":10,"compare":"gte"}' } }] }, finish_reason: 'tool_calls' }] },
                        ]));
                    }
                    return new Response(chatSse([
                        { choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] },
                    ]));
                },
            });

            const coordinator = new GenerationCoordinator(multihog, {
                chats, lore, provider, directories, readSecret: () => 'sk-or-test-key',
            });
            const queued = chats.queueGeneration({
                chatId: chat.chatId,
                expectedRevision: chat.revision,
                loadToken: chat.loadToken,
                mutationId: 'queue-or-disabled',
                userMessage: { name: 'Player', is_user: true, mes: 'Try the lock.' },
                profileId: profile.id,
            });
            await coordinator.waitForIdle();
            expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');

            const round2ToolMsg = captured[1].body.messages.find(m => m.role === 'assistant' && m.tool_calls?.length);
            expect(round2ToolMsg).toBeDefined();
            expect(round2ToolMsg).not.toHaveProperty('reasoning_details');
            expect(round2ToolMsg).not.toHaveProperty('reasoning');
            expect(round2ToolMsg).not.toHaveProperty('reasoning_content');
        });

        test.each([true, false])('OpenRouter Responses (/responses) 2-step tool chain hits /responses, replays encrypted and non-encrypted reasoning items in order, handles snapshot model IDs, and leaks no Chat/internal keys (stream=%s)', async (stream) => {
            const profile = multihog.saveGenerationProfile({
                name: 'OR Responses Interleaved',
                provider: 'openrouter',
                config: {
                    model: 'openai/gpt-5.4',
                    apiFormat: 'responses',
                    stream,
                    includeReasoning: true,
                    toolReasoningMode: 'active_chain',
                },
                secretRefs: { apiKey: 'api_key_openrouter' },
                expectedRevision: 0,
                mutationId: `profile-or-resp-${stream}`,
            });

            const captured = [];
            let round = 0;
            const provider = createProviderDispatcher({
                directories,
                readSecret: () => 'sk-or-test-key',
                fetchImpl: async (url, init) => {
                    const body = JSON.parse(init.body);
                    captured.push({ url, body });
                    if (!body.tools?.length) {
                        if (stream) {
                            return new Response(responsesSse([
                                { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'NO_CHANGES_DETECTED' } },
                                { event: 'response.completed', data: { type: 'response.completed', response: { id: 'resp_tracker', model: 'openai/gpt-5.4-2026-03-01', status: 'completed', output: [] } } },
                            ]));
                        }
                        return Response.json({
                            id: 'resp_tracker',
                            model: 'openai/gpt-5.4-2026-03-01',
                            status: 'completed',
                            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'NO_CHANGES_DETECTED' }] }],
                        });
                    }
                    round += 1;
                    if (round === 1) {
                        const output = [
                            // Non-encrypted reasoning item (e.g. OpenRouter GLM/DeepSeek/Claude style)
                            { type: 'reasoning', id: 'rs_summary_1', summary: [{ type: 'summary_text', text: 'Plan step 1.' }], content: [{ type: 'reasoning_text', text: 'Full step 1 chain.' }] },
                            // Encrypted reasoning item
                            { type: 'reasoning', id: 'rs_enc_1', summary: [], encrypted_content: 'RESP_CIPHER_1' },
                            { type: 'function_call', id: 'fc_step1', call_id: 'call_r1', name: 'RollTheDice', arguments: '{"who":"DM","for":"Init","formula":"1d20","dc":10,"compare":"gte"}' },
                        ];
                        if (stream) {
                            return new Response(responsesSse([
                                { event: 'response.created', data: { type: 'response.created', response: { id: 'resp_1', model: 'openai/gpt-5.4-2026-03-01' } } },
                                { event: 'response.reasoning_summary_text.delta', data: { type: 'response.reasoning_summary_text.delta', item_id: 'rs_summary_1', summary_index: 0, delta: 'Plan step 1.' } },
                                { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 0, item: output[0] } },
                                { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 1, item: output[1] } },
                                { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 2, item: output[2] } },
                                { event: 'response.completed', data: { type: 'response.completed', response: { id: 'resp_1', model: 'openai/gpt-5.4-2026-03-01', status: 'completed', output } } },
                            ]));
                        }
                        return Response.json({ id: 'resp_1', model: 'openai/gpt-5.4-2026-03-01', status: 'completed', output });
                    }
                    if (round === 2) {
                        const output = [
                            { type: 'reasoning', id: 'rs_enc_2', summary: [{ type: 'summary_text', text: 'Plan step 2.' }], encrypted_content: 'RESP_CIPHER_2' },
                            { type: 'function_call', id: 'fc_step2', call_id: 'call_r2', name: 'RollTheDice', arguments: '{"who":"DM","for":"Attack","formula":"1d20","dc":15,"compare":"gte"}' },
                        ];
                        if (stream) {
                            return new Response(responsesSse([
                                { event: 'response.completed', data: { type: 'response.completed', response: { id: 'resp_2', model: 'openai/gpt-5.4-2026-03-01', status: 'completed', output } } },
                            ]));
                        }
                        return Response.json({ id: 'resp_2', model: 'openai/gpt-5.4-2026-03-01', status: 'completed', output });
                    }
                    if (stream) {
                        return new Response(responsesSse([
                            { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'Encounter resolved.' } },
                            { event: 'response.completed', data: { type: 'response.completed', response: { id: 'resp_3', model: 'openai/gpt-5.4-2026-03-01', status: 'completed', output: [] } } },
                        ]));
                    }
                    return Response.json({
                        id: 'resp_3',
                        model: 'openai/gpt-5.4-2026-03-01',
                        status: 'completed',
                        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Encounter resolved.' }] }],
                    });
                },
            });

            const coordinator = new GenerationCoordinator(multihog, {
                chats, lore, provider, directories, readSecret: () => 'sk-or-test-key',
            });
            const queued = chats.queueGeneration({
                chatId: chat.chatId,
                expectedRevision: chat.revision,
                loadToken: chat.loadToken,
                mutationId: `queue-or-resp-${stream}`,
                userMessage: { name: 'Player', is_user: true, mes: 'Ambush the sentry.' },
                profileId: profile.id,
            });
            await coordinator.waitForIdle();
            expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
            const narratorCaptured = captured.filter(req => req.body.tools?.length);
            expect(narratorCaptured).toHaveLength(3);

            for (const req of captured) {
                expect(req.url).toBe('https://openrouter.ai/api/v1/responses');
                expect(req.body.store).toBe(false);
                expect(req.body.reasoning).toEqual({ exclude: false, summary: 'auto' });
                expect(Array.isArray(req.body.input)).toBe(true);
                // ZERO Chat Completions or internal scaffolding keys
                expect(req.body).not.toHaveProperty('messages');
                expect(req.body).not.toHaveProperty('responses_item_order');
                const serialized = JSON.stringify(req.body);
                expect(serialized).not.toContain('responses_item_order');
                expect(serialized).not.toContain('"reasoning_content"');
                expect(serialized).not.toContain('"tool_calls"');
                expect(serialized).not.toContain('"tool_call_id"');
                expect(serialized).not.toContain('"providerContinuity"');
            }

            // Round 1 has NO reasoning items (historical completed turn excluded)
            expect(narratorCaptured[0].body.input.some(item => item.type === 'reasoning')).toBe(false);

            // Round 2 replays BOTH non-encrypted and encrypted reasoning items from Step 1 in exact order before fc_step1
            const r2Input = narratorCaptured[1].body.input;
            const r2IdxSummary = r2Input.findIndex(i => i.type === 'reasoning' && i.id === 'rs_summary_1');
            const r2IdxEnc = r2Input.findIndex(i => i.type === 'reasoning' && i.id === 'rs_enc_1');
            const r2IdxFc = r2Input.findIndex(i => i.type === 'function_call' && i.call_id === 'call_r1');
            const r2IdxOut = r2Input.findIndex(i => i.type === 'function_call_output' && i.call_id === 'call_r1');
            expect(r2IdxSummary).toBeGreaterThanOrEqual(0);
            expect(r2IdxEnc).toBe(r2IdxSummary + 1);
            expect(r2IdxFc).toBe(r2IdxEnc + 1);
            expect(r2IdxOut).toBe(r2IdxFc + 1);
            expect(r2Input[r2IdxSummary]).toMatchObject({
                type: 'reasoning',
                id: 'rs_summary_1',
                summary: [{ type: 'summary_text', text: 'Plan step 1.' }],
                content: [{ type: 'reasoning_text', text: 'Full step 1 chain.' }],
            });
            expect(r2Input[r2IdxEnc]).toMatchObject({
                type: 'reasoning',
                id: 'rs_enc_1',
                encrypted_content: 'RESP_CIPHER_1',
            });

            // Round 3 replays Step 1 AND Step 2 reasoning items in exact order
            const r3Input = narratorCaptured[2].body.input;
            const r3Ids = r3Input.filter(i => i.type === 'reasoning').map(i => i.id);
            expect(r3Ids).toEqual(['rs_summary_1', 'rs_enc_1', 'rs_enc_2']);

            // Encrypted blobs never leak to visible chat
            const finalChat = chats.getChat(chat.chatId);
            expect(JSON.stringify(finalChat.messages)).not.toContain('RESP_CIPHER_1');
            expect(JSON.stringify(finalChat.messages)).not.toContain('RESP_CIPHER_2');
        });
    });

    describe('DeepSeek and Custom/vLLM reasoning_content providers', () => {
        test('DeepSeek captures reasoning_content on step 1, replays on active step 2, and omits completed historical turns', async () => {
            const messages = [
                { role: 'user', content: 'Old question' },
                {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{ id: 'old_call', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
                },
                { role: 'tool', tool_call_id: 'old_call', content: 'old result' },
                { role: 'assistant', content: 'Old final answer.' },
                { role: 'user', content: 'New question' },
            ];
            const profile = {
                provider: 'deepseek',
                config: { model: 'deepseek-reasoner', includeReasoning: true },
            };

            const captured = [];
            const dispatcher = createProviderDispatcher({
                fetchImpl: async (url, init) => {
                    captured.push({ url, body: JSON.parse(init.body) });
                    return new Response(chatSse([
                        { choices: [{ delta: { reasoning_content: 'DeepSeek step 1 thought.' } }] },
                        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'ds_call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } }] }, finish_reason: 'tool_calls' }] },
                    ]));
                },
            });

            const step1Events = await Array.fromAsync(dispatcher.dispatch({
                profile,
                secrets: { apiKey: 'sk-ds' },
                messages,
                tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
            }));

            // Step 1 request: historical completed tool call MUST NOT receive reasoning_content: ""
            const histToolMsg = captured[0].body.messages[1];
            expect(histToolMsg).not.toHaveProperty('reasoning_content');
            const histFinalMsg = captured[0].body.messages[3];
            expect(histFinalMsg).not.toHaveProperty('reasoning_content');

            const doneEvent = step1Events.at(-1);
            expect(doneEvent.providerContinuity).toMatchObject({
                format: 'chat_completions',
                provider: 'deepseek',
                model: 'deepseek-reasoner',
                reasoning: 'DeepSeek step 1 thought.',
                reasoningField: 'reasoning_content',
            });

            // Step 2 request replays reasoning_content on the active tool-call turn only
            const step2Messages = [
                ...messages,
                {
                    role: 'assistant',
                    content: '',
                    providerContinuity: doneEvent.providerContinuity,
                    tool_calls: [{ id: 'ds_call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } }],
                },
                { role: 'tool', tool_call_id: 'ds_call_1', content: 'result' },
            ];
            const step2Req = buildProviderRequest({ profile, secrets: { apiKey: 'sk-ds' }, messages: step2Messages });
            expect(step2Req.body.messages[1]).not.toHaveProperty('reasoning_content');
            expect(step2Req.body.messages[5].reasoning_content).toBe('DeepSeek step 1 thought.');
            expect(step2Req.body.messages[5]).not.toHaveProperty('reasoning_details');

            // Disabling Interleaved Thinking explicitly omits reasoning_content on DeepSeek too
            const disabledReq = buildProviderRequest({
                profile: { provider: 'deepseek', config: { model: 'deepseek-reasoner', toolReasoningMode: 'disabled' } },
                secrets: { apiKey: 'sk-ds' },
                messages: step2Messages,
            });
            expect(disabledReq.body.messages[5]).not.toHaveProperty('reasoning_content');
        });

        test('Custom/vLLM captures and replays reasoning_content without stamping empty placeholders on completed turns', async () => {
            const profile = {
                provider: 'custom',
                config: {
                    endpoint: 'http://127.0.0.1:8000/v1/chat/completions',
                    model: 'qwen3-thinking',
                    includeReasoning: true,
                    toolReasoningMode: 'active_chain',
                },
            };
            const dispatcher = createProviderDispatcher({
                fetchImpl: async () => Response.json({
                    choices: [{
                        finish_reason: 'tool_calls',
                        message: {
                            role: 'assistant',
                            content: '',
                            reasoning_content: 'vLLM reasoning trace.',
                            tool_calls: [{ id: 'v1', type: 'function', function: { name: 'calc', arguments: '{}' } }],
                        },
                    }],
                }),
            });

            const events = await Array.fromAsync(dispatcher.dispatch({
                profile,
                stream: false,
                secrets: {},
                messages: [{ role: 'user', content: 'Compute' }],
            }));
            const continuity = events.at(-1).providerContinuity;
            expect(continuity.reasoningField).toBe('reasoning_content');

            const nextReq = buildProviderRequest({
                profile,
                secrets: {},
                messages: [
                    { role: 'user', content: 'Earlier' },
                    { role: 'assistant', content: 'Earlier reply' },
                    { role: 'user', content: 'Compute' },
                    {
                        role: 'assistant',
                        content: '',
                        providerContinuity: continuity,
                        tool_calls: [{ id: 'v1', type: 'function', function: { name: 'calc', arguments: '{}' } }],
                    },
                    { role: 'tool', tool_call_id: 'v1', content: '42' },
                ],
            });
            expect(nextReq.body.messages[1]).not.toHaveProperty('reasoning_content');
            expect(nextReq.body.messages[3].reasoning_content).toBe('vLLM reasoning trace.');
        });
    });

    describe('Shared chat-completions.js backend route & prompt-converters', () => {
        test('addOpenRouterSignatures preserves existing reasoning_details without clobbering', () => {
            const existing = [
                { type: 'reasoning.text', text: 'Keep me', signature: 'sig-1', index: 0 },
                { type: 'reasoning.encrypted', id: 'c1', data: 'enc-1', index: 1 },
            ];
            const messages = [{
                role: 'assistant',
                content: '',
                signature: 'legacy-sig',
                reasoning_details: structuredClone(existing),
                tool_calls: [{ id: 'c1', signature: 'legacy-tc-sig', type: 'function', function: { name: 'fn', arguments: '{}' } }],
            }];
            addOpenRouterSignatures(messages, 'anthropic/claude-sonnet-4.5');
            expect(messages[0].reasoning_details).toEqual(existing);
            expect(messages[0].signature).toBeUndefined();
            expect(messages[0].tool_calls[0].signature).toBeUndefined();
        });

        test('OpenRouter backend strips empty reasoning_content, honors active_chain, and routes api_format=responses cleanly to /responses', async () => {
            const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'or-backend-replay-'));
            const directories = { root: tempDir };
            writeSecret(directories, SECRET_KEYS.OPENROUTER, 'sk-or-key');
            const captured = [];
            const fakeFetch = async (url, init) => {
                captured.push({ url, body: JSON.parse(init.body) });
                if (url.endsWith('/responses')) {
                    return new Response(JSON.stringify({
                        id: 'resp_backend',
                        model: 'openai/gpt-5.4',
                        status: 'completed',
                        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
                    }), { status: 200, headers: { 'content-type': 'application/json' } });
                }
                return new Response(JSON.stringify({
                    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            };

            const socket = new EventEmitter();
            const baseReq = {
                socket,
                user: { directories },
            };

            try {
                // 1. OpenRouter Chat Completions with active_chain + stale reasoning_content: ""
                const resChat = createMockExpressResponse();
                await handleChatCompletionsGenerate({
                    ...baseReq,
                    body: {
                        chat_completion_source: 'openrouter',
                        model: 'anthropic/claude-sonnet-4.5',
                        stream: false,
                        include_reasoning: true,
                        tool_reasoning_mode: 'active_chain',
                        reverse_proxy: '',
                        messages: [
                            { role: 'user', content: 'Turn 1' },
                            { role: 'assistant', content: 'Turn 1 reply', reasoning: 'Old reasoning', reasoning_content: '' },
                            { role: 'user', content: 'Turn 2' },
                            {
                                role: 'assistant',
                                content: '',
                                reasoning_content: '',
                                reasoning_details: [{ type: 'reasoning.text', text: 'Active thought', index: 0 }],
                                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'roll', arguments: '{}' } }],
                            },
                            { role: 'tool', tool_call_id: 'tc1', content: '15' },
                        ],
                    },
                }, resChat, { fetchImpl: fakeFetch });

                expect(captured[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
                expect(captured[0].body.messages[1]).not.toHaveProperty('reasoning_content');
                expect(captured[0].body.messages[1]).not.toHaveProperty('reasoning');
                expect(captured[0].body.messages[3].reasoning_details).toEqual([{ type: 'reasoning.text', text: 'Active thought', index: 0 }]);
                expect(captured[0].body.messages[3]).not.toHaveProperty('reasoning_content');

                // 2. OpenRouter Responses api_format hits /responses with valid input and zero Chat/internal keys
                const resResp = createMockExpressResponse();
                await handleChatCompletionsGenerate({
                    ...baseReq,
                    body: {
                        chat_completion_source: 'openrouter',
                        api_format: 'responses',
                        model: 'openai/gpt-5.4',
                        stream: false,
                        include_reasoning: true,
                        tool_reasoning_mode: 'active_chain',
                        messages: [
                            { role: 'system', content: 'Sys' },
                            { role: 'user', content: 'Turn 2' },
                            {
                                role: 'assistant',
                                content: '',
                                reasoning_content: '',
                                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'roll', arguments: '{}' } }],
                            },
                            { role: 'tool', tool_call_id: 'tc1', content: '15' },
                        ],
                    },
                }, resResp, { fetchImpl: fakeFetch });

                expect(captured[1].url).toBe('https://openrouter.ai/api/v1/responses');
                expect(captured[1].body.store).toBe(false);
                expect(captured[1].body).not.toHaveProperty('messages');
                expect(captured[1].body).not.toHaveProperty('responses_item_order');
                expect(JSON.stringify(captured[1].body)).not.toContain('"reasoning_content"');
                expect(JSON.stringify(captured[1].body)).not.toContain('"tool_calls"');
                expect(JSON.stringify(captured[1].body)).not.toContain('"tool_call_id"');
                expect(captured[1].body.input).toEqual([
                    { role: 'user', content: 'Turn 2' },
                    { type: 'function_call', call_id: 'tc1', name: 'roll', arguments: '{}' },
                    { type: 'function_call_output', call_id: 'tc1', output: '15' },
                ]);
            } finally {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
        });
    });
});
