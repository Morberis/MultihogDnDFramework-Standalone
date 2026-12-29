import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createVoyageClient, VoyageApiError } from '../src/service/voyage/api.mjs';
import { MODELS, DIMENSIONS, digest, requireBudget, requireDimensions, UserError } from '../src/service/voyage/core.mjs';
import { UUID, hostProjectionRows, stripStandaloneChoiceMenus } from '../src/service/voyage/native.mjs';
import { atomicJson, readJson, serialized } from '../src/service/voyage/storage.mjs';
import { prepareRawMemoryProgress } from '../src/service/voyage/service.mjs';

import { readdir, readFile } from 'node:fs/promises';
import { libraryAction, libraryView, publish, snapshot } from './library.mjs';
import { batchAction, batchView } from './batches.mjs';
import { historyView, historyAction, historyEmbedder, prepareHistory } from './history.mjs';
import { compare, recall, rerankModels } from './search.mjs';
import { createLoreJobs, loreView, selectLore } from './lorebooks.mjs';

export { createVoyageClient, VoyageApiError } from '../src/service/voyage/api.mjs';
export const info = {
    id: 'voyage-recall',
    name: 'Voyage AI recall',
    description: 'Recall for configured saves with per-save opt-outs.',
};

const directory = root => path.join(root, '.multihog-voyage');
const preferences = root => path.join(directory(root), 'settings.json');
const pricingFile = root => path.join(directory(root), 'pricing.json');
const recallRunsFile = dir => path.join(dir, 'recall-runs.json');
const MAX_RECALL_RUNS = 32;
const MAX_WARM_HISTORY_ROWS = 3000;
const DIAGNOSTIC_CODES = new Set(['retrieving', 'recall-added', 'no-matches', 'does-not-fit', 'insufficient-history', 'disabled', 'chat-not-eligible', 'world-unavailable',
    'settings-changed', 'cancelled', 'context-unavailable', 'missing-credentials', 'invalid-settings', 'scope-unavailable', 'settings-unavailable',
    'registered-world-unavailable', 'unauthorized', 'forbidden', 'rate-limited', 'bad-request', 'service-error', 'http-error', 'timeout', 'transport',
    'invalid-response', 'configuration', 'aborted', 'recall-failed', 'degraded', 'not-eligible']);
const DIAGNOSTIC_STAGES = new Set(['eligibility', 'history', 'references', 'lore', 'rerank', 'fit', 'complete', 'unknown']);
const PRESETS = Object.freeze({
    economy: Object.freeze({ model: 'voyage-context-4', memoryBudget: 400, rerankModel: null, dimensions: DIMENSIONS, rerankTopK: 12, rerankTruncation: false }),
    balanced: Object.freeze({ model: 'voyage-context-4', memoryBudget: 1024, rerankModel: 'rerank-3-lite', dimensions: DIMENSIONS, rerankTopK: 12, rerankTruncation: false }),
    'high-recall': Object.freeze({ model: 'voyage-context-4', memoryBudget: 4000, rerankModel: 'rerank-3', dimensions: DIMENSIONS, rerankTopK: 12, rerankTruncation: false }),
});
const DEFAULT_TIMEOUTS = Object.freeze({ referencesMs: 1050, loreMs: 2000, rerankMs: 400 });
const PRICE_MODELS = Object.freeze([...MODELS, 'voyage-4', 'voyage-3', 'voyage-multimodal-3.5', 'voyage-multimodal-3', ...rerankModels.filter(Boolean)]);
const initialOptions = Object.freeze({ preset: 'balanced', ...PRESETS.balanced });
const defaultPrices = () => ({ byModel: Object.fromEntries(PRICE_MODELS.map(model => [model, null])) });
const defaults = () => ({ revision: 0, key: '', saves: [], defaultRecall: true, disabledChatIds: [], timeoutsMs: { ...DEFAULT_TIMEOUTS },
    options: { model: initialOptions.model, memoryBudget: initialOptions.memoryBudget, rerankModel: initialOptions.rerankModel, dimensions: DIMENSIONS } });
const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));

function saveBinding(input) {
    const { chatId, ownerKey, scenarioId } = input;
    if (typeof chatId !== 'string' || !UUID.test(chatId) || typeof ownerKey !== 'string'
        || !ownerKey.trim() || ownerKey.length > 1024
        || !(scenarioId === null || (typeof scenarioId === 'string' && scenarioId.trim() && scenarioId.length <= 200))) {
        throw new TypeError('Invalid save binding.');
    }
    return { chatId: chatId.toLowerCase(), ownerKey, scenarioId };
}

function inferredPreset(value) {
    for (const [name, preset] of Object.entries(PRESETS)) {
        if (value.model === preset.model && value.memoryBudget === preset.memoryBudget && value.rerankModel === preset.rerankModel) return name;
    }
    return 'custom';
}

function validateOptions(value) {
    if (!exactKeys(value, ['preset', 'model', 'memoryBudget', 'rerankModel', 'dimensions', 'rerankTopK', 'rerankTruncation'])
        || !MODELS.includes(value.model) || !rerankModels.includes(value.rerankModel ?? null)) throw new TypeError('Invalid recall settings.');
    const normalized = { model: value.model, memoryBudget: requireBudget(value.memoryBudget), rerankModel: value.rerankModel ?? null,
        dimensions: requireDimensions(value.dimensions ?? DIMENSIONS), rerankTopK: value.rerankTopK ?? 12, rerankTruncation: value.rerankTruncation ?? false };
    if (!Number.isSafeInteger(normalized.rerankTopK) || normalized.rerankTopK < 1 || normalized.rerankTopK > 12 || typeof normalized.rerankTruncation !== 'boolean') {
        throw new TypeError('Choose a rerank top_k from 1 to 12 and a supported truncation setting.');
    }
    const preset = value.preset ?? inferredPreset(normalized);
    if (!['economy', 'balanced', 'high-recall', 'custom'].includes(preset)) throw new TypeError('Invalid recall preset.');
    if (preset !== 'custom' && JSON.stringify(PRESETS[preset]) !== JSON.stringify(normalized)) {
        throw new TypeError('Recall settings do not match the selected preset.');
    }
    return { preset, ...normalized };
}

function validateTimeouts(value) {
    if (!exactKeys(value, ['referencesMs', 'loreMs', 'rerankMs'])) throw new TypeError('Invalid operation timeouts.');
    const result = {};
    for (const key of ['referencesMs', 'loreMs', 'rerankMs']) {
        const amount = value[key];
        if (!Number.isSafeInteger(amount) || amount < 25 || amount > 2000) throw new TypeError('Operation timeouts must be whole milliseconds from 25 to 2,000.');
        result[key] = amount;
    }
    return result;
}

function validatePrices(value) {
    if (!exactKeys(value, ['byModel']) || !exactKeys(value.byModel, PRICE_MODELS)) throw new TypeError('Invalid model pricing.');
    const byModel = Object.fromEntries(PRICE_MODELS.map(model => {
        const price = value.byModel[model] ?? null;
        if (price !== null && (typeof price !== 'number' || !Number.isFinite(price) || price < 0 || price > 100000)) {
            throw new TypeError('Enter a valid USD price per million tokens.');
        }
        return [model, price];
    }));
    return { byModel };
}

function validateGrant(value) {
    const requiredKeys = ['chatId', 'ownerKey', 'scenarioId', 'model', 'memoryBudget'];
    const allowedKeys = [...requiredKeys, 'rerankModel', 'preset', 'dimensions', 'rerankTopK', 'rerankTruncation'];
    if (!exactKeys(value, allowedKeys) || requiredKeys.some(key => !(key in value))) throw new TypeError('Invalid recall preference.');
    return { ...saveBinding(value), ...validateOptions({
        preset: value.preset, model: value.model, memoryBudget: value.memoryBudget, rerankModel: value.rerankModel ?? null,
        dimensions: value.dimensions ?? DIMENSIONS, rerankTopK: value.rerankTopK ?? 12, rerankTruncation: value.rerankTruncation ?? false,
    }) };
}

function validKey(key) {
    return typeof key === 'string' && /^[!-~]{10,1000}$/.test(key);
}

function safeInteger(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeRecallDiagnostic(value, runId) {
    const cache = value?.cache && typeof value.cache === 'object' ? value.cache : null;
    const stageMs = value?.stageMs && typeof value.stageMs === 'object' ? value.stageMs : {};
    const code = DIAGNOSTIC_CODES.has(value?.code) ? value.code : 'recall-failed';
    const stage = DIAGNOSTIC_STAGES.has(value?.stage) ? value.stage : 'unknown';
    return {
        runId: typeof runId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(runId) ? runId : null,
        code,
        stage,
        startedAtMs: safeInteger(value?.startedAtMs),
        configuredBudget: safeInteger(value?.configuredBudget),
        allowedBudget: safeInteger(value?.allowedBudget),
        returnedPassages: safeInteger(value?.returnedPassages),
        returnedTokens: safeInteger(value?.returnedTokens),
        eligibleCandidates: safeInteger(value?.eligibleCandidates),
        projectedMessages: safeInteger(value?.projectedMessages),
        retrievedCandidates: safeInteger(value?.retrievedCandidates),
        deduplicatedCandidates: safeInteger(value?.deduplicatedCandidates),
        cappedCandidates: safeInteger(value?.cappedCandidates),
        fittedPassages: safeInteger(value?.fittedPassages),
        excludedOversize: safeInteger(value?.excludedOversize),
        cache: cache ? {
            passageGroups: safeInteger(cache.passageGroups),
            indexedMessages: safeInteger(cache.indexedMessages),
            indexedGroups: safeInteger(cache.indexedGroups),
            reusedGroups: safeInteger(cache.reusedGroups),
            reuseRate: Number.isFinite(cache.reuseRate) && cache.reuseRate >= 0 && cache.reuseRate <= 1 ? cache.reuseRate : null,
        } : null,
        stageMs: { history: safeInteger(stageMs.history), references: safeInteger(stageMs.references),
            lore: safeInteger(stageMs.lore), rerank: safeInteger(stageMs.rerank) },
        elapsedMs: safeInteger(value?.elapsedMs),
    };
}

async function saveRecallDiagnostic(dir, record) {
    await serialized(recallRunsFile(dir), async () => {
        let current;
        try { current = await readJson(recallRunsFile(dir), () => ({ schema: 1, runs: [] })); } catch { return; }
        if (current?.schema !== 1 || !Array.isArray(current.runs) || current.runs.length > MAX_RECALL_RUNS) return;
        const clean = safeRecallDiagnostic(record, record?.runId);
        if (!clean.runId) return;
        const runs = current.runs.map(item => {
            const safe = safeRecallDiagnostic(item, item?.runId);
            return safe.runId ? { ...safe, recordedAt: typeof item?.recordedAt === 'string' && Number.isFinite(Date.parse(item.recordedAt)) ? item.recordedAt : null } : null;
        }).filter(item => item && item.runId !== clean.runId);
        runs.push({ ...clean, recordedAt: new Date().toISOString() });
        runs.sort((left, right) => (left.startedAtMs ?? 0) - (right.startedAtMs ?? 0));
        await atomicJson(recallRunsFile(dir), { schema: 1, runs: runs.slice(-MAX_RECALL_RUNS) });
    });
}

async function latestRecallDiagnostic(dir) {
    try {
        const current = await readJson(recallRunsFile(dir), () => null);
        if (current?.schema !== 1 || !Array.isArray(current.runs) || current.runs.length > MAX_RECALL_RUNS) return null;
        const records = current.runs.map(item => safeRecallDiagnostic(item, item?.runId))
            .filter(item => item.runId && DIAGNOSTIC_CODES.has(item.code) && DIAGNOSTIC_STAGES.has(item.stage))
            .sort((left, right) => (left.startedAtMs ?? 0) - (right.startedAtMs ?? 0));
        const clean = records.at(-1);
        if (!clean) return null;
        const last = current.runs.find(item => item?.runId === clean.runId);
        return { ...clean, recordedAt: typeof last?.recordedAt === 'string' && Number.isFinite(Date.parse(last.recordedAt)) ? last.recordedAt : null };
    } catch { return null; }
}

function canonicalValue(value) {
    if (Array.isArray(value)) return value.map(canonicalValue);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalValue(value[key])]));
    return value;
}

function settingsFingerprint(value) {
    return digest(JSON.stringify(canonicalValue(value)));
}

function legacySettings(state) {
    const options = { model: state.options.model, memoryBudget: state.options.memoryBudget, rerankModel: state.options.rerankModel ?? null };
    if ((state.options.dimensions ?? DIMENSIONS) !== DIMENSIONS)options.dimensions = state.options.dimensions;
    if ((state.options.rerankTopK ?? 12) !== 12)options.rerankTopK = state.options.rerankTopK;
    if (state.options.rerankTruncation === true)options.rerankTruncation = true;
    const saves = state.saves.map(({ chatId, ownerKey, scenarioId, model, memoryBudget, rerankModel, dimensions, rerankTopK, rerankTruncation }) => {
        const save = { chatId, ownerKey, scenarioId, model, memoryBudget, rerankModel: rerankModel ?? null };
        if ((dimensions ?? DIMENSIONS) !== DIMENSIONS)save.dimensions = dimensions;
        if ((rerankTopK ?? 12) !== 12)save.rerankTopK = rerankTopK;
        if (rerankTruncation === true)save.rerankTruncation = true;
        return save;
    });
    const settings = {
        revision: state.revision,
        key: state.key,
        saves,
        defaultRecall: state.defaultRecall,
        disabledChatIds: [...state.disabledChatIds],
        options,
    };
    const timeoutsMs = validateTimeouts(state.timeoutsMs ?? DEFAULT_TIMEOUTS);
    if (JSON.stringify(timeoutsMs) !== JSON.stringify(DEFAULT_TIMEOUTS))settings.timeoutsMs = timeoutsMs;
    return settings;
}

function normalizePriceEntry(value) {
    if (!exactKeys(value, ['revision', 'settingsDigest', 'prices']) || !Number.isSafeInteger(value.revision) || value.revision < 0
        || typeof value.settingsDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(value.settingsDigest)) return null;
    try { return { revision: value.revision, settingsDigest: value.settingsDigest, prices: validatePrices(value.prices) }; } catch { return null; }
}

function normalizePriceMetadata(value) {
    if (!exactKeys(value, ['schema', 'committed', 'pending']) || value.schema !== 1
        || (value.committed !== null && !normalizePriceEntry(value.committed))
        || (value.pending !== null && !normalizePriceEntry(value.pending))) return null;
    const committed = value.committed === null ? null : normalizePriceEntry(value.committed);
    const pending = value.pending === null ? null : normalizePriceEntry(value.pending);
    if (committed && pending && pending.revision <= committed.revision) return null;
    return { schema: 1, committed, pending };
}

async function readPriceMetadata(root) {
    try {
        const raw = JSON.parse(await readFile(pricingFile(root), 'utf8'));
        const metadata = normalizePriceMetadata(raw);
        return metadata ? { status: 'valid', metadata } : { status: 'invalid', metadata: null };
    } catch (error) {
        return error.code === 'ENOENT' ? { status: 'missing', metadata: null } : { status: 'invalid', metadata: null };
    }
}

function pricesConfigured(prices) {
    return Object.values(prices?.byModel ?? {}).some(price => price !== null);
}

async function attachPriceMetadata(root, state, raw, rawDigest) {
    const embedded = Object.hasOwn(raw, 'prices') ? validatePrices(raw.prices) : null;
    const stored = await readPriceMetadata(root);
    const { committed, pending } = stored.metadata ?? {};
    let selected = null;
    if (pending?.revision === state.revision && pending.settingsDigest === rawDigest) selected = pending;
    else if (committed?.revision === state.revision && committed.settingsDigest === rawDigest) selected = committed;
    else if (embedded) selected = null;
    else if (committed && committed.revision < state.revision) selected = committed;
    const prices = selected?.prices ?? embedded ?? defaultPrices();
    const hasUnmatchedMetadata = stored.status === 'valid' && !selected && !embedded && !!committed;
    return { ...state, prices, _settingsDigest: rawDigest, _pricingStatus: stored.status,
        _pricingAvailable: stored.status !== 'invalid' && !hasUnmatchedMetadata,
        _pricingMetadataActive: !!selected, _hasEmbeddedPrices: !!embedded };
}

async function readSettings(root) {
    const raw = await readJson(preferences(root), defaults);
    if (!exactKeys(raw, ['revision', 'key', 'saves', 'defaultRecall', 'disabledChatIds', 'options', 'prices', 'timeoutsMs']) || !Number.isSafeInteger(raw.revision)
        || raw.revision < 0 || !Array.isArray(raw.saves) || (raw.key !== '' && !validKey(raw.key))) {
        throw new Error('Unrecognized settings.');
    }
    const rawDigest = settingsFingerprint(raw);
    const saves = raw.saves.map(validateGrant);
    if (new Set(saves.map(x => x.chatId)).size !== saves.length) throw new Error('Ambiguous save binding.');
    if (!('defaultRecall' in raw) && !('disabledChatIds' in raw) && !('options' in raw)) {
        const state = { ...defaults(), ...raw, saves, defaultRecall: false, disabledChatIds: [], options: { ...initialOptions }, timeoutsMs: validateTimeouts(raw.timeoutsMs ?? DEFAULT_TIMEOUTS) };
        return attachPriceMetadata(root, state, raw, rawDigest);
    }
    const disabledChatIds = raw.disabledChatIds ?? [];
    if (typeof raw.defaultRecall !== 'boolean' || !Array.isArray(disabledChatIds)
        || disabledChatIds.some(id => typeof id !== 'string' || !UUID.test(id) || saves.some(s => s.chatId === id.toLowerCase()))) {
        throw new Error('Invalid save exclusions.');
    }
    const state = { ...raw, saves, disabledChatIds: [...new Set(disabledChatIds.map(id => id.toLowerCase()))],
        options: validateOptions(raw.options ?? initialOptions), timeoutsMs: validateTimeouts(raw.timeoutsMs ?? DEFAULT_TIMEOUTS) };
    return attachPriceMetadata(root, state, raw, rawDigest);
}

async function writeSettings(root, previous, next, change) {
    const core = legacySettings(next);
    const pending = { revision: next.revision, settingsDigest: settingsFingerprint(core), prices: validatePrices(next.prices) };
    const shouldWritePrices = (previous._pricingAvailable && previous._pricingStatus === 'valid') || previous._hasEmbeddedPrices
        || (previous._pricingAvailable && pricesConfigured(previous.prices)) || Object.hasOwn(change, 'prices');
    let priceWarning = null;
    let stagedPrices = false;
    if (shouldWritePrices && (previous._pricingAvailable || Object.hasOwn(change, 'prices'))) {
        try {
            const committed = { revision: previous.revision, settingsDigest: previous._settingsDigest, prices: validatePrices(previous.prices) };
            await atomicJson(pricingFile(root), { schema: 1, committed, pending });
            stagedPrices = true;
        } catch {
            priceWarning = 'Price details were not saved. Other settings were saved; refresh pricing before relying on cost estimates.';
        }
    } else if (!previous._pricingAvailable) {
        priceWarning = 'Price details could not be read. Other settings were saved without changing the price file.';
    }
    await atomicJson(preferences(root), core);
    if (stagedPrices) {
        try { await atomicJson(pricingFile(root), { schema: 1, committed: pending, pending: null }); } catch { priceWarning = 'Price details are bound to the saved settings revision, but the pricing metadata could not be compacted.'; }
    }
    return { priceWarning };
}
function effectiveGrant(state, binding) {
    if (!state.key || state.disabledChatIds.includes(binding.chatId)) return null;
    const grant = state.saves.find(item => item.chatId === binding.chatId);
    if (!grant) return state.defaultRecall ? { ...binding, ...state.options } : null;
    return grant.ownerKey === binding.ownerKey && grant.scenarioId === binding.scenarioId ? grant : null;
}

function saveMode(state, binding) {
    if (state.disabledChatIds.includes(binding.chatId)) return 'off';
    const grant = state.saves.find(item => item.chatId === binding.chatId);
    if (grant) return grant.ownerKey === binding.ownerKey && grant.scenarioId === binding.scenarioId ? 'custom' : 'binding-mismatch';
    return 'inherit';
}

function applySaveMode(state, save) {
    if (!exactKeys(save, ['chatId', 'ownerKey', 'scenarioId', 'mode', 'options']) || !['inherit', 'off', 'custom'].includes(save.mode)) {
        throw new TypeError('Invalid per-save recall settings.');
    }
    const binding = saveBinding(save);
    const previous = state.saves.find(item => item.chatId === binding.chatId);
    if (previous && (previous.ownerKey !== binding.ownerKey || previous.scenarioId !== binding.scenarioId)) throw new TypeError('Save identity changed.');
    state.saves = state.saves.filter(item => item.chatId !== binding.chatId);
    state.disabledChatIds = state.disabledChatIds.filter(id => id !== binding.chatId);
    if (save.mode === 'off') state.disabledChatIds.push(binding.chatId);
    if (save.mode === 'custom') {
        if (!state.key) throw new TypeError('Connect Voyage before setting custom recall.');
        state.saves.push({ ...binding, ...validateOptions(save.options) });
    }
}

function changeSettings(state, change) {
    if (!exactKeys(change, ['revision', 'key', 'enable', 'disable', 'setSave', 'defaultRecall', 'options', 'prices', 'timeoutsMs']) || Object.keys(change).length < 2
        || ('enable' in change && ('disable' in change || 'setSave' in change))
        || ('disable' in change && 'setSave' in change)) throw new TypeError();
    if ('key' in change) {
        if (change.key !== null && !validKey(change.key)) throw new TypeError();
        state.key = change.key ?? '';
    }
    if ('options' in change) state.options = validateOptions(change.options);
    if ('timeoutsMs' in change) state.timeoutsMs = validateTimeouts(change.timeoutsMs);
    if ('prices' in change) state.prices = validatePrices(change.prices);
    if ('defaultRecall' in change) {
        if (typeof change.defaultRecall !== 'boolean') throw new TypeError();
        state.defaultRecall = change.defaultRecall;
    }
    if ('setSave' in change) applySaveMode(state, change.setSave);
    if ('enable' in change) {
        if (!state.key) throw new TypeError();
        const grant = validateGrant(change.enable);
        state.saves = state.saves.filter(s => s.chatId !== grant.chatId);
        state.saves.push(grant);
        state.disabledChatIds = state.disabledChatIds.filter(id => id !== grant.chatId);
    }
    if ('disable' in change) {
        if (typeof change.disable !== 'string' || !UUID.test(change.disable)) throw new TypeError();
        const id = change.disable.toLowerCase();
        state.saves = state.saves.filter(s => s.chatId !== id);
        if (!state.disabledChatIds.includes(id)) state.disabledChatIds.push(id);
    }
    state.revision++;
}

const folder = (root, binding) => path.join(directory(root), 'caches', digest(JSON.stringify(binding)));
const bindingFile = dir => path.join(dir, 'binding.json');
const conflict = () => Object.assign(new Error(), { publicMessage: 'Voyage settings changed. Refresh the page and select the save again.', status: 409 });

async function observedSaves(root, seen) {
    const dir = path.join(directory(root), 'caches');
    const found = new Map();
    const names = await readdir(dir).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    for (const name of names) {
        if (!/^[0-9a-f]{64}$/.test(name)) continue;
        const item = await readJson(bindingFile(path.join(dir, name)), () => null);
        if (item && digest(JSON.stringify(saveBinding(item))) === name) found.set(name, saveBinding(item));
    }
    if (seen) found.set(digest(JSON.stringify(seen)), seen);
    return [...found.values()];
}

async function nativeSaveDetails(root, binding) {
    try {
        const native = await import(new URL('../../src/multihog/registry.js', import.meta.url));
        if (!native.getMultihogStatus(root).healthy) return null;
        const repository = native.getMultihogRepository(root);
        const row = repository.database.prepare(`SELECT c.display_name AS chatName,c.created_at AS createdAt,
            c.updated_at AS updatedAt,o.external_key AS characterName,
            json_extract(c.metadata_json,'$.multihogScenario.id') AS scenarioId,
            json_extract(c.metadata_json,'$.multihogScenario.title') AS scenarioName
            FROM chats c JOIN chat_owners o ON o.id=c.owner_id
            WHERE c.id=? AND c.deleted_at IS NULL`).get(binding.chatId);
        if (!row || row.characterName !== binding.ownerKey || row.scenarioId !== binding.scenarioId) return null;
        const safe = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : null;
        return { nativeDetailsAvailable: true, chatName: safe(row.chatName, 300), characterName: safe(row.characterName, 1024),
            scenarioName: safe(row.scenarioName, 300), createdAt: Number.isSafeInteger(row.createdAt) ? row.createdAt : null,
            updatedAt: Number.isSafeInteger(row.updatedAt) ? row.updatedAt : null };
    } catch { return null; }
}

async function readNativeActiveHistory(root, chatId, { includesCurrentInput = false } = {}) {
    const [native, benchmark] = await Promise.all([
        import(new URL('../../src/multihog/registry.js', import.meta.url)),
        import(new URL('../../public/scripts/multihog/bench-contract.js', import.meta.url)),
    ]);
    if (!native.getMultihogStatus(root).healthy) return null;
    const repository = native.getMultihogRepository(root);
    // Apply the host's physical limit before excluding hidden messages. Only
    // preparation reserves a row for an input that has not been committed yet.
    const rowLimit = includesCurrentInput ? MAX_WARM_HISTORY_ROWS : MAX_WARM_HISTORY_ROWS - 1;
    const records = repository.database.prepare(`SELECT c.id AS chatId, c.revision AS chatRevision,
            o.kind AS ownerKind, o.external_key AS ownerKey,
            json_extract(c.metadata_json,'$.multihogScenario.id') AS scenarioId,
            m.message_id AS messageId, m.ordinal, m.revision AS messageRevision, m.speaker,
            s.variant_id AS variantId, s.revision AS selectionRevision,
            v.id AS verifiedVariantId, m.payload_json AS selectedPayloadJson
        FROM chats c JOIN chat_owners o ON o.id = c.owner_id
        JOIN chat_owner_state os ON os.owner_id = c.owner_id
        LEFT JOIN chat_messages m ON m.chat_id = c.id
        LEFT JOIN multihog_variant_selection s ON s.message_id = m.message_id
        LEFT JOIN multihog_message_variants v ON v.id = s.variant_id AND v.chat_id = c.id AND v.message_id = m.message_id
        WHERE c.id = ? AND c.deleted_at IS NULL AND os.current_chat_id = c.id
        ORDER BY m.ordinal DESC LIMIT ?`).all(chatId, rowLimit).reverse();
    if (!records.length) return null;
    const first = records[0];
    if (first.ownerKind !== 'character' || !first.ownerKey || !Number.isSafeInteger(Number(first.chatRevision))) return null;
    const binding = saveBinding({ chatId: first.chatId, ownerKey: first.ownerKey, scenarioId: first.scenarioId ?? null });
    const messages = [];
    for (const record of records) {
        if (!record.messageId) continue;
        if (record.variantId && record.verifiedVariantId !== record.variantId) {
            throw Object.assign(new Error('The selected message variant could not be verified.'), { status: 409 });
        }
        let payload;
        try { payload = JSON.parse(record.selectedPayloadJson); } catch { throw Object.assign(new Error('The selected chat history could not be verified.'), { status: 409 }); }
        const extra = payload?.extra || {};
        const isGhosted = Boolean(extra.sc_ghosted);
        if ((payload?.is_system && !isGhosted) || payload?.is_hidden || payload?.is_private || payload?.private
            || extra.is_hidden || extra.is_private || extra.private || extra.streaming
            || extra.is_tool_intermediary || extra.tool_invocations || extra.multihogLevelUp
            || extra.summary || extra.is_summary || extra.summary_data
            || typeof payload?.is_user !== 'boolean' || typeof payload?.mes !== 'string' || !payload.mes.trim()) continue;
        const role = payload?.is_user === true ? 'user' : 'assistant';
        const text = role === 'assistant' ? benchmark.hideBenchTagTiming(payload.mes) : payload.mes;
        if (!text.trim()) continue;
        messages.push({ messageId: record.messageId, ordinal: Number(record.ordinal), revision: Number(record.messageRevision),
            variantId: record.variantId ?? null, selectionRevision: record.selectionRevision === null ? null : Number(record.selectionRevision),
            role, speaker: typeof payload?.name === 'string' && payload.name.trim() ? payload.name : role, text });
    }
    return { binding, chatRevision: Number(first.chatRevision), messages };
}

function normalizeWarmSnapshot(value, chatId) {
    if (!value || !Array.isArray(value.messages) || value.messages.length > MAX_WARM_HISTORY_ROWS
        || !Number.isSafeInteger(value.chatRevision) || value.chatRevision < 0) return null;
    let binding;
    try { binding = saveBinding(value.binding); } catch { return null; }
    if (binding.chatId !== chatId.toLowerCase()) return null;
    const messages = [];
    const seen = new Set();
    let previous = -1;
    for (const item of value.messages) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const { messageId, ordinal, revision, variantId, role, speaker, text } = item;
        if (!UUID.test(messageId || '') || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal <= previous
            || !Number.isSafeInteger(revision) || revision < 0
            || (variantId !== null && !UUID.test(variantId || ''))
            || (item.selectionRevision !== null && item.selectionRevision !== undefined
                && (!Number.isSafeInteger(item.selectionRevision) || item.selectionRevision < 0))
            || !['user', 'assistant'].includes(role) || typeof speaker !== 'string' || !speaker.trim()
            || typeof text !== 'string' || seen.has(messageId)) return null;
        seen.add(messageId);
        previous = ordinal;
        const clean = role === 'assistant' ? stripStandaloneChoiceMenus(text) : text;
        if (!clean.trim()) continue;
        messages.push({ messageId, occurrenceId: messageId, ordinal, sourceIndex: ordinal, revision, variantId,
            selectionRevision: item.selectionRevision ?? null, role, speaker, text: clean });
    }
    const fingerprint = digest(JSON.stringify([binding, value.chatRevision, messages.map(({ messageId, occurrenceId,
        ordinal, revision, variantId, selectionRevision, role, speaker, text }) => [messageId, occurrenceId, ordinal,
        revision, variantId, selectionRevision, role, speaker, text])]));
    return { binding, chatRevision: value.chatRevision, messages, fingerprint };
}

const localAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function directOwner(req) {
    const { headers = {}, hostname, socket, user } = req;
    return user?.profile?.admin === true && localAddresses.has(socket?.remoteAddress)
        && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)
        && !Object.keys(headers).some(name => name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-'));
}

// MultiHog also assigns a directory to accountless visitors.
function managementRoot(req) {
    const { profile, directories } = req.user || {};
    const root = directories?.root;
    if (!profile?.handle || profile.enabled === false || typeof root !== 'string' || !path.isAbsolute(root)) return null;
    if (req.session?.handle) return req.session.handle === profile.handle ? root : null;
    return directOwner(req) ? root : null;
}

function registerWarm(router, request, lastSeen, loreJobs, warmJobs, readActiveChatHistory) {
    router.post('/v1/warm', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const root = managementRoot(req);
        if (!root) return res.status(403).json({ status: 'skipped', code: 'login-required' });
        if (!exactKeys(req.body, ['chatId']) || typeof req.body.chatId !== 'string' || !UUID.test(req.body.chatId)) {
            return res.status(400).json({ status: 'skipped', code: 'invalid-chat' });
        }
        const chatId = req.body.chatId.toLowerCase();
        let snapshot;
        let settings;
        try {
            snapshot = normalizeWarmSnapshot(await readActiveChatHistory(root, chatId), chatId);
            if (!snapshot) return res.status(409).json({ status: 'skipped', code: 'save-not-active' });
            settings = await readSettings(root);
        } catch (error) {
            const status = error?.status === 409 ? 409 : 503;
            return res.status(status).json({ status: 'skipped', code: 'history-unavailable', message: 'The active selected history could not be verified.' });
        }
        lastSeen.set(root, snapshot.binding);
        const grant = effectiveGrant(settings, snapshot.binding);
        if (!settings.key || !grant) return res.json({ status: 'skipped', code: settings.key ? 'recall-not-enabled' : 'missing-credentials' });

        const key = JSON.stringify([root, snapshot.binding.chatId]);
        const fingerprint = digest(JSON.stringify([snapshot.fingerprint, settings.revision, digest(settings.key), grant]));
        let job = warmJobs.get(key);
        if (!job || job.fingerprint !== fingerprint) {
            if (job && !job.done) job.controller.abort(new DOMException('The active selected history changed.', 'AbortError'));
            const controller = new AbortController();
            job = { fingerprint, controller, subscribers: 0, done: false, promise: null };
            const captured = job;
            job.promise = (async () => {
                const binding = snapshot.binding;
                const dir = folder(root, binding);
                const ctx = context(root, binding, settings, request, controller.signal, { loreJobs });
                await remember(dir, binding);
                const prepared = await prepareHistory(ctx);
                const isCurrent = async () => {
                    await ctx.check();
                    const current = normalizeWarmSnapshot(await readActiveChatHistory(root, binding.chatId), binding.chatId);
                    return !!current && current.fingerprint === snapshot.fingerprint;
                };
                const result = await prepareRawMemoryProgress(dir, { chatId: binding.chatId, messages: snapshot.messages,
                    model: prepared.model, dimensions: prepared.dimensions, signal: controller.signal, isCurrent,
                    embed: historyEmbedder(ctx, null, prepared.dimensions, 'warm') });
                await Promise.all(ctx.usageWrites);
                return { status: result.complete ? 'complete' : 'partial', expectedGroups: result.expectedGroups,
                    completedGroups: result.completedGroups, requestedGroups: result.requestedGroups,
                    requestedChunks: result.requestedChunks, reusedGroups: result.reusedGroups, indexedMessages: result.indexedMessages };
            })().finally(() => {
                captured.done = true;
                if (warmJobs.get(key) === captured) warmJobs.delete(key);
            });
            warmJobs.set(key, job);
        }
        job.subscribers++;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            job.subscribers--;
            if (!job.done && job.subscribers === 0) job.controller.abort(new DOMException('Warmup request closed.', 'AbortError'));
        };
        const onClose = () => { if (!res.writableEnded) release(); };
        res.once?.('close', onClose);
        try {
            const result = await job.promise;
            return res.json(result);
        } catch (error) {
            if (job.controller.signal.aborted) {
                if (req.aborted || res.destroyed || res.writableEnded) return;
                return res.status(409).json({ status: 'cancelled', code: 'source-changed',
                    message: 'The active save or selected history changed. The warmup result was discarded.' });
            }
            const status = error instanceof VoyageApiError ? 502 : error?.status === 409 || error?.status === 403 ? error.status
                : error instanceof UserError ? 400 : 503;
            return res.status(status).json({ status: 'failed', code: error?.status === 409 ? 'source-changed'
                : error instanceof VoyageApiError ? error.faultCode : 'warmup-unavailable',
            message: error?.publicMessage || (error instanceof UserError || error instanceof VoyageApiError
                ? error.message : 'Voyage history preparation is unavailable.') });
        } finally {
            res.removeListener?.('close', onClose);
            release();
        }
    });
}

async function settingsView(root, state, lastSeen, lastRecall) {
    const bindings = await observedSaves(root, lastSeen);
    const byId = new Map(bindings.map(binding => [binding.chatId, binding]));
    for (const grant of state.saves) if (!byId.has(grant.chatId)) byId.set(grant.chatId, saveBinding(grant));
    const details = new Map(await Promise.all([...byId.values()].map(async binding => [binding.chatId, await nativeSaveDetails(root, binding)])));
    const saves = [...byId.values()].map(binding => {
        const grant = state.saves.find(item => item.chatId === binding.chatId);
        const mode = saveMode(state, binding);
        return { ...binding, ...(details.get(binding.chatId) ?? {}), mode, ...(mode === 'custom' && grant ? { options: {
            preset: grant.preset ?? inferredPreset(grant), model: grant.model, memoryBudget: grant.memoryBudget,
            rerankModel: grant.rerankModel ?? null, dimensions: grant.dimensions ?? DIMENSIONS,
            rerankTopK: grant.rerankTopK ?? 12, rerankTruncation: grant.rerankTruncation ?? false,
        } } : {}) };
    });
    const lookup = lastRecall?.result;
    const summary = lookup ? { status: lookup.status, code: lookup.code, message: lookup.message,
        returnedPassageCount: Array.isArray(lookup.returnedPassages) ? lookup.returnedPassages.length : null } : null;
    return { revision: state.revision, hasKey: !!state.key, saves, defaultRecall: !!state.key && state.defaultRecall,
        recallPreference: state.defaultRecall, options: state.options, prices: state.prices, pricesAvailable: state._pricingAvailable,
        timeoutsMs: state.timeoutsMs,
        ...(state._pricingAvailable ? {} : { priceWarning: 'Saved pricing details are unavailable; cost estimates may be incomplete.' }),
        disabledChatIds: state.disabledChatIds, lastRecall: summary,
        bindings: [...byId.values()].map(binding => ({ ...binding, ...(details.get(binding.chatId) ?? {}) })),
        lastSeen: lastSeen ?? null, models: MODELS, rerankModels };
}

function localActionAllowed(action, body) {
    if (action === 'view' || action === 'history.preference') return true;
    if (action === 'lore.select') return Array.isArray(body.bookIds) && body.bookIds.length === 0;
    return /^(text|visual)\.(put|remove|read|export|clear|configure)$/.test(action);
}

function saveStatus(settings, binding, lastLookup, lastDiagnostic = null) {
    const grant = effectiveGrant(settings, binding);
    const mode = saveMode(settings, binding);
    const eligible = !settings.key ? 'missing-key' : mode === 'off' ? 'disabled'
        : mode === 'binding-mismatch' ? 'binding-mismatch' : grant ? 'enabled' : 'not-enabled';
    const lookup = lastLookup?.result ?? null;
    return { connection: settings.key ? 'connected' : 'disconnected', eligibility: eligible, mode,
        effective: grant ? { preset: grant.preset ?? inferredPreset(grant), model: grant.model,
            memoryBudget: grant.memoryBudget, rerankModel: grant.rerankModel ?? null, dimensions: grant.dimensions ?? DIMENSIONS,
            rerankTopK: grant.rerankTopK ?? 12, rerankTruncation: grant.rerankTruncation ?? false } : null,
        lastLookup: lookup, lastLookupAt: lastLookup?.finishedAt ?? null,
        lastDiagnostic,
        settingsRevision: lastLookup?.revision ?? null,
        stale: !!lastLookup && lastLookup.revision !== settings.revision,
        outcomeBasis: 'Voyage passages returned to the host extension. Host acceptance is not reported.' };
}

function localBindingMatches(left, right) {
    try { return JSON.stringify(saveBinding(left)) === JSON.stringify(saveBinding(right)); } catch { return false; }
}

const usageFile = ctx => path.join(ctx.dir, 'usage.json');
async function recordUsage(ctx, model, operation, elapsedMs, tokens, failed) {
    try {
        await serialized(usageFile(ctx), async () => {
            const previous = await readJson(usageFile(ctx), () => ({ schema: 1, operations: {} }));
            if (previous?.schema !== 1 || !exactKeys(previous, ['schema', 'operations']) || !exactKeys(previous.operations, Object.keys(previous.operations))) return;
            if (typeof model !== 'string' || !PRICE_MODELS.includes(model)
            || !['embeddings', 'contextualized embeddings', 'multimodal embeddings', 'rerank'].includes(operation)) return;
            const safeTokens = Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null;
            const key = model + '|' + operation;
            const current = previous.operations[key] ?? { model, operation, requests: 0, failures: 0, tokens: 0, unknownTokenRequests: 0, latencyMs: 0, lastLatencyMs: 0, lastAt: null };
            if (!Number.isSafeInteger(current.requests) || !Number.isSafeInteger(current.tokens)) return;
            current.requests++;
            if (failed) current.failures++;
            if (safeTokens === null) current.unknownTokenRequests++;
            else current.tokens += safeTokens;
            current.latencyMs += Math.max(0, Math.round(elapsedMs));
            current.lastLatencyMs = Math.max(0, Math.round(elapsedMs));
            current.lastAt = new Date().toISOString();
            previous.operations[key] = current;
            await atomicJson(usageFile(ctx), previous);
        });
    } catch {
        // Metrics never affect save or provider operations.
    }
}
async function usageView(ctx, prices) {
    try {
        const value = await readJson(usageFile(ctx), () => ({ schema: 1, operations: {} }));
        if (value?.schema !== 1 || !exactKeys(value, ['schema', 'operations']) || !exactKeys(value.operations, Object.keys(value.operations))) {
            return { available: false, requests: 0, tokens: null, estimatedCostUsd: null, operations: {}, message: 'Usage totals are unavailable.' };
        }
        let requests = 0, failures = 0, tokens = 0, unknownTokenRequests = 0, unpricedRequests = 0, cost = 0, latencyMs = 0;
        for (const [key, row] of Object.entries(value.operations)) {
            if (key !== row.model + '|' + row.operation || !Number.isSafeInteger(row.requests) || row.requests < 0
                || !Number.isSafeInteger(row.failures) || row.failures < 0 || !Number.isSafeInteger(row.tokens) || row.tokens < 0
                || !Number.isSafeInteger(row.unknownTokenRequests) || row.unknownTokenRequests < 0 || row.unknownTokenRequests > row.requests
                || !Number.isSafeInteger(row.latencyMs) || row.latencyMs < 0) {
                return { available: false, requests: 0, tokens: null, estimatedCostUsd: null, operations: {}, message: 'Usage totals are unavailable.' };
            }
            requests += row.requests; failures += row.failures; tokens += row.tokens; latencyMs += row.latencyMs;
            unknownTokenRequests += row.unknownTokenRequests;
            const price = prices.byModel[row.model];
            if (row.tokens && typeof price !== 'number') unpricedRequests += row.requests - row.unknownTokenRequests;
            else if (typeof price === 'number') cost += row.tokens * price / 1_000_000;
        }
        const reported = requests - unknownTokenRequests;
        const knownCostUsd = requests && reported === unpricedRequests ? null : Number(cost.toFixed(8));
        return { available: true, requests, failures, tokens: unknownTokenRequests ? null : tokens,
            knownTokens: requests && !reported ? null : tokens, unknownTokenRequests, unpricedRequests, knownCostUsd,
            estimatedCostUsd: unknownTokenRequests || unpricedRequests ? null : knownCostUsd,
            latencyMs, averageLatencyMs: requests ? Math.round(latencyMs / requests) : 0,
            operations: value.operations, currency: 'USD', priceBasis: 'user-configured USD per million provider-reported tokens' };
    } catch {
        return { available: false, requests: 0, tokens: null, estimatedCostUsd: null, operations: {}, message: 'Usage totals are unavailable.' };
    }
}

async function remember(dir, binding) {
    await serialized(dir, async () => {
        const file = bindingFile(dir);
        const known = await readJson(file, () => null);
        if (!known) await atomicJson(file, binding);
        else if (JSON.stringify(saveBinding(known)) !== JSON.stringify(binding)) throw conflict();
    });
}

function context(root, binding, settings, request, signal, { localOnly = false, isKnown = async () => true, loreJobs, deadlineAtMs = null } = {}) {
    const effective = effectiveGrant(settings, binding);
    if (!effective && !localOnly) throw Object.assign(new Error(), { status: 403, publicMessage: 'Configure Voyage and enable recall for this save first.' });
    const grant = effective ?? { ...binding, ...settings.options };
    const { revision, key } = settings;
    async function check() {
        signal.throwIfAborted();
        const current = await readSettings(root);
        if (current.revision !== revision || current.key !== key) throw conflict();
        if (localOnly) {
            if (!(await isKnown())) throw conflict();
        } else if (!effectiveGrant(current, binding)) throw conflict();
        signal.throwIfAborted();
    }
    const ctx = { binding, userRoot: root, dir: folder(root, binding), grant, signal, check, revision, key,
        timeoutsMs: settings.timeoutsMs ?? DEFAULT_TIMEOUTS,
        deadlineAtMs: Number.isSafeInteger(deadlineAtMs) ? deadlineAtMs : null,
        localOnly, credentialId: digest(key), usageWrites: [], client: null };
    async function send(url, options) {
        await check();
        if (localOnly || !key || !effectiveGrant(await readSettings(root), binding)) {
            throw Object.assign(new Error(), { status: 403, publicMessage: 'Connect Voyage and enable this save before sending data to the provider.' });
        }
        const combined = options.signal ? AbortSignal.any([signal, options.signal]) : signal;
        combined.throwIfAborted();
        return request(url, { ...options, signal: combined });
    }
    ctx.onUsage = ({ operation, model, tokens, elapsedMs, failed }) => {
        ctx.usageWrites.push(recordUsage(ctx, model, operation, elapsedMs, tokens, failed));
    };
    ctx.send = send;
    ctx.client = createVoyageClient(key, { request: send, onUsage: ctx.onUsage });
    ctx.snapshot = jobId => snapshot(ctx, jobId);
    ctx.publish = replacement => publish(ctx, replacement);
    ctx.loreJobs = loreJobs;
    ctx.backgroundLore = jobSignal => context(root, binding, settings, request, jobSignal, { isKnown, loreJobs });
    return ctx;
}

function registerPage(router) {
    const entries = {
        '/manage': ['text/html', 'manage.html'],
        '/workspace.js': ['application/javascript', 'workspace.js'],
        '/workspace.css': ['text/css', 'workspace.css'],
    };
    for (const [route, [type, file]] of Object.entries(entries)) {
        router.get(route, async (req, res) => {
            res.set('Cache-Control', 'no-store');
            if (!managementRoot(req)) return res.sendStatus(403);
            if (route === '/manage' && req.path === '/manage/') return res.redirect(308, '../manage');
            try {
                const bytes = await readFile(path.join(import.meta.dirname, file));
                return res.set('Content-Security-Policy', 'default-src \'none\'; script-src \'self\'; style-src \'self\'; img-src data: blob:; connect-src \'self\'; frame-ancestors \'self\'; base-uri \'none\'')
                    .type(type).send(bytes);
            } catch { return res.sendStatus(503); }
        });
    }
}

function workspaceFault(error) {
    if (error instanceof VoyageApiError || error instanceof UserError) return error.message;
    return error.publicMessage || 'Could not update the Voyage index. Verify the save, model and file permissions.';
}

function taskList(tasks, ctx) {
    return [...tasks.values()].filter(job => job.dir === ctx.dir && job.revision === ctx.revision)
        .map(({ layer, status, message }) => ({ layer, status, message }));
}

// Only explicit local builds outlive their HTTP response. Never queue provider submissions or replay after restart.
function startBuild(tasks, ctx, body, runner) {
    const layer = body.action.split('.')[0];
    const name = ctx.dir + ':' + layer;
    if (tasks.get(name)?.status === 'running') {
        throw Object.assign(new Error(), { publicMessage: 'This index is already rebuilding. Refresh its progress.' });
    }
    const job = { dir: ctx.dir, layer, status: 'running', revision: ctx.revision, message: 'Rebuilding in the background. Refresh to check progress.' };
    const stop = new AbortController();
    job.stop = stop;
    tasks.set(name, job);
    job.promise = runner(stop.signal).then(() => {
        job.status = 'done';
        job.message = 'The replacement index is ready.';
    }, error => {
        job.status = stop.signal.aborted ? 'cancelled' : 'failed';
        job.message = stop.signal.aborted ? 'Stopped. Refresh to see the active model and any saved progress.' : workspaceFault(error);
    });
}

function registerWorkspace(router, request, lastSeen, lastRecallBySave, tasks, loreJobs) {
    router.post('/v1/workspace', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const root = managementRoot(req);
        if (!root) return res.status(403).json({ message: 'Sign in to manage Voyage.' });
        const controller = new AbortController();
        res.once?.('close', () => { if (!res.writableEnded) controller.abort(); });
        try {
            const body = req.body;
            const binding = saveBinding(body?.binding ?? {});
            const settings = await readSettings(root);
            if (body.revision !== settings.revision) throw conflict();
            const dir = folder(root, binding);
            const known = await readJson(bindingFile(dir), () => lastSeen.get(root));
            if (!localBindingMatches(known, binding)) {
                return res.status(403).json({ message: 'Open the save and use Send before managing its index.' });
            }
            await remember(dir, binding);
            const granted = !!effectiveGrant(settings, binding);
            if (!granted && !localActionAllowed(body.action, body)) {
                return res.status(403).json({ message: 'Connect Voyage and enable recall for this save before running provider-backed actions.' });
            }
            const knownNow = async () => {
                const saved = await readJson(bindingFile(dir), () => null);
                return localBindingMatches(saved, binding);
            };
            const ctx = context(root, binding, settings, request, controller.signal, { localOnly: !granted, isKnown: knownNow, loreJobs });
            const saveId = digest(JSON.stringify(binding));
            // Text batches pin the text snapshot only. An unrelated image edit cannot invalidate that snapshot.
            ctx.version = typeof body.version === 'string' ? body.version.replace(/-v[0-9]+$/u, '') : body.version;
            const action = body.action;
            if (typeof action !== 'string') return res.status(400).json({ message: 'Choose a Voyage workspace action.' });
            let result;
            if (action === 'task.cancel') {
                const job = tasks.get(ctx.dir + ':' + body.layer);
                if (job?.status === 'running') job.stop.abort();
            } else if (body.background === true && /^(history|text|visual)\.(migrate|resume)$/.test(action)) {
                startBuild(tasks, ctx, body, async signal => {
                    const background = context(root, binding, settings, request, signal);
                    background.version = body.version;
                    if (action.startsWith('history.')) await historyAction(background, body);
                    else await libraryAction(background, body);
                });
            } else if (action === 'compare') result = await compare(ctx, body);
            else if (action === 'lore.select') result = await selectLore(ctx, body);
            else if (/^history\./.test(action)) await historyAction(ctx, body);
            else if (/^(text|visual)\./.test(action)) result = await libraryAction(ctx, body);
            else if (/^(batch|file)\./.test(action)) result = await batchAction(ctx, body);
            else if (action !== 'view') return res.status(400).json({ message: 'Choose a Voyage workspace action.' });
            await Promise.all(ctx.usageWrites);
            const [library, batches, history, lore, usage] = await Promise.all([
                libraryView(ctx), batchView(ctx), historyView(ctx), loreView(ctx), usageView(ctx, settings.prices),
            ]);
            await ctx.check();
            const lastLookup = lastRecallBySave.get(root)?.get(saveId) ?? null;
            const lastDiagnostic = await latestRecallDiagnostic(dir);
            const details = await nativeSaveDetails(root, binding);
            return res.json({ library, batches, history, lore, usage, status: { ...saveStatus(settings, binding, lastLookup, lastDiagnostic), ...(details ?? {}) },
                tasks: taskList(tasks, ctx), result: result ?? null });
        } catch (error) {
            if (controller.signal.aborted) return;
            const message = error instanceof VoyageApiError || error instanceof UserError ? error.message : error.publicMessage;
            const status = error instanceof VoyageApiError ? 502 : error.status === 409 || error.status === 403 ? error.status
                : message || error instanceof TypeError ? 400 : 503;
            return res.status(status).json({ message: message || 'Cannot open this Voyage workspace. Verify the save, index and file permissions.' });
        }
    });
}

export function createPlugin({ request = fetch, readActiveChatHistory = readNativeActiveHistory } = {}) {
    // One transient status per authenticated account. An older lookup may finish after a newer one.
    const tasks = new Map();
    const loreJobs = createLoreJobs();
    const lastSeen = new Map();
    const lastRecall = new Map();
    const lastRecallBySave = new Map();
    const warmJobs = new Map();
    function register(router, method) {
        router[method]('/v1/settings', async (req, res) => {
            res.set('Cache-Control', 'no-store');
            const root = managementRoot(req);
            if (!root) return res.status(403).json({ error: 'login_required', message: 'Sign in to read or update Voyage settings.' });
            try {
                return await serialized(directory(root), async () => {
                    const state = await readSettings(root);
                    let priceWarning = null;
                    if (method === 'post') {
                        if (req.body?.revision !== state.revision) return res.status(409).json({ error: 'reload_settings', message: 'Settings changed. Reload the current values, then review whether to reapply your draft. No settings were changed.',
                            current: await settingsView(root, state, lastSeen.get(root), lastRecall.get(root)) });
                        const previous = structuredClone(state);
                        let change = req.body;
                        try {
                            if (req.body?.setSave) {
                                const candidate = saveBinding(req.body.setSave);
                                const known = await observedSaves(root, lastSeen.get(root));
                                if (!known.some(binding => localBindingMatches(binding, candidate))) {
                                    return res.status(403).json({ error: 'save_not_observed', message: 'Open the selected save and use Send before changing its per-save setting.' });
                                }
                                const raw = req.body.setSave;
                                change = { ...req.body, setSave: { chatId: raw.chatId, ownerKey: raw.ownerKey, scenarioId: raw.scenarioId,
                                    mode: raw.mode, ...('options' in raw ? { options: raw.options } : {}) } };
                            }
                            changeSettings(state, change);
                        } catch { return res.status(400).json({ error: 'invalid_settings', message: 'Check the Voyage key, save selection, model and budget in settings.' }); }
                        ({ priceWarning } = await writeSettings(root, previous, state, change));
                        lastRecall.delete(root);
                    }
                    const visible = method === 'post' ? await readSettings(root) : state;
                    const view = await settingsView(root, visible, lastSeen.get(root), lastRecall.get(root));
                    if (priceWarning)view.priceWarning = priceWarning;
                    return res.json(view);
                });
            } catch { return res.status(503).json({ error: 'settings_unavailable', message: 'Voyage settings are unavailable. Check the saved configuration and file access.' }); }
        });
    }

    function registerConnectionTest(router) {
        router.post('/v1/test', async (req, res) => {
            res.set('Cache-Control', 'no-store');
            const root = managementRoot(req);
            if (!root) return res.status(403).json({ status: 'failed', code: 'login_required', message: 'Sign in to test the saved connection.' });
            if (!exactKeys(req.body, ['revision', 'confirmed']) || !Number.isSafeInteger(req.body.revision)
                || req.body.confirmed !== true) return res.status(400).json({ status: 'failed', code: 'confirmation_required', message: 'Confirm the connection test and refresh settings first.' });
            let settings;
            try { settings = await readSettings(root); } catch { return res.status(503).json({ status: 'failed', code: 'settings_unavailable', message: 'The saved connection settings could not be read.' }); }
            if (req.body.revision !== settings.revision) return res.status(409).json({ status: 'failed', code: 'settings_changed', message: 'Settings changed before the connection test began. Refresh and review them.' });
            if (!settings.key) return res.status(400).json({ status: 'failed', code: 'missing_key', message: 'Save a Voyage API key before testing the connection.' });
            const started = performance.now();
            const controller = new AbortController();
            const timeout = AbortSignal.timeout(15000);
            const signal = AbortSignal.any([controller.signal, timeout]);
            res.once?.('close', () => { if (!res.writableEnded)controller.abort(); });
            try {
                const client = createVoyageClient(settings.key, { request, timeoutMs: 15000 });
                const result = await client.embeddings({ input: ['Synthetic Voyage connection test.'], model: 'voyage-4', input_type: 'query' }, { signal });
                const vector = result.data?.length === 1 ? result.data[0]?.embedding : null;
                if (!Array.isArray(vector) || vector.length !== 1024 || !vector.every(Number.isFinite) || !vector.some(value => value !== 0)) {
                    throw Object.assign(new Error(), { faultCode: 'invalid-response' });
                }
                const current = await readSettings(root);
                if (current.revision !== settings.revision || current.key !== settings.key) return res.status(409).json({ status: 'failed', code: 'settings_changed', message: 'Settings changed during the test. The result was discarded.' });
                const totalTokens = result.usage?.total_tokens;
                return res.json({ status: 'passed', model: 'voyage-4', elapsedMs: Math.round(performance.now() - started),
                    usage: { totalTokens: Number.isSafeInteger(totalTokens) && totalTokens >= 0 ? totalTokens : null } });
            } catch (error) {
                const current = await readSettings(root).catch(() => null);
                if (!current || current.revision !== settings.revision || current.key !== settings.key) return res.status(409).json({ status: 'failed', code: 'settings_changed', message: 'Settings changed during the test. Refresh and review them.' });
                const codes = new Set(['unauthorized', 'forbidden', 'rate-limited', 'bad-request', 'service-error', 'http-error', 'timeout', 'transport', 'invalid-response', 'configuration', 'aborted']);
                const code = codes.has(error?.faultCode) ? error.faultCode : 'transport';
                const messages = { unauthorized: 'Voyage rejected the saved key. Check the key without sharing it.', forbidden: 'The account lacks access to the test model.',
                    'rate-limited': 'Voyage rate-limited the test. Check account usage and retry later.', 'bad-request': 'Voyage rejected the synthetic test request.',
                    'service-error': 'Voyage is temporarily unavailable. Retry later.', 'http-error': 'Voyage returned an HTTP error. Check connection and account access.',
                    timeout: 'The connection test timed out. Check network access and retry.', 'transport': 'Could not reach Voyage. Check network access and retry.',
                    'invalid-response': 'Voyage returned an invalid test response.', 'configuration': 'The saved connection configuration is invalid.',
                    aborted: 'The connection test was cancelled.' };
                return res.status(502).json({ status: 'failed', code, message: messages[code] });
            }
        });
    }

    async function provideNarratorRecall(input) {
        let report, activeAttempt, diagnosticDir = null, diagnosticWrite = Promise.resolve();
        const startedAt = Date.now();
        const startedAtMs = startedAt;
        const runId = typeof input?.runId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(input.runId) ? input.runId : randomUUID();
        const telemetry = { stage: 'eligibility', startedAtMs, configuredBudget: null, allowedBudget: null, eligibleCandidates: null,
            retrievedCandidates: null, deduplicatedCandidates: null, cappedCandidates: null, fittedPassages: null,
            excludedOversize: null, cache: null, stageMs: {} };
        const flushDiagnostics = async () => { await diagnosticWrite.catch(() => {}); };
        try {
            const { userRoot, signal } = input;
            if (typeof userRoot !== 'string' || !path.isAbsolute(userRoot) || signal.aborted) return null;
            const binding = saveBinding(input);
            const saveId = digest(JSON.stringify(binding));
            diagnosticDir = folder(userRoot, binding);
            const attempt = { revision: null, finishedAt: null, result: { status: 'pending', code: 'retrieving', message: 'Looking up Voyage memories.' } };
            activeAttempt = attempt;
            let bySave = lastRecallBySave.get(userRoot);
            if (!bySave) { bySave = new Map();lastRecallBySave.set(userRoot, bySave); }
            bySave.set(saveId, attempt);
            const sourceRows = hostProjectionRows(input);
            if (!sourceRows) {
                report = result => {
                    attempt.result = result;attempt.finishedAt = new Date().toISOString();
                    const diagnostic = safeRecallDiagnostic({ ...result, stage: 'eligibility', startedAtMs, returnedPassages: 0, elapsedMs: Date.now() - startedAt }, runId);
                    try { input.reportDiagnostic?.(diagnostic); } catch { /* Optional host diagnostics never affect Send. */ }
                    diagnosticWrite = diagnosticWrite.then(() => saveRecallDiagnostic(diagnosticDir, diagnostic)).catch(() => {});
                };
                report({ status: 'skipped', code: 'not-eligible', message: 'The selected history could not be verified.' });
                lastRecall.set(userRoot, attempt);
                lastSeen.delete(userRoot);
                await flushDiagnostics();
                return null;
            }
            lastSeen.set(userRoot, binding);
            lastRecall.set(userRoot, attempt);
            report = result => {
                attempt.result = result;
                const diagnostic = safeRecallDiagnostic({ ...telemetry, ...(result?.diagnostic ?? {}), code: result?.code ?? result?.diagnostic?.code,
                    returnedPassages: Array.isArray(result?.returnedPassages) ? result.returnedPassages.length : result?.diagnostic?.returnedPassages ?? 0,
                    elapsedMs: result?.diagnostic?.elapsedMs ?? Date.now() - startedAt }, runId);
                telemetry.stage = diagnostic.stage;
                telemetry.configuredBudget = diagnostic.configuredBudget;
                telemetry.allowedBudget = diagnostic.allowedBudget;
                telemetry.eligibleCandidates = diagnostic.eligibleCandidates;
                telemetry.retrievedCandidates = diagnostic.retrievedCandidates;
                telemetry.deduplicatedCandidates = diagnostic.deduplicatedCandidates;
                telemetry.cappedCandidates = diagnostic.cappedCandidates;
                telemetry.fittedPassages = diagnostic.fittedPassages;
                telemetry.excludedOversize = diagnostic.excludedOversize;
                telemetry.cache = diagnostic.cache;
                telemetry.stageMs = diagnostic.stageMs;
                const complete = result?.status !== 'pending' && result?.code !== 'retrieving';
                if (complete)attempt.finishedAt = new Date().toISOString();
                try { input.reportDiagnostic?.(diagnostic); } catch { /* Optional host diagnostics never affect Send. */ }
                diagnosticWrite = diagnosticWrite.then(() => saveRecallDiagnostic(diagnosticDir, diagnostic)).catch(() => {});
            };
            const settings = await readSettings(userRoot);
            attempt.revision = settings.revision;
            const grant = effectiveGrant(settings, binding);
            if (!grant) {
                report(settings.key
                    ? { status: 'skipped', code: 'disabled', message: 'Voyage recall is disabled or unavailable for this save.' }
                    : { status: 'skipped', code: 'missing-credentials', message: 'Configure a Voyage API key to enable recall.' });
                await flushDiagnostics();
                return null;
            }
            telemetry.stage = 'eligibility';
            telemetry.configuredBudget = grant.memoryBudget;
            telemetry.allowedBudget = Number.isSafeInteger(input.maxTokens) ? Math.min(input.maxTokens, grant.memoryBudget) : grant.memoryBudget;
            telemetry.eligibleCandidates = Math.max(0, sourceRows.length - 3);
            report({ status: 'pending', code: 'retrieving', diagnostic: { ...telemetry, returnedPassages: 0, elapsedMs: Date.now() - startedAt }, returnedPassages: [] });
            const ctx = context(userRoot, binding, settings, request, signal, { loreJobs, deadlineAtMs: input.deadlineAtMs });
            await remember(ctx.dir, binding);
            // If history fails after eligibility, independently verify the selected
            // save and its current rows before returning any library passages.
            ctx.confirmSource = async () => {
                const fresh = normalizeWarmSnapshot(await readActiveChatHistory(userRoot, binding.chatId,
                    { includesCurrentInput: true }), binding.chatId);
                if (!fresh || fresh.chatRevision !== input.chatRevision || !localBindingMatches(fresh.binding, binding)) return false;
                // The host's separate byte allowance may shorten the captured suffix.
                const n = sourceRows.length;
                const current = fresh.messages.slice(-n);
                return n > 0 && current.length === n && sourceRows.every((row, i) =>
                    ['messageId', 'ordinal', 'revision', 'variantId', 'role', 'speaker', 'text'].every(key => row[key] === current[i][key]));
            };
            const passages = await recall(ctx, input, sourceRows, report, telemetry);
            // Usage writes are best effort and stay off the Send return path after final scope checks.
            if (!attempt.finishedAt)report({ status: passages ? 'success' : 'empty', code: passages ? 'recall-added' : 'no-matches', returnedPassages: [] });
            await flushDiagnostics();
            return passages;
        } catch (error) {
            if (input?.signal?.aborted || error.status === 409) {
                const hostTimeout = input?.signal?.aborted && input.signal.reason?.name === 'TimeoutError';
                report?.({ status: hostTimeout ? 'failed' : 'skipped', code: hostTimeout ? 'timeout' : input?.signal?.aborted ? 'cancelled' : 'settings-changed',
                    message: hostTimeout ? 'Voyage recall reached the host send deadline. No memory was added.' : 'The turn was cancelled or Voyage settings changed. No memory was added.',
                    diagnostic: { ...telemetry, elapsedMs: Date.now() - startedAt } });
                await flushDiagnostics();
                return null;
            }
            report?.({ status: 'failed', code: 'recall-failed', message: 'Voyage recall failed. Check settings and local cache access.',
                diagnostic: { ...telemetry, elapsedMs: Date.now() - startedAt } });
            if (activeAttempt && !activeAttempt.finishedAt)activeAttempt.finishedAt = new Date().toISOString();
            await flushDiagnostics();
            // Recall is optional. A rejected response or invalid local state must leave native Send usable.
            return null;
        }
    }
    return { init(router) {
        registerPage(router);
        registerWorkspace(router, request, lastSeen, lastRecallBySave, tasks, loreJobs);
        registerWarm(router, request, lastSeen, loreJobs, warmJobs, readActiveChatHistory);
        registerConnectionTest(router);
        register(router, 'get');
        register(router, 'post');
    },
    provideNarratorRecall,
    async exit() {
        for (const job of tasks.values()) job.stop.abort();
        for (const job of warmJobs.values()) job.controller.abort(new DOMException('Voyage connector stopped.', 'AbortError'));
        await Promise.allSettled([loreJobs.close(), ...[...tasks.values()].map(job => job.promise),
            ...[...warmJobs.values()].map(job => job.promise)]);
        tasks.clear();
        warmJobs.clear();
        lastSeen.clear();
        lastRecall.clear();
        lastRecallBySave.clear();
    },
    };
}
export const { init, provideNarratorRecall, exit } = createPlugin();
