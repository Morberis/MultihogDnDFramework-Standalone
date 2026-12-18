import { describe, expect, test } from '@jest/globals';
import {
    isReasoningActive,
    normalizeTopP,
    resolveOutboundTopP,
    sanitizeOutboundTopP,
} from '../public/scripts/multihog/top-p.js';
import { buildProviderRequest } from '../src/multihog/provider-dispatch.js';
import { buildResponsesRequestBody } from '../src/openai-responses-adapter.js';
import { applyCompletionPreset, buildGenerationProfileDraft } from '../public/scripts/generation-client.js';

function makeProfile(provider, config = {}) {
    return {
        provider,
        config: {
            model: 'test/model',
            ...(provider === 'custom' ? { endpoint: 'https://custom.test/v1/chat/completions' } : {}),
            ...config,
        },
    };
}

describe('shared top_p normalization helpers', () => {
    test.each([undefined, null, '', '   ', NaN, Infinity, -0.1, 1, 1.0, '1', '1.0', 1.2, false, true])(
        'normalizeTopP(%p) returns undefined',
        value => {
            expect(normalizeTopP(value)).toBeUndefined();
        },
    );

    test.each([[0, 0], [0.5, 0.5], [0.8, 0.8], [0.95, 0.95], ['0.9', 0.9]])(
        'normalizeTopP(%p) returns %p',
        (input, expected) => {
            expect(normalizeTopP(input)).toBe(expected);
        },
    );

    test('isReasoningActive detects active efforts and thinking modes', () => {
        expect(isReasoningActive({})).toBe(false);
        expect(isReasoningActive({ reasoningEffort: '' })).toBe(false);
        expect(isReasoningActive({ reasoningEffort: 'none' })).toBe(false);
        expect(isReasoningActive({ reasoningEffort: 'auto' })).toBe(false);
        expect(isReasoningActive({ reasoning: { exclude: false } })).toBe(false);
        expect(isReasoningActive({ thinking: { type: 'disabled' } })).toBe(false);

        for (const effort of ['min', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
            expect(isReasoningActive({ reasoningEffort: effort })).toBe(true);
            expect(isReasoningActive({ reasoning: { effort } })).toBe(true);
        }
        expect(isReasoningActive({ thinking: { type: 'enabled' } })).toBe(true);
        expect(isReasoningActive({ thinking: { type: 'adaptive' } })).toBe(true);
    });

    test('resolveOutboundTopP strips top_p whenever reasoning is active', () => {
        expect(resolveOutboundTopP(0.8, {})).toBe(0.8);
        expect(resolveOutboundTopP(0.8, { reasoningEffort: 'none' })).toBe(0.8);
        expect(resolveOutboundTopP(0.8, { reasoningEffort: 'high' })).toBeUndefined();
        expect(resolveOutboundTopP(0.8, { reasoning: { effort: 'low' } })).toBeUndefined();
        expect(resolveOutboundTopP(0.8, { thinking: { type: 'enabled' } })).toBeUndefined();
        expect(resolveOutboundTopP(1.0, {})).toBeUndefined();
    });

    test('sanitizeOutboundTopP mutates request bodies uniformly', () => {
        const bodyWithDefault = { top_p: 1.0 };
        sanitizeOutboundTopP(bodyWithDefault);
        expect(bodyWithDefault).not.toHaveProperty('top_p');

        const bodyWithExplicit = { top_p: 0.85 };
        sanitizeOutboundTopP(bodyWithExplicit);
        expect(bodyWithExplicit.top_p).toBe(0.85);

        const bodyWithReasoning = { top_p: 0.85, reasoning_effort: 'medium' };
        sanitizeOutboundTopP(bodyWithReasoning);
        expect(bodyWithReasoning).not.toHaveProperty('top_p');
    });
});

describe('outbound provider dispatch top_p policy', () => {
    const providers = ['openai', 'openrouter', 'mistralai', 'custom'];

    test.each(providers)('%s omits top_p by default', provider => {
        const req = buildProviderRequest({
            profile: makeProfile(provider),
            secrets: { apiKey: 'test-key' },
            messages: [{ role: 'user', content: 'Hello' }],
            stream: false,
        });
        expect(req.body).not.toHaveProperty('top_p');
    });

    test.each(providers)('%s omits top_p when set to 1 / 1.0', provider => {
        for (const topP of [1, 1.0, '1.0', null, '']) {
            const req = buildProviderRequest({
                profile: makeProfile(provider, { top_p: topP }),
                secrets: { apiKey: 'test-key' },
                messages: [{ role: 'user', content: 'Hello' }],
                stream: false,
            });
            expect(req.body).not.toHaveProperty('top_p');
        }
    });

    test.each(providers)('%s sends explicit top_p < 1.0 when reasoning is inactive', provider => {
        const req = buildProviderRequest({
            profile: makeProfile(provider, { top_p: 0.8, reasoning: { effort: 'none', exclude: false } }),
            secrets: { apiKey: 'test-key' },
            messages: [{ role: 'user', content: 'Hello' }],
            stream: false,
        });
        expect(req.body.top_p).toBe(0.8);
    });

    test.each(providers)('%s strips explicit top_p < 1.0 when reasoning is active', provider => {
        const req = buildProviderRequest({
            profile: makeProfile(provider, { top_p: 0.8, reasoning: { effort: 'low', exclude: false } }),
            secrets: { apiKey: 'test-key' },
            messages: [{ role: 'user', content: 'Hello' }],
            stream: false,
        });
        expect(req.body).not.toHaveProperty('top_p');
    });

    test('extraRequestParams cannot bypass top_p stripping when reasoning is active', () => {
        const req = buildProviderRequest({
            profile: makeProfile('mistralai', {
                top_p: 0.8,
                extraRequestParams: JSON.stringify({ reasoning_effort: 'high' }),
            }),
            secrets: { apiKey: 'test-key' },
            messages: [{ role: 'user', content: 'Hello' }],
            stream: false,
        });
        expect(req.body).not.toHaveProperty('top_p');
        expect(req.body.reasoning_effort).toBe('high');

        const req2 = buildProviderRequest({
            profile: makeProfile('openrouter', {
                reasoning: { effort: 'medium', exclude: false },
                extraRequestParams: JSON.stringify({ top_p: 0.7 }),
            }),
            secrets: { apiKey: 'test-key' },
            messages: [{ role: 'user', content: 'Hello' }],
            stream: false,
        });
        expect(req2.body).not.toHaveProperty('top_p');
    });

    test('Responses API omits top_p when default, >= 1, or reasoning is active', () => {
        expect(buildResponsesRequestBody({
            provider: 'openai',
            model: 'gpt-4o',
            messages: [{ role: 'user', content: 'Hi' }],
            stream: false,
        })).not.toHaveProperty('top_p');

        expect(buildResponsesRequestBody({
            provider: 'openrouter',
            model: 'openai/gpt-4o',
            messages: [{ role: 'user', content: 'Hi' }],
            topP: 1.0,
            stream: false,
        })).not.toHaveProperty('top_p');

        expect(buildResponsesRequestBody({
            provider: 'openrouter',
            model: 'openai/gpt-4o',
            messages: [{ role: 'user', content: 'Hi' }],
            topP: 0.8,
            stream: false,
        }).top_p).toBe(0.8);

        expect(buildResponsesRequestBody({
            provider: 'openrouter',
            model: 'openai/gpt-4o',
            messages: [{ role: 'user', content: 'Hi' }],
            topP: 0.8,
            reasoning: { effort: 'low' },
            stream: false,
        })).not.toHaveProperty('top_p');
    });
});

describe('client profile draft and preset application', () => {
    test('buildGenerationProfileDraft omits unset/1.0 top_p and strips top_p when reasoning is active', () => {
        const unsetDraft = buildGenerationProfileDraft({
            mainApi: 'openai',
            chatCompletionSource: 'mistralai',
            model: 'mistral-small-latest',
            chatCompletionSettings: {
                chat_completion_source: 'mistralai',
                mistralai_model: 'mistral-small-latest',
                top_p_openai: null,
            },
        });
        expect(unsetDraft.config).not.toHaveProperty('top_p');

        const oneDraft = buildGenerationProfileDraft({
            mainApi: 'openai',
            chatCompletionSource: 'mistralai',
            model: 'mistral-small-latest',
            chatCompletionSettings: {
                chat_completion_source: 'mistralai',
                mistralai_model: 'mistral-small-latest',
                top_p_openai: 1.0,
            },
        });
        expect(oneDraft.config).not.toHaveProperty('top_p');

        const reasoningDraft = buildGenerationProfileDraft({
            mainApi: 'openai',
            chatCompletionSource: 'mistralai',
            model: 'mistral-small-latest',
            chatCompletionSettings: {
                chat_completion_source: 'mistralai',
                mistralai_model: 'mistral-small-latest',
                top_p_openai: 0.8,
                reasoning_effort: 'medium',
            },
        });
        expect(reasoningDraft.config).not.toHaveProperty('top_p');

        const explicitDraft = buildGenerationProfileDraft({
            mainApi: 'openai',
            chatCompletionSource: 'mistralai',
            model: 'mistral-small-latest',
            chatCompletionSettings: {
                chat_completion_source: 'mistralai',
                mistralai_model: 'mistral-small-latest',
                top_p_openai: 0.8,
            },
        });
        expect(explicitDraft.config.top_p).toBe(0.8);
    });

    test('applyCompletionPreset clears top_p when blank, 1.0, or reasoning is active', () => {
        expect(applyCompletionPreset({ model: 'm', top_p: 0.8 }, { top_p_openai: '' }))
            .not.toHaveProperty('top_p');
        expect(applyCompletionPreset({ model: 'm', top_p: 0.8 }, { top_p_openai: 1.0 }))
            .not.toHaveProperty('top_p');
        expect(applyCompletionPreset({ model: 'm', top_p: 0.8 }, { reasoning_effort: 'high' }))
            .not.toHaveProperty('top_p');
        expect(applyCompletionPreset({ model: 'm' }, { top_p_openai: 0.75 }).top_p).toBe(0.75);
    });
});
