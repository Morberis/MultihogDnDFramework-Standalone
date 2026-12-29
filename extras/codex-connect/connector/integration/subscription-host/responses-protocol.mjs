import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const LOCAL_BRIDGE_NAMESPACE = 'multihog';
const LOCAL_BRIDGE_CONTINUITY_PREFIX = 'stcs-mh1.';
const LOCAL_BRIDGE_CONTINUITY_BYTES = 128 * 1024;
const LOCAL_BRIDGE_CONTINUITY_ITEMS = 16;
const BRIDGE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const BRIDGE_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const BRIDGE_NAMESPACE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const BRIDGE_ITEM_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const BRIDGE_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const BRIDGE_IGNORED_NATIVE_FIELDS = new Set([
    'background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata',
    'moderation', 'multi_agent', 'prompt', 'prompt_cache_retention', 'safety_identifier',
    'temperature', 'top_logprobs', 'top_p', 'truncation', 'user',
    'max_completion_tokens', 'max_tokens', 'top_k', 'presence_penalty', 'frequency_penalty',
]);
const PROVIDER_ERROR_PARAM_PATTERN = /^(?:input|model|tools|tool_choice|reasoning|text|include|stream|instructions|store|parallel_tool_calls|prompt_cache_key|previous_response_id|stream_id|max_output_tokens)(?:\[\d{1,6}\]|\.(?:type|name|format|content|description|parameters|strict|effort|summary|role|detail|input|output|arguments|call_id))*$/;
const RESPONSES_SIDEBAND_EVENTS = new Set([
    'codex.rate_limits', 'codex.response.metadata', 'responsesapi.websocket_timing',
]);
const INTERNAL_CONNECTOR_ERROR_CODES = new Set([
    'responses_protocol_error', 'unsupported_response_capability', 'response_stream_error',
    'response_transport_error', 'response_provider_error',
]);
const RESPONSE_DIAGNOSTIC_STAGES = new Set([
    'admission', 'authentication', 'route', 'capacity', 'request_headers', 'request_body',
    'request_validation', 'account', 'account_context', 'model_catalog', 'model_selection',
    'access_token', 'provider_dispatch', 'provider_transport', 'provider_stream', 'provider_http',
    'continuity', 'delivery',
    'response_sse', 'response_event', 'response_output', 'response_terminal', 'local_delivery', 'listener',
]);
const RESPONSE_DIAGNOSTIC_CAUSES = new Set([
    'invalid_shape', 'unsupported_event', 'unsupported_capability', 'field_mismatch',
    'size_limit', 'missing_terminal', 'transport_failure', 'provider_failure',
    'client_cancelled', 'unexpected_failure', 'incomplete', 'max_output_tokens', 'content_filter',
]);
const RESPONSE_DIAGNOSTIC_FIELD_PATTERN = /^(?:response|request|transport)(?:\.[A-Za-z0-9_]+|\[\d+\]){1,16}$/;
const PASSIVE_CONTEXT_OUTPUT_TYPES = new Set([
    'current_time_reminder', 'reasoning_deadline', 'configuration_update', 'compaction',
    'additional_tools', 'file_search_call', 'function_call_output', 'custom_tool_call_output',
    'computer_call_output', 'shell_call_output', 'local_shell_call_output', 'program_output',
    'clock_call_output', 'tool_search_output', 'mcp_list_tools', 'mcp_approval_response',
    'video_metadata_call_output', 'video_read_call_output', 'apply_patch_call_output',
    'code_interpreter_call', 'image_generation_call',
]);
const UNSUPPORTED_ACTIONABLE_FAMILIES = new Map([
    ['computer_call', 'computer-call'], ['shell_call', 'shell-call'], ['local_shell_call', 'local-shell-call'],
    ['apply_patch_call', 'patch-call'], ['mcp_call', 'MCP-call'], ['tool_search_call', 'tool-search'],
    ['mcp_approval_request', 'MCP-approval request'], ['program', 'program-call'],
    ['clock_call', 'clock-call'], ['video_read_call', 'video-read'],
    ['video_metadata_call', 'video-metadata'],
]);
const UNSUPPORTED_ACTIONABLE_EVENTS = new Map([
    ['response.audio.delta', 'audio output'],
    ['response.audio.done', 'audio output'],
    ['response.audio.transcript.delta', 'audio output'],
    ['response.audio.transcript.done', 'audio output'],
    ['response.shell_call_command.done', 'shell-command event'],
    ['response.mcp_call_arguments.delta', 'MCP event'],
    ['response.mcp_call_arguments.done', 'MCP event'],
    ['response.mcp_call.completed', 'MCP event'],
    ['response.mcp_call.failed', 'MCP event'],
    ['response.mcp_call.in_progress', 'MCP event'],
    ['response.mcp_list_tools.failed', 'MCP event'],
    ['response.shell_call_command.added', 'shell-command event'],
    ['response.shell_call_command.delta', 'shell-command event'],
]);
const PROVIDER_STATUS_MESSAGES = new Map([
    [400, 'The provider rejected a request parameter.'],
    [401, 'OpenAI rejected the subscription credentials. Reconnect the selected ChatGPT account and sign in again.'],
    [403, 'The subscription account, permission, or route is not available.'],
    [404, 'The requested provider resource is unavailable.'],
    [408, 'The provider request exceeded its time limit.'],
    [413, 'The provider request is too large.'],
    [429, 'OpenAI has limited requests. Check plan usage and wait before sending again.'],
    [500, 'The provider could not complete the request.'],
    [502, 'The provider did not complete a valid Responses result.'],
    [503, 'The subscription route is temporarily unavailable.'],
    [504, 'The provider request exceeded its time limit.'],
]);
const SUBSCRIPTION_PROVIDER_ERRORS = new Map([
    ['unsupported_parameter', { status: 400, message: 'Remove the unsupported request option.' }],
    ['invalid_transport', { status: 400, message: 'Check the transport selected for this profile.' }],
    ['outcome_unknown', { status: 502, message: 'Check the outstanding turn before resending.' }],
    ['deadline_exceeded', { status: 504, message: 'The request timed out. Check the turn before retrying.' }],
    ['cancelled', { status: 499, message: 'The request was cancelled.' }],
    ['missing_terminal', { status: 502, message: 'No final response arrived. Check the turn before retrying.' }],
    ['invalid_api_key', { status: 401, message: PROVIDER_STATUS_MESSAGES.get(401) }],
    ['server_error', { status: 500, message: 'OpenAI reported a server error. Check the turn outcome before trying again.' }],
    ['invalid_prompt', { status: 400, message: 'OpenAI rejected the prompt. Check its format and the selected model.' }],
    ['data_residency_mismatch', { status: 403, message: 'The request conflicts with the account’s data residency requirements. Check the configured region.' }],
    ['bio_policy', { status: 400, message: 'OpenAI declined the request under its biological safety policy.' }],
    ['misalignment_policy_violation', { status: 400, message: 'OpenAI stopped the response because of a safety policy violation. No partial action was accepted.' }],
    ['vector_store_timeout', { status: 504, message: 'OpenAI timed out accessing the vector store. Check its availability before retrying.' }],
    ['invalid_image', { status: 400, message: 'OpenAI rejected an image. Verify that the original image opens correctly.' }],
    ['invalid_image_format', { status: 400, message: 'OpenAI could not recognize the image format. Check the encoding and file type.' }],
    ['invalid_base64_image', { status: 400, message: 'The inline image has invalid Base64 data. Reattach the original image.' }],
    ['invalid_image_url', { status: 400, message: 'The image URL is invalid. Check the supplied address.' }],
    ['image_too_large', { status: 400, message: 'The image exceeds the model’s size limit. Reduce its dimensions.' }],
    ['image_too_small', { status: 400, message: 'The image is too small. Supply a higher-resolution original.' }],
    ['image_parse_error', { status: 400, message: 'OpenAI could not decode the image. Re-export it in a supported format.' }],
    ['image_content_policy_violation', { status: 400, message: 'OpenAI declined the image under its content policy.' }],
    ['invalid_image_mode', { status: 400, message: 'The image uses an unsupported color mode. Convert it to a supported mode.' }],
    ['image_file_too_large', { status: 400, message: 'The image file exceeds the upload limit. Reduce its file size.' }],
    ['unsupported_image_media_type', { status: 400, message: 'OpenAI does not accept this image media type. Check the format and MIME type.' }],
    ['empty_image_file', { status: 400, message: 'The supplied image file is empty. Reattach a complete image.' }],
    ['failed_to_download_image', { status: 400, message: 'OpenAI could not retrieve the image. Check its availability and access permissions.' }],
    ['image_file_not_found', { status: 400, message: 'OpenAI could not find the referenced image file. Verify the file reference.' }],
    ['rate_limit_exceeded', { status: 429, message: PROVIDER_STATUS_MESSAGES.get(429) }],
    ['insufficient_quota', { status: 429, message: 'OpenAI reported insufficient quota. Check the account and usage limits.' }],
    ['context_length_exceeded', { status: 400, message: 'The request exceeded the model context. Shorten the input.' }],
    ['previous_response_not_found', { status: 400, message: 'The predecessor is unavailable on this connection. Use the full conversation history.' }],
    ['websocket_connection_limit_reached', { status: 400, message: 'Start a new WebSocket session with complete input.' }],
    ['response_cancelled', { status: 499, message: 'OpenAI cancelled generation. Partial output was discarded.' }],
    ['response_incomplete', { status: 502, message: 'OpenAI returned an incomplete response. Partial output was discarded.' }],
    ['response_refused', { status: 422, message: 'OpenAI declined the request. Check the input before retrying.' }],
    ['subscription_sharing_user_not_eligible', { status: 403, message: 'ChatGPT plan use is unavailable for the selected account, workspace, or policy.' }],
    ['subscription_sharing_usage_limit_exceeded', { status: 429, message: 'ChatGPT plan usage is limited. Pause new requests that use this plan and check ChatGPT usage.' }],
    ['subscription_sharing_usage_unavailable', { status: 503, message: 'ChatGPT usage availability could not be checked. Retry later with bounded backoff.' }],
    ['subscription_sharing_unsupported_capability', { status: 400, message: 'The provider does not support this request capability. Correct the identified parameter before retrying.' }],
    ['subscription_sharing_route_not_supported', { status: 403, message: 'The provider does not support this request method or endpoint.' }],
    ['subscription_sharing_invalid_user', { status: 401, message: 'The connected ChatGPT account could not be validated. Check the account and credential state.' }],
    ['chatpass_v2_scope_not_authorized', { status: 403, message: 'The authorized account context does not permit this operation. Check the client and permission configuration.' }],
    ['chatpass_v2_invalid_authorization_context', { status: 403, message: 'The authorized account context does not permit this operation. Check the client and permission configuration.' }],
    ['subscription_sharing_user_unavailable', { status: 503, message: 'ChatGPT account or workspace information is temporarily unavailable. Retry later with bounded backoff.' }],
]);

class LocalResponsesBridgeError extends Error {
    constructor(message, status = 400, { code, param, stage, causeCode, field } = {}) {
        super(message);
        this.status = status;
        if (typeof code === 'string') this.code = code;
        if (typeof param === 'string') this.param = param;
        if (RESPONSE_DIAGNOSTIC_STAGES.has(stage)) this.stage = stage;
        if (RESPONSE_DIAGNOSTIC_CAUSES.has(causeCode)) this.causeCode = causeCode;
        if (typeof field === 'string' && RESPONSE_DIAGNOSTIC_FIELD_PATTERN.test(field)) this.field = field;
    }
}

function bridgeRequire(condition, message, status = 400, field) {
    if (condition) return;
    if (field) invalidResponseField(field, message.replace(/\.$/, ''));
    throw new LocalResponsesBridgeError(message, status);
}

function invalidResponseField(field, message) {
    throw new LocalResponsesBridgeError(`${message} at ${field}.`, 502,
        { code: 'responses_protocol_error', stage: 'response_output', causeCode: 'invalid_shape', field });
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isResponsesSidebandEvent(event) {
    return isRecord(event) && RESPONSES_SIDEBAND_EVENTS.has(event.type) && event.stream_id === undefined;
}

function safeResponseDiagnostic(error, fallbackStage = 'listener') {
    const stage = RESPONSE_DIAGNOSTIC_STAGES.has(error?.stage) ? error.stage
        : RESPONSE_DIAGNOSTIC_STAGES.has(fallbackStage) ? fallbackStage : 'listener';
    const code = typeof error?.code === 'string'
        && (INTERNAL_CONNECTOR_ERROR_CODES.has(error.code) || SUBSCRIPTION_PROVIDER_ERRORS.has(error.code))
        ? error.code : 'connector_error';
    const cause = RESPONSE_DIAGNOSTIC_CAUSES.has(error?.causeCode) ? error.causeCode : 'unexpected_failure';
    const field = typeof error?.field === 'string' && RESPONSE_DIAGNOSTIC_FIELD_PATTERN.test(error.field)
        ? error.field : undefined;
    return { stage, code, cause, ...(field ? { field } : {}) };
}

function safeProviderError(payload, status = 502) {
    const root = isRecord(payload) ? payload : {};
    const error = isRecord(root.error) ? root.error : root;
    const code = typeof error.code === 'string' && SUBSCRIPTION_PROVIDER_ERRORS.has(error.code)
        ? error.code : undefined;
    const known = code ? SUBSCRIPTION_PROVIDER_ERRORS.get(code) : undefined;
    const explicitStatus = arguments.length > 1
        || Number.isInteger(error.status) || Number.isInteger(root.status);
    const requestedStatus = Number.isInteger(error.status) ? error.status
        : Number.isInteger(root.status) ? root.status : status;
    const normalizedStatus = explicitStatus && Number.isInteger(requestedStatus)
        && requestedStatus >= 400 && requestedStatus <= 599
        ? requestedStatus : (!explicitStatus && known ? known.status : 502);
    const message = known && known.status === normalizedStatus
        ? known.message
        : PROVIDER_STATUS_MESSAGES.get(normalizedStatus) || PROVIDER_STATUS_MESSAGES.get(502);
    const param = typeof error.param === 'string' && error.param.length <= 128
        && (error.param === 'X-STCS-Transport' || BRIDGE_IGNORED_NATIVE_FIELDS.has(error.param) || PROVIDER_ERROR_PARAM_PATTERN.test(error.param))
        ? error.param : undefined;
    return {
        status: normalizedStatus,
        ...(code ? { code } : {}),
        ...(param ? { param } : {}),
        message,
    };
}
function responseToolKey(namespace, name) {
    return `${namespace ?? ''}\u0000${name}`;
}

function validateFunctionDefinition(tool, namespace, definitions) {
    bridgeRequire(isRecord(tool) && tool.type === 'function'
        && BRIDGE_TOOL_NAME_PATTERN.test(tool.name || '')
        && !Object.keys(tool).some(key => !['type', 'name', 'description', 'parameters', 'strict'].includes(key))
        && (tool.parameters === undefined || isRecord(tool.parameters))
        && (tool.description === undefined || (typeof tool.description === 'string' && Buffer.byteLength(tool.description) <= 4096))
        && (tool.strict === undefined || typeof tool.strict === 'boolean'),
    'The Responses request contains an invalid function tool.');
    const key = responseToolKey(namespace, tool.name);
    bridgeRequire(!definitions.has(key), 'The Responses request contains duplicate tool names.');
    definitions.set(key, { type: 'function', namespace, name: tool.name });
    return {
        type: 'function',
        name: tool.name,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
        strict: tool.strict ?? false,
    };
}

function validateCustomDefinition(tool, namespace, definitions) {
    bridgeRequire(isRecord(tool) && tool.type === 'custom'
        && BRIDGE_TOOL_NAME_PATTERN.test(tool.name || '')
        && !Object.keys(tool).some(key => !['type', 'name', 'description', 'format'].includes(key))
        && (tool.description === undefined || (typeof tool.description === 'string' && Buffer.byteLength(tool.description) <= 4096)),
    'The Responses request contains an invalid custom tool.');
    let format;
    if (tool.format !== undefined) {
        bridgeRequire(isRecord(tool.format), 'The Responses request contains an invalid custom tool format.');
        if (tool.format.type === 'text') {
            bridgeRequire(Object.keys(tool.format).every(key => key === 'type'),
                'The Responses request contains an invalid custom tool format.');
            format = { type: 'text' };
        } else {
            const grammar = tool.format;
            bridgeRequire(grammar.type === 'grammar'
                && Object.keys(grammar).every(key => ['type', 'syntax', 'definition'].includes(key))
                && ['lark', 'regex'].includes(grammar.syntax)
                && typeof grammar.definition === 'string' && Buffer.byteLength(grammar.definition) <= 65536,
            'The Responses request contains an invalid custom tool grammar.');
            format = { type: 'grammar', syntax: grammar.syntax, definition: grammar.definition };
        }
    }
    const key = responseToolKey(namespace, tool.name);
    bridgeRequire(!definitions.has(key), 'The Responses request contains duplicate tool names.');
    definitions.set(key, { type: 'custom', namespace, name: tool.name });
    return {
        type: 'custom',
        name: tool.name,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        ...(format ? { format } : {}),
    };
}

function validateWebSearchTool(tool) {
    bridgeRequire(isRecord(tool) && ['web_search', 'web_search_preview', 'web_search_preview_2025_03_11'].includes(tool.type)
        && Object.keys(tool).every(key => ['type', 'external_web_access', 'filters', 'search_context_size',
            'user_location', 'search_content_types', 'image_settings'].includes(key)),
    'The Responses request contains an unsupported web search option.');
    const result = { type: tool.type };
    if (tool.external_web_access !== undefined) {
        bridgeRequire(tool.type === 'web_search' && typeof tool.external_web_access === 'boolean',
            'The Responses request contains an unsupported web search option.');
        result.external_web_access = tool.external_web_access;
    }
    if (tool.filters !== undefined) {
        const filters = tool.filters;
        bridgeRequire(tool.type === 'web_search' && isRecord(filters)
            && Object.keys(filters).every(key => ['allowed_domains', 'blocked_domains'].includes(key)),
        'The Responses request contains an unsupported web search filter.');
        const clean = {};
        for (const key of ['allowed_domains', 'blocked_domains']) {
            if (filters[key] === undefined) continue;
            bridgeRequire(Array.isArray(filters[key]) && filters[key].length <= 100
                && filters[key].every(domain => typeof domain === 'string' && domain.length <= 253
                    && /^[A-Za-z0-9.-]+$/.test(domain)),
            'The Responses request contains an invalid web search domain filter.');
            clean[key] = filters[key];
        }
        result.filters = clean;
    }
    if (tool.search_context_size !== undefined) {
        bridgeRequire(['low', 'medium', 'high'].includes(tool.search_context_size),
            'The Responses request contains an invalid web search context size.');
        result.search_context_size = tool.search_context_size;
    }
    if (tool.search_content_types !== undefined) {
        bridgeRequire(tool.type === 'web_search' && Array.isArray(tool.search_content_types)
            && tool.search_content_types.length > 0 && tool.search_content_types.length <= 2
            && tool.search_content_types.every(value => ['text', 'image'].includes(value)),
        'The Responses request contains unsupported web search content types.');
        result.search_content_types = [...new Set(tool.search_content_types)];
    }
    if (tool.image_settings !== undefined) {
        bridgeRequire(tool.type === 'web_search' && isRecord(tool.image_settings)
            && Object.keys(tool.image_settings).every(key => ['caption', 'max_results'].includes(key))
            && (tool.image_settings.caption === undefined || typeof tool.image_settings.caption === 'boolean')
            && (tool.image_settings.max_results === undefined || (Number.isSafeInteger(tool.image_settings.max_results)
                && tool.image_settings.max_results >= 1 && tool.image_settings.max_results <= 100)),
        'The Responses request contains invalid web search image settings.');
        result.image_settings = { ...tool.image_settings };
    }
    if (tool.user_location !== undefined) {
        const location = tool.user_location;
        bridgeRequire(isRecord(location) && location.type === 'approximate'
            && Object.keys(location).every(key => ['type', 'city', 'country', 'region', 'timezone'].includes(key))
            && ['city', 'country', 'region', 'timezone'].every(key => location[key] === undefined
                || (typeof location[key] === 'string' && location[key].length <= 128)),
        'The Responses request contains an invalid web search location.');
        result.user_location = { ...location };
    }
    return result;
}

function validateResponseTools(tools, mode) {
    bridgeRequire(Array.isArray(tools) && tools.length <= 128,
        'The Responses request contains unsupported tools.');
    const definitions = new Map();
    const providerTools = [];
    let reservedNamespace;
    let webSearchEnabled = false;
    for (const tool of tools) {
        bridgeRequire(isRecord(tool), 'The Responses request contains unsupported tools.');
        if (tool.type === 'web_search' || tool.type === 'web_search_preview' || tool.type === 'web_search_preview_2025_03_11') {
            providerTools.push(validateWebSearchTool(tool));
            webSearchEnabled = true;
            continue;
        }
        if (tool.type === 'namespace') {
            bridgeRequire(mode === 'advanced' && BRIDGE_NAMESPACE_PATTERN.test(tool.name || '')
                && tool.name !== LOCAL_BRIDGE_NAMESPACE
                && Object.keys(tool).every(key => ['type', 'name', 'description', 'tools'].includes(key))
                && (tool.description === undefined || (typeof tool.description === 'string' && Buffer.byteLength(tool.description) <= 4096))
                && Array.isArray(tool.tools) && tool.tools.length > 0 && tool.tools.length <= 128,
            'The Responses request contains an unsupported namespace.');
            const nested = tool.tools.map(item => {
                if (item?.type === 'function') return validateFunctionDefinition(item, tool.name, definitions);
                if (item?.type === 'custom') return validateCustomDefinition(item, tool.name, definitions);
                throw new LocalResponsesBridgeError('The namespace contains an unsupported tool type.');
            });
            providerTools.push({
                type: 'namespace',
                name: tool.name,
                ...(tool.description !== undefined ? { description: tool.description } : {}),
                tools: nested,
            });
            continue;
        }
        if (tool.type === 'function' || tool.type === 'custom') {
            bridgeRequire(tool.type !== 'custom' || mode === 'advanced',
                'Custom tools require advanced Responses mode.');
            if (!reservedNamespace) {
                reservedNamespace = { type: 'namespace', name: LOCAL_BRIDGE_NAMESPACE,
                    description: 'Tools provided by this MultiHog task.', tools: [] };
                providerTools.push(reservedNamespace);
            }
            reservedNamespace.tools.push(tool.type === 'function'
                ? validateFunctionDefinition(tool, LOCAL_BRIDGE_NAMESPACE, definitions)
                : validateCustomDefinition(tool, LOCAL_BRIDGE_NAMESPACE, definitions));
            continue;
        }
        throw new LocalResponsesBridgeError('The Responses request contains an unsupported tool type.');
    }
    return {
        definitions,
        providerTools,
        hasCallTools: [...definitions.values()].length > 0,
        webSearchEnabled,
    };
}
function validateResponseFormat(text) {
    if (text === undefined) return undefined;
    bridgeRequire(isRecord(text) && !Object.keys(text).some(key => !['format', 'verbosity'].includes(key))
        && (text.format === undefined || isRecord(text.format))
        && (text.verbosity === undefined || ['low', 'medium', 'high'].includes(text.verbosity)),
    'The Responses request contains an unsupported output format.');
    if (text.format === undefined) {
        return text.verbosity === undefined ? undefined : { verbosity: text.verbosity };
    }
    const format = text.format;
    if (format.type === 'text') {
        bridgeRequire(Object.keys(format).every(key => key === 'type'),
            'The Responses request contains an unsupported output format.');
        return { format: { type: 'text' }, ...(text.verbosity ? { verbosity: text.verbosity } : {}) };
    }
    if (format.type === 'json_object') {
        bridgeRequire(Object.keys(format).every(key => key === 'type'),
            'The Responses request contains an unsupported output format.');
        return { format: { type: 'json_object' }, ...(text.verbosity ? { verbosity: text.verbosity } : {}) };
    }
    bridgeRequire(format.type === 'json_schema'
        && Object.keys(format).every(key => ['type', 'name', 'description', 'strict', 'schema'].includes(key))
        && BRIDGE_TOOL_NAME_PATTERN.test(format.name || '')
        && isRecord(format.schema)
        && (format.strict === undefined || typeof format.strict === 'boolean')
        && (format.description === undefined || (typeof format.description === 'string' && format.description.length <= 4096))
        && Buffer.byteLength(JSON.stringify(format.schema)) <= 65536,
    'The Responses request contains an unsupported output format.');
    return {
        format: {
            type: 'json_schema',
            name: format.name,
            ...(format.description !== undefined ? { description: format.description } : {}),
            ...(format.strict !== undefined ? { strict: format.strict } : {}),
            schema: format.schema,
        },
        ...(text.verbosity ? { verbosity: text.verbosity } : {}),
    };
}

function validateOutputValue(value) {
    if (typeof value === 'string') {
        bridgeRequire(Buffer.byteLength(value) <= 1024 * 1024, 'The Responses request contains an oversized tool result.', 413);
        return value;
    }
    bridgeRequire(Array.isArray(value) && value.length > 0 && value.length <= 256,
        'The Responses request contains an invalid tool result.');
    const parts = value.map(part => {
        bridgeRequire(isRecord(part) && Object.keys(part).every(key => ['type', 'text', 'image_url', 'file_url', 'file_id'].includes(key)),
            'The Responses request contains an invalid tool result.');
        if (part.type === 'input_text') {
            bridgeRequire(typeof part.text === 'string', 'The Responses request contains an invalid tool result.');
            return { type: 'input_text', text: part.text };
        }
        if (part.type === 'input_image') {
            bridgeRequire(typeof part.image_url === 'string' && part.image_url.length <= 4 * 1024 * 1024
                && /^https:\/\/[^\s]+$/i.test(part.image_url),
            'The Responses request contains an invalid tool result.');
            return { type: 'input_image', image_url: part.image_url };
        }
        bridgeRequire(part.type === 'input_file'
            && ((typeof part.file_url === 'string' && part.file_url.length <= 8192 && /^https:\/\/[^\s]+$/i.test(part.file_url))
                || (typeof part.file_id === 'string' && /^file-[A-Za-z0-9_-]{1,250}$/.test(part.file_id))),
        'The Responses request contains an invalid tool result.');
        return part.file_url ? { type: 'input_file', file_url: part.file_url } : { type: 'input_file', file_id: part.file_id };
    });
    bridgeRequire(Buffer.byteLength(JSON.stringify(parts)) <= 4 * 1024 * 1024,
        'The Responses request contains an oversized tool result.', 413);
    return parts;
}

function validateToolCallIdentity(call, { allowNativeFallback = false } = {}) {
    bridgeRequire(isRecord(call) && ['function_call', 'custom_tool_call'].includes(call.type)
        && typeof call.call_id === 'string'
        && (/^call_[A-Za-z0-9_-]{1,252}$/.test(call.call_id)
            || (allowNativeFallback && call.type === 'function_call' && /^call-[0-4]-0$/.test(call.call_id)))
        && ((typeof call.id === 'string' && call.id !== call.call_id
            && (call.type === 'custom_tool_call' ? /^[A-Za-z0-9_-]{1,256}$/ : /^fc_[A-Za-z0-9_-]{1,252}$/).test(call.id))
            || call.id === undefined)
        && BRIDGE_TOOL_NAME_PATTERN.test(call.name || '')
        && (call.namespace === undefined || BRIDGE_NAMESPACE_PATTERN.test(call.namespace)),
    'The Responses request contains an invalid prior tool call.');
    if (call.type === 'function_call') {
        bridgeRequire(typeof call.arguments === 'string' && Buffer.byteLength(call.arguments) <= 65536,
            'The Responses request contains an invalid prior function call.');
        try { bridgeRequire(isRecord(JSON.parse(call.arguments)), 'The Responses request contains an invalid prior function call.'); } catch (error) {
            if (error instanceof LocalResponsesBridgeError) throw error;
            throw new LocalResponsesBridgeError('The Responses request contains an invalid prior function call.');
        }
        return {
            type: 'function_call', ...(call.id ? { id: call.id } : {}), call_id: call.call_id,
            ...(call.namespace ? { namespace: call.namespace } : {}),
            name: call.name, arguments: call.arguments,
        };
    }
    bridgeRequire(typeof call.input === 'string' && Buffer.byteLength(call.input) <= 1024 * 1024,
        'The Responses request contains an invalid prior custom tool call.');
    return {
        type: 'custom_tool_call', id: call.id, call_id: call.call_id,
        ...(call.namespace ? { namespace: call.namespace } : {}),
        name: call.name, input: call.input,
    };
}
function validateAdvancedToolOutputs(outputs, trustedToolCalls) {
    bridgeRequire(Array.isArray(outputs) && outputs.length <= 128
        && Array.isArray(trustedToolCalls) && trustedToolCalls.length <= 128,
    'The Responses request contains invalid incremental tool output.');
    const trusted = new Map();
    for (const candidate of trustedToolCalls) {
        const call = validateToolCallIdentity(candidate);
        bridgeRequire(!trusted.has(call.call_id), 'The Responses request contains duplicate prior tool calls.');
        trusted.set(call.call_id, call);
    }
    const used = new Set();
    return outputs.map(output => {
        bridgeRequire(isRecord(output) && ['function_call_output', 'custom_tool_call_output'].includes(output.type)
            && typeof output.call_id === 'string' && /^call_[A-Za-z0-9_-]{1,252}$/.test(output.call_id)
            && Object.keys(output).every(key => ['type', 'call_id', 'output'].includes(key))
            && !used.has(output.call_id),
        'The Responses request contains invalid incremental tool output.');
        const call = trusted.get(output.call_id);
        bridgeRequire(call && ((output.type === 'function_call_output' && call.type === 'function_call')
            || (output.type === 'custom_tool_call_output' && call.type === 'custom_tool_call')),
        'The Responses request contains an unmatched incremental tool output.');
        used.add(output.call_id);
        if (output.type === 'custom_tool_call_output') {
            bridgeRequire(typeof output.output === 'string' && Buffer.byteLength(output.output) <= 1024 * 1024,
                'The Responses request contains an invalid custom tool result.');
            return { type: output.type, call_id: output.call_id, output: output.output };
        }
        return { type: output.type, call_id: output.call_id, output: validateOutputValue(output.output) };
    });
}

function validateInputImage(part) {
    bridgeRequire(isRecord(part) && part.type === 'input_image'
        && Object.keys(part).every(key => ['type', 'image_url', 'detail'].includes(key))
        && typeof part.image_url === 'string' && part.image_url.length <= 4 * 1024 * 1024
        && (/^https:\/\/[^\s]+$/i.test(part.image_url)
            || /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(part.image_url))
        && (part.detail === undefined || ['auto', 'low', 'high'].includes(part.detail)),
    'The Responses request contains an invalid image input.');
    return { type: 'input_image', image_url: part.image_url, ...(part.detail ? { detail: part.detail } : {}) };
}

function validateInputFile(part) {
    bridgeRequire(isRecord(part) && part.type === 'input_file'
        && Object.keys(part).every(key => ['type', 'file_id', 'file_url', 'file_data', 'filename'].includes(key)),
    'The Responses request contains an invalid file input.');
    const sourceCount = ['file_id', 'file_url', 'file_data'].filter(key => part[key] !== undefined).length;
    bridgeRequire(sourceCount === 1, 'The Responses request contains an invalid file input.');
    if (part.file_id !== undefined) {
        bridgeRequire(typeof part.file_id === 'string' && /^file-[A-Za-z0-9_-]{1,250}$/.test(part.file_id),
            'The Responses request contains an invalid file input.');
        return { type: 'input_file', file_id: part.file_id };
    }
    if (part.file_url !== undefined) {
        bridgeRequire(typeof part.file_url === 'string' && part.file_url.length <= 8192 && /^https:\/\/[^\s]+$/i.test(part.file_url),
            'The Responses request contains an invalid file input.');
        return { type: 'input_file', file_url: part.file_url };
    }
    bridgeRequire(typeof part.file_data === 'string' && part.file_data.length <= 4 * 1024 * 1024
        && /^[A-Za-z0-9+/]*={0,2}$/.test(part.file_data)
        && typeof part.filename === 'string' && part.filename.length > 0 && part.filename.length <= 255
        && !/[\\/\0]/.test(part.filename),
    'The Responses request contains an invalid file input.');
    return { type: 'input_file', file_data: part.file_data, filename: part.filename };
}

function validateAdditionalTools(entry, definitions) {
    const additionalNamespace = '__additional_tools__';
    bridgeRequire(isRecord(entry) && entry.type === 'additional_tools' && Array.isArray(entry.tools)
        && entry.tools.length > 0 && entry.tools.length <= 128
        && Object.keys(entry).every(key => ['type', 'id', 'role', 'tools'].includes(key))
        && (entry.id === undefined || (typeof entry.id === 'string' && BRIDGE_ITEM_ID_PATTERN.test(entry.id)))
        && ['unknown', 'user', 'assistant', 'system', 'critic', 'discriminator', 'developer', 'tool'].includes(entry.role),
    'The Responses request contains invalid additional tools.');
    const validated = entry.tools.map(tool => {
        bridgeRequire(isRecord(tool), 'The Responses request contains invalid additional tools.');
        if (tool.type === 'namespace') {
            bridgeRequire(BRIDGE_NAMESPACE_PATTERN.test(tool.name || '') && tool.name !== LOCAL_BRIDGE_NAMESPACE
                && Object.keys(tool).every(key => ['type', 'name', 'description', 'tools'].includes(key))
                && Array.isArray(tool.tools) && tool.tools.length > 0 && tool.tools.length <= 128,
            'The Responses request contains invalid additional tools.');
            const nested = tool.tools.map(item => {
                if (item?.type === 'function') return validateFunctionDefinition(item, tool.name, definitions);
                if (item?.type === 'custom') return validateCustomDefinition(item, tool.name, definitions);
                throw new LocalResponsesBridgeError('The Responses request contains an unsupported additional tool.');
            });
            return { type: 'namespace', name: tool.name,
                ...(tool.description !== undefined ? { description: tool.description } : {}), tools: nested };
        }
        if (tool.type === 'function') return validateFunctionDefinition(tool, additionalNamespace, definitions);
        if (tool.type === 'custom') return validateCustomDefinition(tool, additionalNamespace, definitions);
        throw new LocalResponsesBridgeError('The Responses request contains an unsupported additional tool.');
    });
    return { type: 'additional_tools', ...(entry.id ? { id: entry.id } : {}), role: entry.role, tools: validated };
}
function validateResponseInput(input, definitions, { mode, trustedToolCalls = [] } = {}) {
    bridgeRequire(Array.isArray(input) && input.length > 0 && input.length <= 4096,
        'The Responses request has no supported conversation history.');
    const trusted = new Map();
    if (mode === 'advanced' && trustedToolCalls.length) {
        for (const candidate of trustedToolCalls) {
            const call = validateToolCallIdentity(candidate);
            bridgeRequire(!trusted.has(call.call_id), 'The Responses request contains duplicate prior tool calls.');
            trusted.set(call.call_id, call);
        }
    }
    const pendingCalls = new Map();
    const seenCallIds = new Set(trusted.keys());
    const priorIdentifiers = new Set(trusted.keys());
    for (const call of trusted.values()) if (call.id !== undefined) priorIdentifiers.add(call.id);
    const normalizedInput = [];
    for (let index = 0; index < input.length; index++) {
        const entry = input[index];
        bridgeRequire(isRecord(entry), 'The Responses request contains unsupported conversation state.');
        if (entry.type === 'additional_tools') {
            bridgeRequire(mode === 'advanced', 'Additional tools require advanced Responses mode.');
            const tools = validateAdditionalTools(entry, definitions);
            if (tools.id) priorIdentifiers.add(tools.id);
            normalizedInput.push(tools);
            continue;
        }
        if (entry.type === 'function_call' || entry.type === 'custom_tool_call') {
            const call = validateToolCallIdentity(entry, { allowNativeFallback: true });
            const namespace = call.namespace ?? (definitions.has(responseToolKey(LOCAL_BRIDGE_NAMESPACE, call.name)) ? LOCAL_BRIDGE_NAMESPACE : '__additional_tools__');
            const definition = definitions.get(responseToolKey(namespace, call.name));
            bridgeRequire(definition && definition.type === (call.type === 'function_call' ? 'function' : 'custom'),
                'The Responses request refers to a tool that was not offered.');
            bridgeRequire(!seenCallIds.has(call.call_id), 'The Responses request contains a duplicate tool call.');
            seenCallIds.add(call.call_id);
            priorIdentifiers.add(call.call_id);
            if (call.id !== undefined) priorIdentifiers.add(call.id);
            pendingCalls.set(call.call_id, call);
            normalizedInput.push(call);
            continue;
        }
        if (entry.type === 'function_call_output' || entry.type === 'custom_tool_call_output') {
            bridgeRequire(Object.keys(entry).every(key => ['type', 'call_id', 'output'].includes(key))
                && typeof entry.call_id === 'string' && (/^call_[A-Za-z0-9_-]{1,252}$/.test(entry.call_id) || /^call-[0-4]-0$/.test(entry.call_id)),
            'The Responses request contains invalid tool output fields.');
            let call = pendingCalls.get(entry.call_id);
            if (!call && mode === 'advanced' && trusted.has(entry.call_id)) {
                const priorCall = trusted.get(entry.call_id);
                const namespace = priorCall.namespace ?? (definitions.has(responseToolKey(LOCAL_BRIDGE_NAMESPACE, priorCall.name))
                    ? LOCAL_BRIDGE_NAMESPACE : '__additional_tools__');
                const definition = definitions.get(responseToolKey(namespace, priorCall.name));
                bridgeRequire(definition && definition.type === (priorCall.type === 'function_call' ? 'function' : 'custom'),
                    'The Responses request refers to an unoffered prior tool call.');
                const [validatedOutput] = validateAdvancedToolOutputs([entry], [priorCall]);
                trusted.delete(entry.call_id);
                normalizedInput.push(validatedOutput);
                continue;
            }
            bridgeRequire(call && ((entry.type === 'function_call_output' && call.type === 'function_call')
                || (entry.type === 'custom_tool_call_output' && call.type === 'custom_tool_call')),
            'The Responses request contains an unmatched tool result.');
            pendingCalls.delete(entry.call_id);
            if (entry.type === 'custom_tool_call_output') {
                bridgeRequire(typeof entry.output === 'string' && Buffer.byteLength(entry.output) <= 1024 * 1024,
                    'The Responses request contains an invalid custom tool result.');
                normalizedInput.push({ type: entry.type, call_id: entry.call_id, output: entry.output });
            } else {
                normalizedInput.push({ type: entry.type, call_id: entry.call_id, output: validateOutputValue(entry.output) });
            }
            continue;
        }
        if (entry.type === 'reasoning') {
            bridgeRequire(Object.keys(entry).every(key => ['type', 'id', 'summary', 'encrypted_content'].includes(key))
                && typeof entry.encrypted_content === 'string' && entry.encrypted_content.length > 0
                && (entry.summary === undefined || (Array.isArray(entry.summary) && entry.summary.length === 0))
                && (entry.id === undefined || (typeof entry.id === 'string' && BRIDGE_ITEM_ID_PATTERN.test(entry.id))),
            'The Responses request contains unverified continuation state.');
            bridgeRequire(pendingCalls.size === 0,
                'The Responses request contains an incomplete tool round.');
            normalizedInput.push({
                type: 'reasoning',
                ...(entry.id ? { id: entry.id } : {}),
                summary: [],
                encrypted_content: entry.encrypted_content,
            });
            continue;
        }
        bridgeRequire(pendingCalls.size === 0,
            'The Responses request contains an incomplete tool round.');
        bridgeRequire((entry.type === undefined || entry.type === 'message')
            && ['system', 'developer', 'user', 'assistant'].includes(entry.role),
        'The Responses request contains unsupported conversation state.');
        bridgeRequire(Object.keys(entry).every(key => ['type', 'role', 'content', 'id', 'status', 'phase'].includes(key))
            && (entry.status === undefined || ['completed', 'incomplete'].includes(entry.status)),
        'The Responses request contains unsupported message fields.');
        if (entry.id !== undefined) bridgeRequire(typeof entry.id === 'string' && BRIDGE_ITEM_ID_PATTERN.test(entry.id),
            'The Responses request contains an invalid message identifier.');
        bridgeRequire(entry.phase === undefined || (entry.role === 'assistant'
            && (entry.phase === null || ['commentary', 'final_answer'].includes(entry.phase))),
        'Only assistant messages may carry a valid phase.');
        if (entry.id) priorIdentifiers.add(entry.id);
        const role = entry.role === 'system' ? 'developer' : entry.role;
        let content;
        if (typeof entry.content === 'string') {
            content = entry.content;
        } else {
            bridgeRequire(Array.isArray(entry.content) && entry.content.length > 0 && entry.content.length <= 256,
                'The Responses request contains unsupported message content.');
            content = entry.content.map(part => {
                bridgeRequire(isRecord(part), 'The Responses request contains unsupported message content.');
                if (part.type === 'input_text' || part.type === 'output_text') {
                    bridgeRequire(typeof part.text === 'string' && Object.keys(part).every(key => ['type', 'text', 'annotations'].includes(key))
                        && (part.annotations === undefined || (Array.isArray(part.annotations) && part.annotations.every(isRecord))),
                    'The Responses request contains unsupported message content.');
                    bridgeRequire((role === 'assistant' && part.type === 'output_text')
                        || (role !== 'assistant' && part.type === 'input_text'),
                    'The Responses request contains unsupported message content.');
                    return { type: part.type, text: part.text, ...(part.annotations ? { annotations: part.annotations } : {}) };
                }
                bridgeRequire(role === 'user', 'Only user messages may contain image or file inputs.');
                if (part.type === 'input_image') return validateInputImage(part);
                if (part.type === 'input_file') return validateInputFile(part);
                throw new LocalResponsesBridgeError('The Responses request contains unsupported message content.');
            });
        }
        bridgeRequire(Buffer.byteLength(typeof content === 'string' ? content : JSON.stringify(content)) <= 4 * 1024 * 1024,
            'The Responses request contains too much conversation content.', 413);
        normalizedInput.push({
            type: 'message',
            role,
            content,
            ...(entry.status ? { status: entry.status } : {}),
            ...(entry.phase !== undefined ? { phase: entry.phase } : {}),
            ...(entry.id ? { id: entry.id } : {}),
        });
    }
    bridgeRequire(pendingCalls.size === 0, 'The Responses request contains an incomplete tool round.');
    return { input: normalizedInput, priorIdentifiers };
}
function validateToolReference(reference, definitions) {
    bridgeRequire(isRecord(reference) && ['function', 'custom'].includes(reference.type)
        && Object.keys(reference).every(key => ['type', 'name', 'namespace'].includes(key))
        && BRIDGE_TOOL_NAME_PATTERN.test(reference.name || '')
        && (reference.namespace === undefined || BRIDGE_NAMESPACE_PATTERN.test(reference.namespace)),
    'The Responses request contains an invalid tool choice.');
    const namespace = reference.namespace ?? LOCAL_BRIDGE_NAMESPACE;
    const definition = definitions.get(responseToolKey(namespace, reference.name)) ?? definitions.get(responseToolKey('__additional_tools__', reference.name));
    bridgeRequire(definition && definition.type === reference.type,
        'The Responses request selects a tool that was not offered.');
    return { type: reference.type, name: reference.name, ...(reference.namespace ? { namespace: reference.namespace } : {}) };
}

function validateToolChoice(choice, definitions, webSearchEnabled) {
    if (choice === undefined) return undefined;
    if (['auto', 'none', 'required'].includes(choice)) return choice;
    bridgeRequire(isRecord(choice), 'The Responses request contains an unsupported tool choice.');
    if (choice.type === 'web_search') {
        bridgeRequire(webSearchEnabled && Object.keys(choice).every(key => key === 'type'),
            'The Responses request selects a tool that was not offered.');
        return { type: 'web_search' };
    }
    if (choice.type === 'function' || choice.type === 'custom') {
        return validateToolReference(choice, definitions);
    }
    bridgeRequire(choice.type === 'allowed_tools'
        && Object.keys(choice).every(key => ['type', 'mode', 'tools'].includes(key))
        && ['auto', 'required'].includes(choice.mode)
        && Array.isArray(choice.tools) && choice.tools.length > 0 && choice.tools.length <= 128,
    'The Responses request contains an unsupported tool choice.');
    return {
        type: 'allowed_tools',
        mode: choice.mode,
        tools: choice.tools.map(tool => validateToolReference(tool, definitions)),
    };
}

function buildLocalResponsesProviderRequest(request, config, limits, mode = 'compat', { trustedToolCalls = [] } = {}) {
    bridgeRequire(isRecord(request) && ['compat', 'strict', 'advanced'].includes(mode),
        'The local Responses mode is invalid.', 400);
    const unsupportedFields = Object.keys(request).filter(key => BRIDGE_IGNORED_NATIVE_FIELDS.has(key));
    if (mode !== 'compat' && unsupportedFields.length) {
        throw new LocalResponsesBridgeError('The request contains a control unsupported by ChatGPT subscription HTTP.', 400, {
            code: 'unsupported_parameter',
            param: unsupportedFields[0],
        });
    }
    const allowedFields = new Set([
        'model', 'input', 'instructions', 'store', 'stream', 'reasoning', 'text', 'tools', 'tool_choice',
        'parallel_tool_calls', 'include', 'prompt_cache_key', ...BRIDGE_IGNORED_NATIVE_FIELDS,
    ]);
    const unknownField = Object.keys(request).find(key => !allowedFields.has(key));
    if (unknownField) {
        throw new LocalResponsesBridgeError('The request contains an unsupported option.', 400, {
            code: 'unsupported_parameter',
            param: unknownField,
        });
    }
    bridgeRequire(typeof request.model === 'string' && BRIDGE_MODEL_PATTERN.test(request.model),
        'The Responses request has an invalid model.');
    bridgeRequire(request.store === false && typeof request.stream === 'boolean',
        'The Responses request must use the supported stateless transport.');
    bridgeRequire(request.instructions === undefined
        || (typeof request.instructions === 'string' && Buffer.byteLength(request.instructions) <= 256 * 1024),
    'The Responses request contains invalid instructions.');
    const reasoning = request.reasoning;
    bridgeRequire(reasoning === undefined || (isRecord(reasoning)
        && Object.keys(reasoning).every(key => ['effort', 'summary'].includes(key))
        && (reasoning.effort === undefined || BRIDGE_REASONING_EFFORTS.has(reasoning.effort))
        && (reasoning.summary === undefined || ['auto', 'concise', 'detailed'].includes(reasoning.summary))),
    'The Responses request contains unsupported reasoning options.');
    bridgeRequire(request.tools === undefined || Array.isArray(request.tools),
        'The Responses request contains unsupported tools.');
    const { definitions, providerTools, hasCallTools, webSearchEnabled } = validateResponseTools(request.tools || [], mode);
    const { input: validatedInput, priorIdentifiers } = validateResponseInput(request.input, definitions, { mode, trustedToolCalls });
    const localFunctionNames = new Set([...definitions.values()]
        .filter(definition => definition.namespace === LOCAL_BRIDGE_NAMESPACE && definition.type === 'function')
        .map(definition => definition.name));
    const restored = restoreLocalContinuity(validatedInput, {
        config, request, functionNames: localFunctionNames, toolDefinitions: definitions, limits, mode,
    });
    const toolChoice = validateToolChoice(request.tool_choice, definitions, webSearchEnabled);
    bridgeRequire(request.parallel_tool_calls === undefined || typeof request.parallel_tool_calls === 'boolean',
        'The Responses request contains an invalid parallel tool setting.');
    bridgeRequire(request.include === undefined || (Array.isArray(request.include)
        && request.include.length <= 16
        && request.include.every(value => ['web_search_call.action.sources', 'web_search_call.results'].includes(value))),
    'The Responses request contains an unsupported include option.');
    bridgeRequire(request.prompt_cache_key === undefined || (typeof request.prompt_cache_key === 'string'
        && request.prompt_cache_key.length > 0 && request.prompt_cache_key.length <= 128
        && /^[A-Za-z0-9._:-]+$/.test(request.prompt_cache_key)),
    'The Responses request contains an invalid prompt cache key.');
    const text = validateResponseFormat(request.text);
    const providerRequest = {
        model: request.model,
        ...(request.instructions !== undefined ? { instructions: request.instructions } : {}),
        input: restored.input,
        ...(reasoning ? { reasoning: {
            ...(reasoning.effort !== undefined ? { effort: reasoning.effort } : {}),
            ...(reasoning.summary !== undefined ? { summary: reasoning.summary } : {}),
        } } : {}),
        store: false,
        stream: true,
        ...(text ? { text } : {}),
        ...(providerTools.length ? { tools: providerTools } : {}),
        ...(toolChoice ? { tool_choice: toolChoice } : {}),
        ...(request.parallel_tool_calls !== undefined ? { parallel_tool_calls: request.parallel_tool_calls } : {}),
        ...(request.include?.length ? { include: [...new Set(request.include)] } : {}),
        ...(request.prompt_cache_key !== undefined ? { prompt_cache_key: request.prompt_cache_key } : {}),
        ...(hasCallTools && localFunctionNames.size ? {
            include: [...new Set([...(request.include || []), 'reasoning.encrypted_content'])],
        } : {}),
    };
    bridgeRequire(Buffer.byteLength(JSON.stringify(providerRequest)) <= 16 * 1024 * 1024,
        'The Responses request is too large.', 413);
    return {
        providerRequest,
        functionNames: localFunctionNames,
        toolDefinitions: definitions,
        priorIdentifiers,
        unsupportedFields,
        mode,
        trustedToolCalls,
    };
}

function validateCitation(annotation) {
    if (!isRecord(annotation) || typeof annotation.type !== 'string') {
        invalidResponseField('response.output_text.annotations', 'The provider returned an unsupported citation');
    }
    if (annotation.type === 'url_citation') {
        if (!(Object.keys(annotation).every(key => ['type', 'url', 'title', 'start_index', 'end_index'].includes(key))
            && typeof annotation.url === 'string' && /^https?:\/\/[^\s]+$/i.test(annotation.url)
            && typeof annotation.title === 'string' && annotation.title.length <= 1024
            && Number.isSafeInteger(annotation.start_index) && annotation.start_index >= 0
            && Number.isSafeInteger(annotation.end_index) && annotation.end_index >= annotation.start_index)) {
            invalidResponseField('response.output_text.annotations', 'The provider returned an invalid URL citation');
        }
        return { type: 'url_citation', url: annotation.url, title: annotation.title,
            start_index: annotation.start_index, end_index: annotation.end_index };
    }
    if (annotation.type === 'file_citation') {
        if (!(Object.keys(annotation).every(key => ['type', 'file_id', 'filename', 'index'].includes(key))
            && typeof annotation.file_id === 'string' && BRIDGE_ITEM_ID_PATTERN.test(annotation.file_id)
            && typeof annotation.filename === 'string' && annotation.filename.length <= 1024
            && Number.isSafeInteger(annotation.index) && annotation.index >= 0)) {
            invalidResponseField('response.output_text.annotations', 'The provider returned an invalid file citation');
        }
        return { type: 'file_citation', file_id: annotation.file_id, filename: annotation.filename, index: annotation.index };
    }
    if (annotation.type === 'file_path') {
        if (!(Object.keys(annotation).every(key => ['type', 'file_id', 'index'].includes(key))
            && typeof annotation.file_id === 'string' && BRIDGE_ITEM_ID_PATTERN.test(annotation.file_id)
            && Number.isSafeInteger(annotation.index) && annotation.index >= 0)) {
            invalidResponseField('response.output_text.annotations', 'The provider returned an invalid file path citation');
        }
        return { type: 'file_path', file_id: annotation.file_id, index: annotation.index };
    }
    if (annotation.type === 'container_file_citation') {
        if (!(Object.keys(annotation).every(key => ['type', 'container_id', 'file_id', 'filename', 'start_index', 'end_index'].includes(key))
            && typeof annotation.container_id === 'string' && BRIDGE_ITEM_ID_PATTERN.test(annotation.container_id)
            && typeof annotation.file_id === 'string' && BRIDGE_ITEM_ID_PATTERN.test(annotation.file_id)
            && typeof annotation.filename === 'string' && annotation.filename.length <= 1024
            && Number.isSafeInteger(annotation.start_index) && annotation.start_index >= 0
            && Number.isSafeInteger(annotation.end_index) && annotation.end_index >= annotation.start_index)) {
            invalidResponseField('response.output_text.annotations', 'The provider returned an invalid container file citation');
        }
        return { type: 'container_file_citation', container_id: annotation.container_id, file_id: annotation.file_id,
            filename: annotation.filename, start_index: annotation.start_index, end_index: annotation.end_index };
    }
    throw new LocalResponsesBridgeError('The provider returned an unsupported citation type at response.output_text.annotations.', 502,
        { code: 'unsupported_response_capability', stage: 'response_output', causeCode: 'unsupported_capability', field: 'response.output_text.annotations.type' });
}

const validWebUrl = value => typeof value === 'string' && value.length <= 16384 && /^https?:\/\/[^\s]+$/i.test(value);
const validWebText = (value, limit) => value === undefined || (typeof value === 'string' && value.length <= limit);

function validateSearchResult(result) {
    const invalid = 'The provider returned an invalid web search result.';
    bridgeRequire(isRecord(result), invalid, 502, 'response.web_search_call.results');
    if (result.type === 'image_result') {
        const sizes = ['image_height', 'image_width', 'thumbnail_height', 'thumbnail_width'];
        bridgeRequire(Object.keys(result).every(key => ['type', 'caption', 'image_url', 'source_website_url',
            'thumbnail_url', ...sizes].includes(key))
            && (result.caption === null || validWebText(result.caption, 8192))
            && validWebUrl(result.image_url) && validWebUrl(result.source_website_url)
            && (result.thumbnail_url == null || validWebUrl(result.thumbnail_url))
            && sizes.every(key => result[key] === undefined || (Number.isSafeInteger(result[key]) && result[key] > 0)),
        invalid, 502, 'response.web_search_call.results');
    } else {
        bridgeRequire((result.type === undefined || result.type === 'text_result')
            && Object.keys(result).every(key => ['type', 'title', 'url', 'snippet', 'source'].includes(key))
            && (result.url === undefined ? result.type === 'text_result' : validWebUrl(result.url))
            && validWebText(result.title, 1024) && validWebText(result.snippet, 8192) && validWebText(result.source, 4096),
        invalid, 502, 'response.web_search_call.results');
    }
    return { ...result };
}

function validateWebSearchOutput(item) {
    bridgeRequire(isRecord(item) && item.type === 'web_search_call'
        && (item.status === undefined || item.status === 'completed')
        && typeof item.id === 'string' && BRIDGE_ITEM_ID_PATTERN.test(item.id)
        && Object.keys(item).every(key => ['type', 'id', 'status', 'action', 'results'].includes(key))
        && isRecord(item.action) && ['search', 'open_page', 'find_in_page', 'open', 'find'].includes(item.action.type),
    'The provider returned an unsupported web search result.', 502, 'response.web_search_call');
    const action = item.action;
    bridgeRequire(Object.keys(action).every(key => ['type', 'query', 'queries', 'domains', 'url', 'sources', 'pattern'].includes(key))
        && validWebText(action.query, 4096) && validWebText(action.pattern, 4096)
        && (action.url == null || validWebUrl(action.url))
        && (action.type !== 'find_in_page' || (validWebUrl(action.url) && typeof action.pattern === 'string'))
        && (action.sources === undefined || (Array.isArray(action.sources) && action.sources.length <= 1024
            && action.sources.every(source => isRecord(source) && source.type === 'url' && validWebUrl(source.url)
                && Object.keys(source).every(key => key === 'type' || key === 'url'))))
        && (action.queries === undefined || (Array.isArray(action.queries) && action.queries.length <= 32
            && action.queries.every(query => typeof query === 'string' && query.length <= 4096)))
        && (action.domains === undefined || (Array.isArray(action.domains) && action.domains.length <= 100
            && action.domains.every(domain => typeof domain === 'string' && domain.length <= 253 && /^[A-Za-z0-9.-]+$/.test(domain)))),
    'The provider returned an invalid web search action.', 502, 'response.web_search_call.action');
    bridgeRequire(item.results == null || (Array.isArray(item.results) && item.results.length <= 100),
        'The provider returned invalid web search results.', 502, 'response.web_search_call.results');
    return { type: 'web_search_call', id: item.id, status: item.status || 'completed',
        action: { ...action }, ...(item.results ? { results: item.results.map(validateSearchResult) } : {}) };
}

function resolveResponseToolDefinition(item, toolDefinitions) {
    if (!(toolDefinitions instanceof Map)) {
        return toolDefinitions instanceof Set && toolDefinitions.has(item.name)
            ? { type: item.type === 'custom_tool_call' ? 'custom' : 'function', namespace: LOCAL_BRIDGE_NAMESPACE }
            : undefined;
    }
    const namespace = item.namespace ?? (toolDefinitions.has(responseToolKey(LOCAL_BRIDGE_NAMESPACE, item.name))
        ? LOCAL_BRIDGE_NAMESPACE
        : toolDefinitions.has(responseToolKey('__additional_tools__', item.name)) ? '__additional_tools__' : undefined);
    return namespace === undefined ? undefined : toolDefinitions.get(responseToolKey(namespace, item.name));
}

function normalizeCompletedResponse(response, expectedModel, toolDefinitions, limits, priorIdentifiers, { phaseAware = false } = {}) {
    bridgeRequire(isRecord(response) && response.status === 'completed'
        && typeof response.id === 'string' && response.id.length > 0 && response.id.length <= 256
        && Array.isArray(response.output),
    'The provider did not complete the Responses request.', 502, 'response.status');
    const outputIds = new Set();
    let textBytes = 0;
    const reasoningItems = [];
    const output = response.output.map(item => {
        bridgeRequire(isRecord(item) && (item.status === undefined || item.status === 'completed'),
            'The provider returned an incomplete Responses item.', 502, 'response.output.status');
        if (item.type === 'reasoning') {
            bridgeRequire(Buffer.byteLength(JSON.stringify(item)) <= limits.jsonBytes,
                'The provider returned oversized continuation state.', 502, 'response.output.reasoning');
            if (typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0) {
                const encryptedItem = {
                    type: 'reasoning',
                    ...(typeof item.id === 'string' && item.id ? { id: item.id } : {}),
                    ...(item.status === 'completed' ? { status: 'completed' } : {}),
                    summary: [],
                    encrypted_content: item.encrypted_content,
                    ...(typeof item.signature === 'string' && item.signature ? { signature: item.signature } : {}),
                    ...(typeof item.format === 'string' && item.format ? { format: item.format } : {}),
                };
                reasoningItems.push(encryptedItem);
            } else {
                reasoningItems.push(null);
            }
            return null;
        }
        if (item.type === 'message') {
            if (item.role !== 'assistant') {
                invalidResponseField('response.output.message.role', 'Expected an assistant message');
            }
            if (!Array.isArray(item.content) || item.content.length > 256) {
                invalidResponseField('response.output.message.content', 'Expected an array of at most 256 message parts');
            }
            if (item.phase != null && !['commentary', 'final_answer'].includes(item.phase)) {
                invalidResponseField('response.output.message.phase', 'Expected a commentary or final answer phase');
            }
            // Select the fields we use below. Additional metadata is not a new action.
            if (item.phase === 'commentary' && !phaseAware) return null;
            const content = item.content.map(part => {
                bridgeRequire(isRecord(part), 'The provider returned unsupported message content.', 502, 'response.output.message.content');
                if (part.type === 'output_text') {
                    bridgeRequire(typeof part.text === 'string'
                        && (part.annotations === undefined || (Array.isArray(part.annotations) && part.annotations.length <= 128))
                        && (part.logprobs === undefined || (Array.isArray(part.logprobs) && part.logprobs.length <= 4096
                            && Buffer.byteLength(JSON.stringify(part.logprobs)) <= limits.jsonBytes)),
                    'The provider returned unsupported message content.', 502, 'response.output.message.content');
                    textBytes += Buffer.byteLength(part.text);
                    bridgeRequire(textBytes <= limits.textBytes,
                        'The provider response exceeds the supported text size.', 502, 'response.output_text.text');
                    return { type: 'output_text', text: part.text,
                        annotations: (part.annotations || []).map(validateCitation),
                        ...(part.logprobs !== undefined ? { logprobs: part.logprobs } : {}) };
                }
                if (part.type === 'refusal') {
                    bridgeRequire(typeof part.refusal === 'string' && Buffer.byteLength(part.refusal) <= limits.textBytes
                        && Object.keys(part).every(key => key === 'type' || key === 'refusal'),
                    'The provider returned an invalid refusal.', 502, 'response.output.refusal');
                    textBytes += Buffer.byteLength(part.refusal);
                    bridgeRequire(textBytes <= limits.textBytes,
                        'The provider response exceeds the supported text size.', 502, 'response.output_text.text');
                    return { type: 'refusal', refusal: part.refusal };
                }
                invalidResponseField('response.output.message.content.type', 'The provider returned unsupported message content');
            });
            const id = typeof item.id === 'string' && item.id.length <= 256 ? item.id : 'msg_' + randomUUID();
            bridgeRequire(!outputIds.has(id), 'The provider returned a duplicate Responses item.', 502, 'response.output.id');
            outputIds.add(id);
            return { id, type: 'message', role: 'assistant', status: 'completed',
                ...(item.phase !== undefined ? { phase: item.phase } : {}), content };
        }
        if (item.type === 'web_search_call') {
            const search = validateWebSearchOutput(item);
            bridgeRequire(!outputIds.has(search.id), 'The provider returned a duplicate Responses item.', 502, 'response.output.id');
            outputIds.add(search.id);
            return search;
        }
        const isFunction = item.type === 'function_call';
        const isCustom = item.type === 'custom_tool_call';
        if (isPassiveContextOutputType(item.type)) {
            bridgeRequire(Buffer.byteLength(JSON.stringify(item)) <= limits.jsonBytes,
                'The provider returned oversized passive response metadata.', 502, 'response.output');
            return null;
        }
        if (isUnsupportedActionableOutputType(item.type)) {
            unsupportedResponseCapability(`response.output.${item.type}`, item.type);
        }
        bridgeRequire(isFunction || isCustom,
            'The provider returned an unsupported Responses output type.', 502, 'response.output.type');
        const definition = resolveResponseToolDefinition(item, toolDefinitions);
        const namespace = item.namespace ?? (definition?.namespace === '__additional_tools__' ? undefined : definition?.namespace);
        bridgeRequire(definition && definition.type === (isFunction ? 'function' : 'custom')
            && (item.namespace === undefined || BRIDGE_NAMESPACE_PATTERN.test(item.namespace))
            && (isFunction
                ? typeof item.arguments === 'string' && Buffer.byteLength(item.arguments) <= 65536
                : typeof item.input === 'string' && Buffer.byteLength(item.input) <= 1024 * 1024)
            && (item.id === undefined || (typeof item.id === 'string' && BRIDGE_ITEM_ID_PATTERN.test(item.id)))
            && typeof item.call_id === 'string' && /^call_[A-Za-z0-9_-]{1,252}$/.test(item.call_id)
            && item.id !== item.call_id,
        'The provider returned an unsupported tool call.', 502, 'response.output.tool_call');
        bridgeRequire(!outputIds.has(item.id) && !outputIds.has(item.call_id),
            'The provider returned duplicate tool identifiers.', 502, 'response.output.call_id');
        bridgeRequire(!priorIdentifiers.has(item.id) && !priorIdentifiers.has(item.call_id),
            'The provider reused a tool identifier from the request history.', 502, 'response.output.call_id');
        if (isFunction) {
            try {
                bridgeRequire(isRecord(JSON.parse(item.arguments)),
                    'The provider returned invalid function arguments.', 502, 'response.output.function_call.arguments');
            } catch (error) {
                if (error instanceof LocalResponsesBridgeError) throw error;
                invalidResponseField('response.output.function_call.arguments', 'The provider returned invalid function arguments');
            }
        }
        if (item.id !== undefined) outputIds.add(item.id);
        outputIds.add(item.call_id);
        return {
            ...(item.id !== undefined ? { id: item.id } : {}),
            call_id: item.call_id,
            type: item.type,
            ...(namespace && namespace !== LOCAL_BRIDGE_NAMESPACE ? { namespace } : {}),
            name: item.name,
            ...(isFunction ? { arguments: item.arguments } : { input: item.input }),
            status: 'completed',
        };
    }).filter(Boolean);
    bridgeRequire(output.some(item => ['function_call', 'custom_tool_call', 'web_search_call'].includes(item.type))
        || textBytes > 0,
    'The provider returned an empty Responses result.', 502, 'response.output');
    const numberDetail = (value, keys) => {
        if (!isRecord(value)) return undefined;
        const detail = {};
        for (const key of keys) if (Number.isSafeInteger(value[key]) && value[key] >= 0) detail[key] = value[key];
        return Object.keys(detail).length ? detail : undefined;
    };
    const inputTokensDetails = numberDetail(response.usage?.input_tokens_details, ['cached_tokens', 'text_tokens', 'audio_tokens']);
    const outputTokensDetails = numberDetail(response.usage?.output_tokens_details, ['reasoning_tokens', 'text_tokens', 'audio_tokens']);
    const usage = isRecord(response.usage)
        && ['input_tokens', 'output_tokens', 'total_tokens'].every(key => Number.isSafeInteger(response.usage[key]) && response.usage[key] >= 0)
        ? {
            input_tokens: response.usage.input_tokens,
            output_tokens: response.usage.output_tokens,
            total_tokens: response.usage.total_tokens,
            ...(inputTokensDetails ? { input_tokens_details: inputTokensDetails } : {}),
            ...(outputTokensDetails ? { output_tokens_details: outputTokensDetails } : {}),
        }
        : undefined;
    const normalizedResponse = {
        id: response.id,
        object: 'response',
        created_at: Number.isSafeInteger(response.created_at) && response.created_at >= 0
            ? response.created_at : Math.floor(Date.now() / 1000),
        model: expectedModel,
        status: 'completed',
        output,
        ...(usage ? { usage } : {}),
    };
    return {
        response: normalizedResponse,
        reasoningItems: reasoningItems.filter(Boolean),
        hasUnencryptedReasoning: reasoningItems.includes(null),
        assistantText: getResponseText(normalizedResponse),
        calls: getResponseCalls(normalizedResponse),
    };
}
function canonicalJson(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (isRecord(value)) {
        return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function sha256(value) {
    return createHash('sha256').update(value).digest('hex');
}

function instructionDigest(instructions) {
    return sha256(typeof instructions === 'string' ? instructions : '');
}

function continuityScope({ accountId, request, localCredentialDigest }) {
    return {
        accountId,
        localCredentialDigest,
        model: request.model,
        effort: request.reasoning?.effort ?? 'default',
        instructionsDigest: instructionDigest(request.instructions),
    };
}

function continuityBindingDigest(scope) {
    return sha256(canonicalJson(scope));
}

function encodeLocalContinuityItem(envelope, replayKeyBytes, limits) {
    const serialized = JSON.stringify(envelope);
    const encoded = Buffer.from(serialized, 'utf8').toString('base64url');
    const tag = `${LOCAL_BRIDGE_CONTINUITY_PREFIX}${encoded}.${createHmac('sha256', replayKeyBytes)
        .update(`${LOCAL_BRIDGE_CONTINUITY_PREFIX}${encoded}`).digest('base64url')}`;
    const item = {
        id: `rs_${randomUUID().replaceAll('-', '')}`,
        type: 'reasoning',
        status: 'completed',
        summary: [],
        encrypted_content: tag,
    };
    bridgeRequire(Buffer.byteLength(JSON.stringify(item)) <= Math.min(LOCAL_BRIDGE_CONTINUITY_BYTES, limits.jsonBytes),
        'The verified function continuation exceeds its supported size.', 502);
    return item;
}

function decodeLocalContinuityItem(item, replayKeyBytes, limits) {
    const content = item.encrypted_content;
    bridgeRequire(typeof content === 'string' && Buffer.byteLength(content) <= LOCAL_BRIDGE_CONTINUITY_BYTES
        && content.startsWith(LOCAL_BRIDGE_CONTINUITY_PREFIX),
    'The Responses request contains unverified continuation state.');
    const encodedAndSignature = content.slice(LOCAL_BRIDGE_CONTINUITY_PREFIX.length);
    const separator = encodedAndSignature.lastIndexOf('.');
    bridgeRequire(separator > 0, 'The Responses request contains unverified continuation state.');
    const encoded = encodedAndSignature.slice(0, separator);
    const signatureText = encodedAndSignature.slice(separator + 1);
    bridgeRequire(/^[A-Za-z0-9_-]+$/.test(encoded) && /^[A-Za-z0-9_-]{43}$/.test(signatureText),
        'The Responses request contains unverified continuation state.');
    const signedValue = `${LOCAL_BRIDGE_CONTINUITY_PREFIX}${encoded}`;
    const expected = createHmac('sha256', replayKeyBytes).update(signedValue).digest();
    const supplied = Buffer.from(signatureText, 'base64url');
    bridgeRequire(supplied.length === expected.length && timingSafeEqual(supplied, expected),
        'The Responses request contains unverified continuation state.');
    const decodedBytes = Buffer.from(encoded, 'base64url');
    bridgeRequire(decodedBytes.toString('base64url') === encoded
        && decodedBytes.length <= limits.jsonBytes,
    'The Responses request contains unverified continuation state.');
    let envelope;
    try { envelope = JSON.parse(decodedBytes.toString('utf8')); } catch { throw new LocalResponsesBridgeError('The Responses request contains unverified continuation state.'); }
    bridgeRequire(isRecord(envelope) && envelope.version === 1
        && Object.keys(envelope).every(key => ['version', 'scope', 'bindingDigest', 'prefixDigest', 'reasoningItems', 'callCount', 'assistantTextPresent', 'assistantTextDigest', 'callsDigest'].includes(key))
        && isRecord(envelope.scope) && typeof envelope.bindingDigest === 'string'
        && /^[a-f0-9]{64}$/.test(envelope.prefixDigest)
        && Array.isArray(envelope.reasoningItems) && envelope.reasoningItems.length < LOCAL_BRIDGE_CONTINUITY_ITEMS
        && Number.isSafeInteger(envelope.callCount) && envelope.callCount >= 0 && envelope.callCount <= 64
        && typeof envelope.assistantTextPresent === 'boolean'
        && /^[a-f0-9]{64}$/.test(envelope.assistantTextDigest)
        && /^[a-f0-9]{64}$/.test(envelope.callsDigest),
    'The Responses request contains unverified continuation state.');
    bridgeRequire(Object.keys(envelope.scope).length === 5
        && typeof envelope.scope.accountId === 'string'
        && /^[a-f0-9]{64}$/.test(envelope.scope.localCredentialDigest)
        && typeof envelope.scope.model === 'string'
        && (envelope.scope.effort === 'default' || BRIDGE_REASONING_EFFORTS.has(envelope.scope.effort))
        && /^[a-f0-9]{64}$/.test(envelope.scope.instructionsDigest)
        && envelope.bindingDigest === continuityBindingDigest(envelope.scope),
    'The Responses request contains unverified continuation state.');
    for (const reasoning of envelope.reasoningItems) {
        bridgeRequire(isRecord(reasoning) && reasoning.type === 'reasoning'
            && (reasoning.status === undefined || reasoning.status === 'completed')
            && typeof reasoning.encrypted_content === 'string' && reasoning.encrypted_content.length > 0
            && Array.isArray(reasoning.summary) && reasoning.summary.length === 0
            && Object.keys(reasoning).every(key => ['type', 'id', 'status', 'summary', 'encrypted_content', 'signature', 'format'].includes(key)),
        'The Responses request contains unverified continuation state.');
    }
    return envelope;
}

function messageText(message) {
    if (!message || message.type !== 'message' || message.role !== 'assistant') return null;
    if (typeof message.content === 'string') return message.content;
    if (!Array.isArray(message.content)) return null;
    if (!message.content.every(part => part?.type === 'output_text' && typeof part.text === 'string')) return null;
    return message.content.map(part => part.text).join('');
}

function parseSignedTextAction(value) {
    const match = String(value || '').match(/Action\s*:\s*(grep_lore|read_entry|commit)\s*\(([\s\S]*)\)\s*$/i);
    return match ? { name: match[1].toLowerCase(), arguments: match[2].trim() || '{}' } : null;
}
function restoreLocalContinuity(input, { config, request, functionNames, toolDefinitions, limits, mode }) {
    const expanded = [];
    const verifiedCalls = new Set();
    const reasoningIds = new Set();
    let index = 0;
    while (index < input.length) {
        const item = input[index];
        if (item.type !== 'reasoning') {
            expanded.push(item);
            if (item.id && (item.type === 'message' || item.type === 'function_call')) reasoningIds.add(item.id);
            index++;
            continue;
        }
        bridgeRequire(Buffer.isBuffer(config?.replayKeyBytes) && config.replayKeyBytes.length >= 32, 'The Responses request contains unverified continuation state.'); const envelope = decodeLocalContinuityItem(item, config.replayKeyBytes, limits);
        bridgeRequire(envelope.scope.accountId === config.accountId
            && envelope.scope.localCredentialDigest === sha256(config.keyBytes)
            && envelope.scope.model === request.model
            && envelope.scope.effort === (request.reasoning?.effort ?? 'default')
            && envelope.scope.instructionsDigest === instructionDigest(request.instructions),
        'The function continuation belongs to a different native request.');
        bridgeRequire(envelope.prefixDigest === sha256(canonicalJson(expanded)),
            'The function continuation is not in its original request order.');
        bridgeRequire(envelope.reasoningItems.length + 1 <= LOCAL_BRIDGE_CONTINUITY_ITEMS,
            'The function continuation contains too many reasoning items.');

        let cursor = index + 1;
        let actualText;
        const following = [];
        if (envelope.assistantTextPresent) {
            actualText = messageText(input[cursor]);
            bridgeRequire(typeof actualText === 'string' && sha256(actualText) === envelope.assistantTextDigest,
                'The function continuation text no longer matches its signed response.');
            following.push(input[cursor++]);
        } else {
            bridgeRequire(messageText(input[cursor]) === null,
                'The function continuation text no longer matches its signed response.');
        }

        const calls = [];
        if (envelope.callCount > 0) {
            for (let callIndex = 0; callIndex < envelope.callCount; callIndex++) {
                const callItem = input[cursor];
                // The signed calls digest below also distinguishes an absent item ID from a removed ID.
                bridgeRequire(callItem?.type === 'function_call' && (callItem.id === undefined || /^fc_[A-Za-z0-9_-]{1,252}$/.test(callItem.id))
                    && /^call_[A-Za-z0-9_-]{1,252}$/.test(callItem.call_id || '')
                    && functionNames.has(callItem.name) && typeof callItem.arguments === 'string'
                    && Buffer.byteLength(callItem.arguments) <= 65536,
                'The function continuation contains an invalid native call.');
                try { bridgeRequire(isRecord(JSON.parse(callItem.arguments)), 'The function continuation contains an invalid native call.'); } catch (error) {
                    if (error instanceof LocalResponsesBridgeError) throw error;
                    throw new LocalResponsesBridgeError('The function continuation contains an invalid native call.');
                }
                const call = { id: callItem.id, call_id: callItem.call_id, name: callItem.name, arguments: callItem.arguments };
                calls.push(call);
                verifiedCalls.add(callItem);
                following.push(callItem);
                cursor++;
            }
            bridgeRequire(envelope.callsDigest === sha256(canonicalJson(calls)),
                'The function continuation calls no longer match their signed response.');
        } else {
            // Stock Lorebook may turn a tagged text-only Action into its native call-N-0 fallback.
            const fallback = input[cursor];
            const textAction = parseSignedTextAction(actualText);
            bridgeRequire(envelope.assistantTextPresent && textAction && fallback?.type === 'function_call'
                && /^call-[0-4]-0$/.test(fallback.call_id)
                && fallback.name === textAction.name && fallback.arguments === textAction.arguments
                && functionNames.has(fallback.name) && typeof fallback.arguments === 'string'
                && Buffer.byteLength(fallback.arguments) <= 65536,
            'The function continuation is missing its native text-action fallback.');
            try { bridgeRequire(isRecord(JSON.parse(fallback.arguments)), 'The function continuation contains an invalid fallback call.'); } catch (error) {
                if (error instanceof LocalResponsesBridgeError) throw error;
                throw new LocalResponsesBridgeError('The function continuation contains an invalid fallback call.');
            }
            calls.push({ id: fallback.id, call_id: fallback.call_id, name: fallback.name, arguments: fallback.arguments });
            verifiedCalls.add(fallback);
            following.push(fallback);
            cursor++;
        }
        const outputIds = new Set();
        for (const call of calls) {
            const output = input[cursor];
            bridgeRequire(output?.type === 'function_call_output' && output.call_id === call.call_id
                && typeof output.output === 'string' && !outputIds.has(output.call_id),
            'The function continuation is missing a matching completed result.');
            outputIds.add(output.call_id);
            following.push(output);
            cursor++;
        }
        bridgeRequire(calls.length > 0,
            'The function continuation has no completed native tool round.');

        for (const reasoning of envelope.reasoningItems) {
            bridgeRequire(!reasoning.id || !reasoningIds.has(reasoning.id),
                'The function continuation repeats a reasoning item identifier.');
            if (reasoning.id) reasoningIds.add(reasoning.id);
            expanded.push(structuredClone(reasoning));
        }
        expanded.push(...following);
        index = cursor;
    }
    bridgeRequire(input.every(item => item.type !== 'function_call' || verifiedCalls.has(item) || (mode === 'advanced' && item.namespace !== undefined && !BRIDGE_NAMESPACE_PATTERN.test(item.namespace))),
        'The Responses request contains a function round without its signed continuation.');
    return { input: expanded };
}

function bindLocalContinuity(completed, { config, request, providerRequest, limits }) {
    const { response, reasoningItems, hasUnencryptedReasoning, assistantText, calls } = completed;
    const hasLocalFunctionTools = providerRequest.tools?.some(tool => tool.type === 'namespace'
        && tool.name === LOCAL_BRIDGE_NAMESPACE && tool.tools?.some(item => item.type === 'function'));
    if (!hasLocalFunctionTools) return response;
    bridgeRequire(!response.output.some(item => item.type === 'custom_tool_call'
        || (item.type === 'function_call' && item.namespace !== undefined)),
    'Responses cannot mix local MultiHog calls with other tool namespaces in one round.', 502);
    bridgeRequire(!hasUnencryptedReasoning,
        'The provider returned unencrypted reasoning for a function round that requires opaque continuation.', 502);
    bridgeRequire(reasoningItems.length + 1 <= LOCAL_BRIDGE_CONTINUITY_ITEMS,
        'The provider returned too many reasoning continuation items.', 502);
    const scope = continuityScope({
        accountId: config.accountId,
        request,
        localCredentialDigest: sha256(config.keyBytes),
    });
    const envelope = {
        version: 1,
        scope,
        bindingDigest: continuityBindingDigest(scope),
        prefixDigest: sha256(canonicalJson(providerRequest.input)),
        reasoningItems,
        callCount: calls.length,
        assistantTextPresent: assistantText.length > 0,
        assistantTextDigest: sha256(assistantText),
        callsDigest: sha256(canonicalJson(calls)),
    };
    const tag = encodeLocalContinuityItem(envelope, config.replayKeyBytes, limits);
    return { ...response, output: [tag, ...response.output] };
}

function getResponseText(response) {
    let text = '';
    for (const item of response.output) {
        if (item?.type !== 'message') continue;
        for (const part of item.content ?? []) {
            if (part?.type === 'output_text') text += part.text;
        }
    }
    return text;
}

function getResponseCalls(response) {
    return response.output.filter(item => item?.type === 'function_call').map(item => ({
        id: item.id,
        call_id: item.call_id,
        name: item.name,
        arguments: item.arguments,
    }));
}
async function readProviderErrorPayload(response, maximumBytes, signal) {
    if (!response.body || typeof response.body.getReader !== 'function') return null;
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
        while (!signal?.aborted) {
            signal?.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > maximumBytes) {
                await reader.cancel().catch(() => {});
                return null;
            }
            chunks.push(Buffer.from(value));
        }
    } finally {
        try { reader.releaseLock(); } catch { /* A cancelled body may already release its reader. */ }
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

function throwSafeProviderError(payload, status, stage = 'provider_http') {
    const normalized = status === undefined
        ? safeProviderError(payload)
        : safeProviderError(payload, status);
    throw new LocalResponsesBridgeError(normalized.message, normalized.status, {
        code: normalized.code ?? 'response_provider_error',
        param: normalized.param,
        stage,
        causeCode: 'provider_failure',
        field: 'response.error',
    });
}

function isPassiveContextOutputType(type) {
    return PASSIVE_CONTEXT_OUTPUT_TYPES.has(type);
}

function isUnsupportedActionableOutputType(type) {
    return UNSUPPORTED_ACTIONABLE_FAMILIES.has(type);
}

function unsupportedResponseCapability(field, family, stage = 'response_output') {
    const safeFamily = UNSUPPORTED_ACTIONABLE_FAMILIES.get(family)
        ?? UNSUPPORTED_ACTIONABLE_EVENTS.get(family) ?? 'provider-hosted action';
    throw new LocalResponsesBridgeError(
        `The provider returned an unsupported ${safeFamily} capability at ${field}. No host action was performed.`,
        502, { code: 'unsupported_response_capability', stage, causeCode: 'unsupported_capability', field });
}

function throwProviderProtocolError(message = 'The provider did not complete the Responses request.',
                                    { stage = 'response_terminal', causeCode = 'invalid_shape', field = 'response' } = {}) {
    throw new LocalResponsesBridgeError(message, 502,
        { code: 'responses_protocol_error', stage, causeCode, field });
}

function validOutputEventCoordinates(event, { requireContentIndex = true } = {}) {
    return typeof event.item_id === 'string' && BRIDGE_ITEM_ID_PATTERN.test(event.item_id)
        && Number.isSafeInteger(event.output_index) && event.output_index >= 0 && event.output_index < 4096
        && (!requireContentIndex || (Number.isSafeInteger(event.content_index)
            && event.content_index >= 0 && event.content_index < 256));
}

function eventCoordinates(event) {
    return JSON.stringify([event.item_id, event.output_index, event.content_index]);
}

function getResponseContentPart(response, coordinates) {
    let tuple;
    try { tuple = JSON.parse(coordinates); } catch { return undefined; }
    const [itemId, outputIndex, contentIndex] = tuple;
    const item = response?.output?.[outputIndex];
    return item?.id === itemId && item?.type === 'message' ? item.content?.[contentIndex] : undefined;
}

function sameOutputPartMeaning(left, right) {
    if (!isRecord(left) || !isRecord(right) || left.type !== right.type) return false;
    if (left.type === 'output_text') {
        if (left.text !== right.text) return false;
        if (left.annotations === undefined || right.annotations === undefined) return true;
        return Array.isArray(left.annotations) && Array.isArray(right.annotations)
            && left.annotations.length === right.annotations.length
            && left.annotations.every((citation, i) =>
                canonicalJson(validateCitation(citation)) === canonicalJson(validateCitation(right.annotations[i])));
    }
    if (left.type === 'refusal') return left.refusal === right.refusal;
    return false;
}

function sameToolIdentity(left, right, definitions) {
    if (left.type !== right.type || left.name !== right.name) return false;
    const a = resolveResponseToolDefinition(left, definitions);
    const b = resolveResponseToolDefinition(right, definitions);
    return !!a && !!b && a.type === b.type && a.namespace === b.namespace;
}

function sameOutputItemMeaning(left, right, definitions) {
    if (!isRecord(left) || !isRecord(right) || left.type !== right.type) return false;
    for (const key of ['id', 'role', 'call_id', 'name', 'namespace']) {
        if (left[key] !== undefined && right[key] !== undefined && left[key] !== right[key]) return false;
    }
    if (left.status !== undefined && left.status !== 'completed') return false;
    if (left.type === 'message') {
        return Array.isArray(left.content) && Array.isArray(right.content)
            && left.content.length === right.content.length
            && (left.phase === undefined || right.phase === undefined || left.phase === right.phase)
            && left.content.every((part, index) => sameOutputPartMeaning(part, right.content[index]));
    }
    if (['function_call', 'custom_tool_call'].includes(left.type) && !sameToolIdentity(left, right, definitions)) return false;
    if (left.type === 'function_call') return typeof left.arguments === 'string' && left.arguments === right.arguments;
    if (left.type === 'custom_tool_call') return typeof left.input === 'string' && left.input === right.input;
    if (left.type === 'reasoning') {
        return (left.encrypted_content === undefined || right.encrypted_content === undefined
            || left.encrypted_content === right.encrypted_content)
            && (left.signature === undefined || right.signature === undefined || left.signature === right.signature)
            && (left.format === undefined || right.format === undefined || left.format === right.format);
    }
    if (left.type === 'web_search_call') {
        return canonicalJson(left.action) === canonicalJson(right.action)
            && (left.results === undefined || right.results === undefined
                || canonicalJson(left.results) === canonicalJson(right.results));
    }
    return isPassiveContextOutputType(left.type);
}
async function readCompletedProviderResponse(response, { signal, parseSse, limits, model, functionNames, toolDefinitions = functionNames, priorIdentifiers, onTextDelta, phaseAware = false }) {
    if (!response) throwProviderProtocolError('The provider could not complete the Responses request.');
    if (response.ok !== true) {
        const maximumErrorBytes = Math.max(1024, Math.min(limits.responseBytes || 65536, 65536));
        const payload = await readProviderErrorPayload(response, maximumErrorBytes, signal);
        throwSafeProviderError(payload, response.status);
    }
    if (!response.body) throwProviderProtocolError('The provider could not complete the Responses request.');
    const contentType = response.headers?.get?.('content-type');
    if (contentType && contentType.split(';', 1)[0].trim().toLowerCase() !== 'text/event-stream') {
        await response.body.cancel().catch(() => {});
        throwProviderProtocolError('The provider returned an unsupported Responses stream.');
    }

    let terminal;
    let terminalSeen = false;
    let doneSeen = false;
    let streamResponseId;
    let indexedText = new Map();
    let plainText = '';
    let argumentDeltas = new Map();
    let argumentDone = new Map();
    let customInputDeltas = new Map();
    let customInputDone = new Map();
    let finishedItems = new Map();
    let announcedFunctionItems = new Map();
    const messagePhases = new Map();
    // Once an unclassified fragment arrives, keep subsequent text in the existing
    // indexed buffer too. Later final answers cannot overtake the pending text.
    let deferText = false;
    let forwardedText = '';
    let outputTextDone = new Map();
    let contentPartDone = new Map();
    let annotationEvents = new Map();
    let refusalSeen = false;
    const allowedEvents = new Set([
        // Progress from a hosted operation never requests local execution or supplies answer text.
        'response.code_interpreter_call_code.delta',
        'response.code_interpreter_call_code.done',
        'response.code_interpreter_call.completed',
        'response.code_interpreter_call.in_progress',
        'response.code_interpreter_call.interpreting',
        'response.file_search_call.completed',
        'response.file_search_call.in_progress',
        'response.file_search_call.searching',
        'response.shell_call_output_content.delta',
        'response.shell_call_output_content.done',
        'response.image_generation_call.completed',
        'response.image_generation_call.generating',
        'response.image_generation_call.in_progress',
        'response.image_generation_call.partial_image',
        'response.mcp_list_tools.completed',
        'response.mcp_list_tools.in_progress',
        'response.created', 'response.queued', 'response.in_progress', 'response.metadata', 'response.compaction.compacting',
        'response.output_item.added', 'response.output_item.done',
        'response.content_part.added', 'response.content_part.done',
        'response.output_text.delta', 'response.output_text.done', 'response.output_text.annotation.added',
        'response.custom_tool_call_input.delta', 'response.custom_tool_call_input.done', 'response.web_search_call.in_progress', 'response.web_search_call.searching', 'response.web_search_call.completed',
        'response.function_call_arguments.delta', 'response.function_call_arguments.done',
        'response.reasoning_summary_part.added', 'response.reasoning_summary_part.done',
        'response.reasoning_summary_text.delta', 'response.reasoning_summary_text.done',
        'response.reasoning_text.delta', 'response.reasoning_text.done',
        'response.reasoning.delta', 'response.reasoning.done',
        'response.refusal.delta', 'response.refusal.done',
        'response.completed', 'response.incomplete', 'response.failed', 'response.cancelled', 'error',
    ]);

    try {
        for await (const payload of parseSse(response.body, { signal, limits })) {
            signal.throwIfAborted();
            if (payload === '[DONE]') {
                if (!terminalSeen || doneSeen) throwProviderProtocolError(
                    'Unexpected or duplicate stream terminator.', { field: 'response.sse.done', stage: 'response_sse' });
                doneSeen = true;
                continue;
            }
            if (terminalSeen || doneSeen) throwProviderProtocolError(
                'Received data after completion.', { field: 'response.event.type', stage: 'response_event' });
            let event;
            try { event = JSON.parse(payload); } catch {
                throwProviderProtocolError(
                    'The event did not contain valid JSON.', { field: 'response.event', stage: 'response_sse' });
            }
            if (!isRecord(event) || typeof event.type !== 'string') throwProviderProtocolError(
                'The provider returned a malformed Responses event at response.event.type.',
                { stage: 'response_event', field: 'response.event.type' });
            if (RESPONSES_SIDEBAND_EVENTS.has(event.type)) {
                if (event.stream_id !== undefined) throwProviderProtocolError(
                    'The provider returned an invalid sideband event at response.event.stream_id.',
                    { stage: 'response_event', field: 'response.event.stream_id' });
                continue;
            }
            if (!allowedEvents.has(event.type)) {
                if (UNSUPPORTED_ACTIONABLE_EVENTS.has(event.type)) {
                    unsupportedResponseCapability(event.type, event.type, 'response_event');
                }
                throwProviderProtocolError('The provider returned an unsupported Responses event type at response.event.type.',
                    { stage: 'response_event', causeCode: 'unsupported_event', field: 'response.event.type' });
            }
            if (event.response?.id !== undefined) {
                if (typeof event.response.id !== 'string' || !event.response.id || event.response.id.length > 256
                    || (streamResponseId && streamResponseId !== event.response.id)) throwProviderProtocolError(
                    'Missing or inconsistent response identifier.', { field: 'response.id', stage: 'response_event', causeCode: 'field_mismatch' });
                streamResponseId = event.response.id;
            }
            if (event.type === 'error' || event.type === 'response.failed') {
                throwSafeProviderError(event.response?.error ?? event, undefined, 'response_event');
            }
            if (event.type === 'response.cancelled') {
                throw new LocalResponsesBridgeError('OpenAI cancelled generation. Partial output was discarded.', 499,
                    { code: 'response_cancelled', stage: 'response_terminal', field: 'response.cancelled' });
            }
            if (event.type === 'response.incomplete') {
                const reason = event.response?.incomplete_details?.reason;
                const causeCode = ['max_output_tokens', 'content_filter'].includes(reason) ? reason : 'incomplete';
                const detail = causeCode === 'max_output_tokens' ? ' The output token limit was reached.'
                    : causeCode === 'content_filter' ? ' A content filter stopped generation.' : '';
                throw new LocalResponsesBridgeError('The provider returned an incomplete Responses result.' + detail, 502,
                    { code: 'response_incomplete', stage: 'response_terminal', causeCode, field: 'response.incomplete_details.reason' });
            }
            if (event.type === 'response.refusal.delta' || event.type === 'response.refusal.done') {
                refusalSeen = true;
                continue;
            }
            if (event.type === 'response.output_text.delta') {
                if (typeof event.delta !== 'string') throwProviderProtocolError(
                    'A text delta must be a string.', { field: 'response.output_text.delta', stage: 'response_event' });
                if (event.item_id === undefined && event.output_index === undefined && event.content_index === undefined) {
                    plainText += event.delta;
                    if (Buffer.byteLength(plainText) > limits.textBytes) throwProviderProtocolError(
                        'Streamed text exceeded the connector size limit.', { field: 'response.output_text.delta', stage: 'response_event', causeCode: 'size_limit' });
                    // Plain deltas carry no identity. Project only verified answer text at completion.
                } else {
                    const itemId = event.item_id;
                    const outputIndex = event.output_index;
                    const contentIndex = event.content_index;
                    if (typeof itemId !== 'string' || !BRIDGE_ITEM_ID_PATTERN.test(itemId)
                        || !Number.isSafeInteger(outputIndex) || outputIndex < 0 || outputIndex >= 4096
                        || !Number.isSafeInteger(contentIndex) || contentIndex < 0 || contentIndex >= 256) throwProviderProtocolError(
                        'The text delta has invalid item or content coordinates.', { field: 'response.output_text.delta', stage: 'response_event' });
                    const key = JSON.stringify([itemId, outputIndex, contentIndex]);
                    indexedText.set(key, (indexedText.get(key) || '') + event.delta);
                    const total = [...indexedText.values()].reduce((sum, value) => sum + Buffer.byteLength(value), 0);
                    if (total > limits.textBytes) throwProviderProtocolError(
                        'Indexed text exceeded the connector size limit.', { field: 'response.output_text.delta', stage: 'response_event', causeCode: 'size_limit' });
                    const phase = messagePhases.get(itemId);
                    if (typeof onTextDelta === 'function' && phase !== 'commentary') {
                        if (phase !== 'final_answer') deferText = true;
                        if (!deferText) {
                            onTextDelta({ item_id: itemId, output_index: outputIndex, content_index: contentIndex, delta: event.delta });
                            forwardedText += event.delta;
                        }
                    }
                }
                continue;
            }
            if (event.type === 'response.function_call_arguments.delta') {
                if (typeof event.item_id !== 'string' || !/^fc_[A-Za-z0-9_-]{1,252}$/.test(event.item_id)
                    || typeof event.delta !== 'string') throwProviderProtocolError(
                    'Invalid function call identifier or argument fragment.', { field: 'response.function_call_arguments.delta', stage: 'response_event' });
                const value = (argumentDeltas.get(event.item_id) || '') + event.delta;
                if (Buffer.byteLength(value) > 65536) throwProviderProtocolError(
                    'Function arguments exceeded the connector size limit.', { field: 'response.function_call_arguments.delta', stage: 'response_event', causeCode: 'size_limit' });
                argumentDeltas.set(event.item_id, value);
                continue;
            }
            if (event.type === 'response.function_call_arguments.done') {
                if (typeof event.item_id !== 'string' || !/^fc_[A-Za-z0-9_-]{1,252}$/.test(event.item_id)
                    || typeof event.arguments !== 'string' || Buffer.byteLength(event.arguments) > 65536
                    || argumentDone.has(event.item_id)) throwProviderProtocolError(
                    'Invalid or repeated function arguments.', { field: 'response.function_call_arguments.done', stage: 'response_event' });
                argumentDone.set(event.item_id, event.arguments);
                continue;
            }
            if (event.type === 'response.output_item.done') {
                if (!Number.isSafeInteger(event.output_index) || event.output_index < 0 || event.output_index >= 4096
                    || !isRecord(event.item) || finishedItems.has(event.output_index)) throwProviderProtocolError(
                    'The completed item has an invalid or repeated output index.', { field: 'response.output_item.done', stage: 'response_event' });
                finishedItems.set(event.output_index, event.item);
                continue;
            }
            if (event.type === 'response.custom_tool_call_input.delta') {
                if (typeof event.item_id !== 'string' || !BRIDGE_ITEM_ID_PATTERN.test(event.item_id) || typeof event.delta !== 'string') throwProviderProtocolError(
                    'Invalid custom tool identifier or input fragment.', { field: 'response.custom_tool_call_input.delta', stage: 'response_event' });
                const value = (customInputDeltas.get(event.item_id) || '') + event.delta;
                if (Buffer.byteLength(value) > 1024 * 1024) throwProviderProtocolError(
                    'Custom tool input exceeded the connector size limit.', { field: 'response.custom_tool_call_input.delta', stage: 'response_event', causeCode: 'size_limit' });
                customInputDeltas.set(event.item_id, value);
                continue;
            }
            if (event.type === 'response.custom_tool_call_input.done') {
                if (typeof event.item_id !== 'string' || !BRIDGE_ITEM_ID_PATTERN.test(event.item_id) || typeof event.input !== 'string' || Buffer.byteLength(event.input) > 1024 * 1024 || customInputDone.has(event.item_id)) throwProviderProtocolError(
                    'Invalid or repeated custom tool input.', { field: 'response.custom_tool_call_input.done', stage: 'response_event' });
                customInputDone.set(event.item_id, event.input);
                continue;
            }
            if (event.type === 'response.output_text.done') {
                if (typeof event.text !== 'string' || !validOutputEventCoordinates(event)) throwProviderProtocolError(
                    'The provider returned an invalid completed text event at response.output_text.done.text.',
                    { stage: 'response_event', field: 'response.output_text.done.text' });
                const key = eventCoordinates(event);
                if (outputTextDone.has(key)) throwProviderProtocolError(
                    'The provider repeated a completed text event at response.output_text.done.text.',
                    { stage: 'response_event', causeCode: 'field_mismatch', field: 'response.output_text.done.text' });
                outputTextDone.set(key, event.text);
                continue;
            }
            if (event.type === 'response.content_part.done') {
                if (!validOutputEventCoordinates(event) || !isRecord(event.part)) throwProviderProtocolError(
                    'The provider returned an invalid completed content part at response.content_part.done.part.',
                    { stage: 'response_event', field: 'response.content_part.done.part' });
                const key = eventCoordinates(event);
                if (contentPartDone.has(key)) throwProviderProtocolError(
                    'The provider repeated a completed content part at response.content_part.done.part.',
                    { stage: 'response_event', causeCode: 'field_mismatch', field: 'response.content_part.done.part' });
                contentPartDone.set(key, event.part);
                continue;
            }
            if (event.type === 'response.output_text.annotation.added') {
                if (!validOutputEventCoordinates(event) || !Number.isSafeInteger(event.annotation_index)
                    || event.annotation_index < 0 || event.annotation_index >= 2048
                    || (event.annotation !== null && !isRecord(event.annotation))) throwProviderProtocolError(
                    'The provider returned an invalid annotation event at response.output_text.annotation.added.annotation.',
                    { stage: 'response_event', field: 'response.output_text.annotation.added.annotation' });
                const key = `${eventCoordinates(event)}:${event.annotation_index}`;
                if (annotationEvents.has(key)) throwProviderProtocolError(
                    'The provider repeated an annotation event at response.output_text.annotation.added.annotation.',
                    { stage: 'response_event', causeCode: 'field_mismatch', field: 'response.output_text.annotation.added.annotation' });
                annotationEvents.set(key, event.annotation);
                continue;
            }
            if (event.type === 'response.output_item.added') {
                const item = event.item;
                if (isRecord(item) && ['function_call', 'custom_tool_call'].includes(item.type)) {
                    if (!Number.isSafeInteger(event.output_index) || event.output_index < 0 || event.output_index >= 4096
                        || announcedFunctionItems.has(event.output_index)
                        || (item.id !== undefined && (typeof item.id !== 'string' || !BRIDGE_ITEM_ID_PATTERN.test(item.id)))
                        || typeof item.call_id !== 'string' || !/^call_[A-Za-z0-9_-]{1,252}$/.test(item.call_id)
                        || typeof item.name !== 'string' || !resolveResponseToolDefinition(item, toolDefinitions)
                        || (item.namespace !== undefined && !BRIDGE_NAMESPACE_PATTERN.test(item.namespace))) throwProviderProtocolError(
                        'Invalid tool announcement or namespace.', { field: 'response.output_item.added.item', stage: 'response_event' });
                    announcedFunctionItems.set(event.output_index, {
                        type: item.type,
                        id: item.id,
                        call_id: item.call_id,
                        name: item.name,
                        ...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
                    });
                } else if (isRecord(item) && item.type === 'message') {
                    if (typeof item.id !== 'string' || !BRIDGE_ITEM_ID_PATTERN.test(item.id) || item.role !== 'assistant'
                        || (item.phase !== undefined && item.phase !== null && !['commentary', 'final_answer'].includes(item.phase))) {
                        throwProviderProtocolError('The provider returned an invalid message announcement at response.output_item.added.item.phase.',
                            { stage: 'response_event', field: 'response.output_item.added.item.phase' });
                    }
                    if (messagePhases.has(item.id)) throwProviderProtocolError(
                        'Duplicate message announcement.', { stage: 'response_event', field: 'response.output_item.added.item.id' });
                    messagePhases.set(item.id, item.phase ?? undefined);
                } else if (isRecord(item) && isUnsupportedActionableOutputType(item.type)) {
                    unsupportedResponseCapability(`response.output_item.added.item.${item.type}`, item.type, 'response_event');
                }
                continue;
            }
            if (event.type === 'response.completed') {
                if (!isRecord(event.response) || event.response.id !== streamResponseId) throwProviderProtocolError(
                    'Completion did not match the active response.', { field: 'response.completed.response.id', causeCode: 'field_mismatch' });
                terminal = event.response;
                terminalSeen = true;
                continue;
            }
            if (event.type === 'response.compaction.compacting') {
                if (!validOutputEventCoordinates(event, { requireContentIndex: false })) throwProviderProtocolError(
                    'The provider returned invalid compaction metadata at response.compaction.compacting.item_id.',
                    { stage: 'response_event', field: 'response.compaction.compacting.item_id' });
                continue;
            }
            if (event.type.startsWith('response.web_search_call.')) continue;
            if (event.type.startsWith('response.reasoning_') || event.type.startsWith('response.reasoning.')) {
                if (event.delta !== undefined && typeof event.delta !== 'string') throwProviderProtocolError(
                    'A reasoning delta must be a string.', { field: 'response.reasoning.delta', stage: 'response_event' });
                continue;
            }
            if (event.type === 'response.output_item.added' || event.type.startsWith('response.content_part.')) {
                continue;
            }
        }
    } catch (error) {
        if (error instanceof LocalResponsesBridgeError) throw error;
        if (signal.aborted) throw error;
        throw new LocalResponsesBridgeError('The provider Responses stream could not be parsed at response SSE decoding.', 502,
            { code: 'response_stream_error', stage: 'response_sse', causeCode: 'invalid_shape', field: 'response.sse' });
    }

    signal.throwIfAborted();
    if (!terminalSeen) {
        throw new LocalResponsesBridgeError('The connection closed before completion. The outcome is unknown. Check before resending.',
            502, { code: 'missing_terminal', stage: 'response_terminal', causeCode: 'missing_terminal', field: 'response.completed' });
    }
    if (terminal?.error) throwSafeProviderError(terminal.error, undefined, 'response_terminal');
    if (refusalSeen || terminal?.output?.some?.(item => Array.isArray(item?.content)
        && item.content.some(part => part?.type === 'refusal'))) {
        throw new LocalResponsesBridgeError('OpenAI declined this request. No reply was accepted.',
            422, { code: 'response_refused' });
    }
    if (!terminal || terminal.status !== 'completed' || !Array.isArray(terminal.output)
        || (streamResponseId && terminal.id !== streamResponseId)) throwProviderProtocolError(
        'The provider returned an invalid terminal Responses result at response.completed.response.',
        { stage: 'response_terminal', field: 'response.completed.response' });
    // A call_id is required. The optional item ID can be supplied by an earlier
    // snapshot of the same call. Never invent an ID for replay or guess from text.
    for (const [index, item] of terminal.output.entries()) {
        if (!['function_call', 'custom_tool_call'].includes(item?.type) || item.id !== undefined) continue;
        const previous = [announcedFunctionItems.get(index), finishedItems.get(index)]
            .find(record => record?.type === item.type && record.call_id === item.call_id && record.id !== undefined);
        if (previous) terminal.output[index] = { ...item, id: previous.id };
    }
    for (const [outputIndex, announced] of announcedFunctionItems) {
        const item = terminal.output[outputIndex];
        if (item?.type !== announced.type || (announced.id !== undefined && item.id !== announced.id) || item.call_id !== announced.call_id
            || !sameToolIdentity(announced, item, toolDefinitions)) {
            throwProviderProtocolError('The announced tool does not match the completed Responses item at response.output_item.added.item.type.',
                { stage: 'response_terminal', causeCode: 'field_mismatch', field: 'response.output_item.added.item.type' });
        }
    }
    let effectiveTerminal = terminal;
    if (terminal.output.length === 0) {
        const items = [...finishedItems.entries()].sort(([left], [right]) => left - right);
        if (!items.length || items.some(([itemIndex], expectedIndex) => itemIndex !== expectedIndex
            || !isRecord(items[expectedIndex][1]) || items[expectedIndex][1].type !== 'message'
            || items[expectedIndex][1].role !== 'assistant'
            || (items[expectedIndex][1].status !== undefined && items[expectedIndex][1].status !== 'completed'))
            || !indexedText.size || plainText) throwProviderProtocolError(
            'The sparse completion lacks matching completed messages and indexed text.', { field: 'response.completed.response.output' });
        const sparseItems = items.map(([, item]) => item);
        const expectedDeltas = new Map();
        for (const [outputIndex, item] of sparseItems.entries()) {
            if (!Array.isArray(item.content) || item.content.length > 256) throwProviderProtocolError(
                'Invalid sparse message content.', { field: 'response.completed.response.output.content' });
            for (const [contentIndex, part] of item.content.entries()) {
                if (!isRecord(part) || part.type !== 'output_text' || typeof part.text !== 'string'
                    || typeof item.id !== 'string') throwProviderProtocolError(
                    'Sparse output needs identified text items.', { field: 'response.completed.response.output.content' });
                expectedDeltas.set(JSON.stringify([item.id, outputIndex, contentIndex]), part.text);
            }
        }
        if (expectedDeltas.size !== indexedText.size
            || [...expectedDeltas].some(([key, value]) => indexedText.get(key) !== value)) throwProviderProtocolError(
            'Sparse output disagrees with the streamed text.', { field: 'response.output_item.done.item', causeCode: 'field_mismatch' });
        effectiveTerminal = { ...terminal, output: sparseItems };
    }
    for (const item of effectiveTerminal.output) {
        if (item?.type !== 'message' || !messagePhases.has(item.id)) continue;
        // The announced phase determines which deltas are delivered to the narrator.
        const announced = messagePhases.get(item.id);
        if (announced && (announced === 'commentary') !== (item.phase === 'commentary')) {
            throwProviderProtocolError('The announced message phase disagrees with the completed response.',
                { stage: 'response_terminal', causeCode: 'field_mismatch', field: 'response.output.message.phase' });
        }
    }
    const finalText = getResponseText(effectiveTerminal);
    const normalized = normalizeCompletedResponse(effectiveTerminal, model, toolDefinitions, limits, priorIdentifiers, { phaseAware });
    if (indexedText.size) {
        const indexedOutput = new Map();
        for (const [outputIndex, item] of effectiveTerminal.output.entries()) {
            if (item?.type !== 'message') continue;
            for (const [contentIndex, part] of item.content.entries()) {
                if (part?.type !== 'output_text') continue;
                const key = JSON.stringify([item.id, outputIndex, contentIndex]);
                indexedOutput.set(key, part.text);
            }
        }
        if (indexedOutput.size !== indexedText.size
            || [...indexedOutput].some(([key, value]) => indexedText.get(key) !== value)) throwProviderProtocolError(
            'Indexed text disagrees with the completed output.', { field: 'response.output_text.delta', causeCode: 'field_mismatch' });
    } else if (plainText && plainText !== finalText) {
        throwProviderProtocolError(
            'Streamed text disagrees with the completed output.', { field: 'response.output_text.delta', causeCode: 'field_mismatch' });
    }
    if (plainText && indexedText.size) throwProviderProtocolError(
        'The response mixes plain and indexed text deltas.', { field: 'response.output_text.delta', causeCode: 'field_mismatch' });
    if (customInputDeltas.size || customInputDone.size) {
        const customCalls = new Map(terminal.output.filter(item => item?.type === 'custom_tool_call')
            .map(item => [item.id, item.input]));
        if ([...customInputDeltas].some(([id, value]) => customCalls.get(id) !== value)
            || [...customInputDone].some(([id, value]) => customCalls.get(id) !== value)) throwProviderProtocolError(
            'Custom tool input differs from the completed call.', { field: 'response.custom_tool_call_input.done.input', causeCode: 'field_mismatch' });
    }
    if (argumentDeltas.size || argumentDone.size) {
        const calls = new Map(terminal.output.filter(item => item?.type === 'function_call').map(item => [item.id, item.arguments]));
        if ([...argumentDeltas].some(([id, value]) => calls.get(id) !== value)
            || [...argumentDone].some(([id, value]) => calls.get(id) !== value)) throwProviderProtocolError(
            'Function arguments differ from the completed call.', { field: 'response.function_call_arguments.done.arguments', causeCode: 'field_mismatch' });
    }
    for (const [index, item] of finishedItems) {
        if (!sameOutputItemMeaning(item, effectiveTerminal.output[index], toolDefinitions)) throwProviderProtocolError(
            'The completed Responses item does not match its terminal result at response.output_item.done.item.',
            { stage: 'response_terminal', causeCode: 'field_mismatch', field: 'response.output_item.done.item' });
    }
    for (const [key, text] of outputTextDone) {
        const part = getResponseContentPart(effectiveTerminal, key);
        if (part?.type !== 'output_text' || part.text !== text) throwProviderProtocolError(
            'The completed output text does not match the terminal response at response.output_text.done.text.',
            { stage: 'response_terminal', causeCode: 'field_mismatch', field: 'response.output_text.done.text' });
    }
    for (const [key, part] of contentPartDone) {
        if (!sameOutputPartMeaning(part, getResponseContentPart(effectiveTerminal, key))) throwProviderProtocolError(
            'The completed content part does not match the terminal response at response.content_part.done.part.',
            { stage: 'response_terminal', causeCode: 'field_mismatch', field: 'response.content_part.done.part' });
    }
    for (const [key, annotation] of annotationEvents) {
        if (annotation === null) continue;
        const separator = key.lastIndexOf(':');
        const contentKey = key.slice(0, separator);
        const annotationIndex = Number(key.slice(separator + 1));
        const part = getResponseContentPart(effectiveTerminal, contentKey);
        const terminalAnnotation = part?.annotations?.[annotationIndex];
        if (!terminalAnnotation || canonicalJson(validateCitation(annotation)) !== canonicalJson(validateCitation(terminalAnnotation))) {
            throwProviderProtocolError('The annotation event does not match the terminal response at response.output_text.annotations.',
                { stage: 'response_terminal', causeCode: 'field_mismatch', field: 'response.output_text.annotations' });
        }
    }
    if (finalText && !indexedText.size && !plainText) throwProviderProtocolError(
        'The completed answer has no matching streamed text.', { field: 'response.output_text.delta', causeCode: 'field_mismatch' });
    if (plainText || indexedText.size) {
        if ((plainText || [...indexedText.values()].join('')) !== finalText) throwProviderProtocolError(
            'The output text order differs from the completed answer.', { field: 'response.output_text.delta', causeCode: 'field_mismatch' });
    }
    if (typeof onTextDelta === 'function') {
        if (plainText) {
            const visible = getResponseText({ output: effectiveTerminal.output.filter(item => item.phase !== 'commentary') });
            if (visible) onTextDelta({ delta: visible });
        }
        // A message can resume after another item's provisional update. Consume the
        // already delivered prefix once across the final, visible parts in order.
        let offset = 0;
        for (const [key, text] of indexedText) {
            const [id, index, content] = JSON.parse(key);
            if (effectiveTerminal.output[index]?.phase === 'commentary') continue;
            const sent = Math.min(text.length, forwardedText.length - offset);
            if (text.slice(0, sent) !== forwardedText.slice(offset, offset + sent)) throwProviderProtocolError(
                'Streamed answer order differs from the final output.', { field: 'response.output_text.delta', causeCode: 'field_mismatch' });
            offset += sent;
            if (sent < text.length) onTextDelta({ item_id: id, output_index: index, content_index: content, delta: text.slice(sent) });
        }
        if (offset !== forwardedText.length) throwProviderProtocolError(
            'Streamed answer exceeds the final output.', { field: 'response.output_text.delta', causeCode: 'field_mismatch' });
    }
    return normalized;
}

export {
    LocalResponsesBridgeError, bridgeRequire, isRecord, BRIDGE_MODEL_PATTERN, validateAdvancedToolOutputs,
    buildLocalResponsesProviderRequest, readCompletedProviderResponse, normalizeCompletedResponse, bindLocalContinuity, safeProviderError,
    isResponsesSidebandEvent, safeResponseDiagnostic,
};
