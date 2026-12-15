/**
 * Shared OpenAI API format selection and endpoint resolution contract.
 * Imported by both browser connection settings/profile capture and server dispatch.
 */
export const OPENAI_API_FORMATS = Object.freeze({
    CHAT_COMPLETIONS: 'chat_completions',
    RESPONSES: 'responses',
});

export const API_FORMAT_FIELDS = Object.freeze({
    openai: 'openai_api_format',
    custom: 'custom_api_format',
    openrouter: 'openrouter_api_format',
});

const DEFAULT_RESPONSES_URLS = Object.freeze({
    openai: 'https://api.openai.com/v1/responses',
    openrouter: 'https://openrouter.ai/api/v1/responses',
});

export function normalizeApiFormat(value) {
    return String(value || '').trim().toLowerCase() === OPENAI_API_FORMATS.RESPONSES
        ? OPENAI_API_FORMATS.RESPONSES
        : OPENAI_API_FORMATS.CHAT_COMPLETIONS;
}

export function supportsResponsesApiFormat(provider) {
    return Object.hasOwn(API_FORMAT_FIELDS, String(provider || '').trim().toLowerCase());
}

export function readApiFormat(settings = {}, source = settings?.chat_completion_source) {
    const provider = String(source || '').trim().toLowerCase();
    if (!supportsResponsesApiFormat(provider)) {
        return OPENAI_API_FORMATS.CHAT_COMPLETIONS;
    }
    return normalizeApiFormat(settings?.[API_FORMAT_FIELDS[provider]]);
}

export function resolveResponsesEndpointUrl(baseUrl, { provider = '' } = {}) {
    const raw = String(baseUrl || '').trim();
    const normalizedProvider = String(provider || '').trim().toLowerCase();
    if (!raw) {
        return DEFAULT_RESPONSES_URLS[normalizedProvider] || '';
    }
    const url = new URL(raw);
    const pathname = url.pathname.replace(/\/+$/, '');
    if (pathname.endsWith('/responses')) {
        url.pathname = pathname;
    } else if (pathname.endsWith('/chat/completions')) {
        url.pathname = pathname.slice(0, -'/chat/completions'.length) + '/responses';
    } else {
        url.pathname = pathname + '/responses';
    }
    return url.toString();
}

export function resolveCustomEndpointUrl(customUrl, apiFormat) {
    if (normalizeApiFormat(apiFormat) === OPENAI_API_FORMATS.RESPONSES) {
        return resolveResponsesEndpointUrl(customUrl, { provider: 'custom' });
    }
    const url = new URL(String(customUrl || '').trim());
    const pathname = url.pathname.replace(/\/+$/, '');
    if (pathname.endsWith('/responses')) {
        url.pathname = pathname.slice(0, -'/responses'.length) + '/chat/completions';
    } else if (!pathname.endsWith('/chat/completions')) {
        url.pathname = pathname + '/chat/completions';
    } else {
        url.pathname = pathname;
    }
    return url.toString();
}
