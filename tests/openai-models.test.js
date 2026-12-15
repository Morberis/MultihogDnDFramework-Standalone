import { describe, expect, test } from '@jest/globals';
import { getOpenAIModelOptions, OPENAI_FALLBACK_MODELS, parseOpenAIModels } from '../public/scripts/openai-models.js';

describe('OpenAI model discovery', () => {
    test('filters non-chat models and sorts text models by creation time', () => {
        const excluded = [
            'whisper-1', 'tts-1-hd', 'dall-e-3', 'gpt-image-1', 'text-embedding-3-small',
            'omni-moderation-latest', 'gpt-4o-realtime-preview', 'gpt-live-preview',
            'gpt-4o-transcribe', 'sora-2', 'gpt-audio-mini', 'babbage-002', 'davinci-002',
        ];
        const data = [
            { id: 'gpt-4o', created: 1 },
            ...excluded.map(id => ({ id, created: 3 })),
            { id: 'ft:gpt-4o-mini:org:custom:id' },
            { id: 'gpt-6.3-astra', created: 2 },
            null,
            { id: 42 },
        ];
        expect(parseOpenAIModels({ data }).map(model => model.id)).toEqual([
            'gpt-6.3-astra', 'gpt-4o', 'ft:gpt-4o-mini:org:custom:id',
        ]);
    });

    test('uses the fallback when the catalog is unavailable', () => {
        for (const response of [undefined, { error: true }, { data: 'invalid' }]) {
            expect(getOpenAIModelOptions(parseOpenAIModels(response), '')).toEqual({
                ids: OPENAI_FALLBACK_MODELS,
                selected: OPENAI_FALLBACK_MODELS[0],
            });
        }
    });

    test('preserves an unlisted saved ID with or without a live catalog', () => {
        const savedModel = 'ft:gpt-4o:org:campaign:123';
        for (const models of [null, [], [{ id: 'model-from-api' }]]) {
            const { ids, selected } = getOpenAIModelOptions(models, savedModel);
            expect(selected).toBe(savedModel);
            expect(ids).toEqual([...(models?.map(model => model.id) ?? OPENAI_FALLBACK_MODELS), savedModel]);
        }
    });

    test('does not duplicate a saved model already present in the catalog', () => {
        const models = [{ id: 'available-model' }, { id: 'available-model' }];
        expect(getOpenAIModelOptions(models, 'available-model')).toEqual({
            ids: ['available-model'],
            selected: 'available-model',
        });
    });
});
