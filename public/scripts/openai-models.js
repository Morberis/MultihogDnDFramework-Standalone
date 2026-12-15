export const OPENAI_FALLBACK_MODELS = [
    'gpt-6.3-astra',
    'gpt-6.2-astra',
    'gpt-6.2-sol',
    'gpt-6.1-terra',
    'gpt-6-luna',
];

const nonChatModel = /(?:^|[-_/:])(?:whisper|tts|dall-e|(?:chat)?gpt-image|embedding|moderation|realtime|gpt-live|transcribe|sora|audio|babbage|davinci|instruct|search|similarity)(?:$|[-_/:])/i;

/**
 * @param {{data?: {id: string, created?: number}[]}} response Model-list response
 * @returns {{id: string, created?: number}[] | null} Models, or null when the response is unavailable
 */
export function parseOpenAIModels(response) {
    if (!Array.isArray(response?.data)) {
        return null;
    }

    const models = response.data.filter(model => typeof model?.id === 'string' && model.id.trim() && !nonChatModel.test(model.id));
    const created = model => Number.isFinite(model.created) ? model.created : 0;
    return models.sort((a, b) => created(b) - created(a) || a.id.localeCompare(b.id));
}

/**
 * @param {{id: string}[] | null} models Live models, or null on failure
 * @param {string} savedModel Configured model ID
 * @returns {{ids: string[], selected: string}} Dropdown state
 */
export function getOpenAIModelOptions(models, savedModel) {
    const ids = new Set(models?.map(model => model.id) ?? OPENAI_FALLBACK_MODELS);
    const selected = savedModel || ids.values().next().value || '';
    if (selected) ids.add(selected);
    return { ids: [...ids], selected };
}
