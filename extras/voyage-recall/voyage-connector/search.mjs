import { createVoyageRecallService } from '../src/service/voyage-recall.js';
import { operate } from '../src/service/voyage/service.mjs';
import { recallStatusCode, reportVoyageStatus } from '../src/service/voyage/status.mjs';
import { prepareHistory, previewHistory, historyView, historyEmbedder, historyIsCurrent, historySources, rankHistory, readPreferences } from './history.mjs';
import { referenceCandidates, referenceVersion } from './library.mjs';
import { loreCandidates, scheduleLore } from './lorebooks.mjs';

export const rerankModels = [null, 'rerank-3-lite', 'rerank-3', 'rerank-2.5', 'rerank-2.5-lite',
    'rerank-2', 'rerank-2-lite', 'rerank-1', 'rerank-lite-1'];

export function searchQuery(text, rows) {
    if (text.length > 200 && !/\b(they|there|that|it|him|her|this|them|again)\b/i.test(text)) return text;
    const recent = rows.slice(-3, -1).map(row =>
        row.speaker.slice(0, 80) + ': ' + row.text.slice(-380).toWellFormed());
    const suffix = '\nRecent conversation for context:\n' + recent.join('\n');
    return recent.length && text.length + suffix.length <= 6000 ? text + suffix : text;
}

function operationDeadline(ctx, configuredMs) {
    const hostRemaining = Number.isSafeInteger(ctx.deadlineAtMs) ? Math.max(0, ctx.deadlineAtMs - Date.now()) : Infinity;
    const timeoutMs = Math.min(configuredMs ?? Infinity, hostRemaining);
    if (!Number.isFinite(timeoutMs)) return ctx.signal;
    return AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.max(1, timeoutMs))]);
}

async function retrieveHistory(ctx, input, sourceRows, query, startReferences, preferences, onProgress) {
    const { chatId, scenarioId } = ctx.binding;
    let candidates = [];
    let model, dimensions, revision, indexedGroups = 0, memoryGroupCount = 0, memoryExpectedGroupCount = 0,
        reusedMemoryGroups = 0, historyComplete = true, cache;
    const service = createVoyageRecallService({
        timeoutMs: null,
        async resolveScope() {
            const prepared = await prepareHistory(ctx);
            model = prepared.model;
            dimensions = prepared.dimensions;
            return { enabled: true, userRoot: input.userRoot, chatId, scenarioId: scenarioId ?? 'native-chat',
                gameId: chatId, scopeId: chatId, audienceId: 'narrator' };
        },
        async retrieve({ binding, turn, sourceDigest, messages, sources, signal }) {
            startReferences();
            const embed = historyEmbedder({ ...ctx, signal }, null, dimensions, 'send');
            const result = await operate(ctx.dir, 'retrieve', {
                gameId: chatId, scopeId: chatId, chatKey: chatId, query, messages,
            }, embed, {
                signal, expectedModel: model, isCurrent: async () => { await ctx.check(); return true; },
                sourceKeys: historySources(ctx.binding, sources),
                rankHistory: (memory, rows, vector) => rankHistory(memory, rows, vector, preferences),
                persistPartialRawMemory: true,
                historyDimensions: dimensions,
                historyDeadlineMs: Math.max(25, (Number.isSafeInteger(ctx.deadlineAtMs) ? ctx.deadlineAtMs - Date.now() : 10000) - 350),
                historyEarlyDeadlineMs: 800,
                historyConcurrency: 2,
                onRawMemoryProgress: onProgress,
            });
            revision = result.revision;
            candidates = result.memories;
            indexedGroups = Number.isSafeInteger(result.indexedGroups) ? result.indexedGroups : 0;
            memoryGroupCount = Number.isSafeInteger(result.memoryGroupCount) ? result.memoryGroupCount : null;
            memoryExpectedGroupCount = Number.isSafeInteger(result.memoryExpectedGroupCount) ? result.memoryExpectedGroupCount : memoryGroupCount;
            historyComplete = result.historyComplete !== false;
            reusedMemoryGroups = Number.isSafeInteger(result.reusedMemoryGroups) ? result.reusedMemoryGroups : null;
            const current = await historyView(ctx);
            const groups = current.cache?.passageGroups ?? null;
            cache = { passageGroups: memoryExpectedGroupCount, indexedMessages: result.indexedMessages ?? null, indexedGroups,
                reusedGroups: reusedMemoryGroups, reuseRate: memoryGroupCount ? Number((reusedMemoryGroups / memoryGroupCount).toFixed(4)) : null,
                previouslyCommittedGroups: groups };
            return { binding, turn, sourceDigest, memories: candidates };
        },
    });
    // First validate every source against the selected variant. Only the final combined fit may publish.
    const historyStarted = performance.now();
    // Bound the entire history stage, including query embedding. Keep time for
    // independently authorized results, final fitting and source checks.
    const remaining = Number.isSafeInteger(ctx.deadlineAtMs) ? ctx.deadlineAtMs - Date.now() : 10000;
    const historySignal = operationDeadline(ctx, Math.max(1, remaining - Math.min(250, Math.ceil(remaining / 3))));
    const verified = await service.provideNarratorRecall({
        ...input, signal: historySignal, chatId, sourceRows, memoryBudget: ctx.grant.memoryBudget, fitsWithin: () => true,
    });
    const rows = (verified.contributions[0]?.sources ?? []).map(source => {
        const item = candidates.find(c => c.sourceId === source.sourceId && c.part === source.part);
        const prefix = item.part > 0 ? item.speaker + ' (' + item.role + ', continued): ' : '';
        return { title: item.source, text: prefix + item.text, historyKey: item.historyKey, preferred: item.preferred };
    });
    const interrupted = historySignal.aborted && !ctx.signal.aborted && verified.reason === 'cancelled';
    const providerFailure = verified.reason === 'retrieval-failed'
        && ['timeout', 'service-error', 'transport'].includes(verified.faultCode);
    return { rows, verified, model, dimensions, revision, cache, indexedGroups, complete: historyComplete,
        unavailable: interrupted || providerFailure,
        elapsedMs: Math.round(performance.now() - historyStarted) };
}

// Alternating ranks reserves room for both corpora without comparing unrelated vector scores.
function merge(memories, references, lore = []) {
    const interleaved = [];
    for (let i = 0; i < Math.max(memories.length, references.length, lore.length); i++) {
        for (const row of [memories[i], references[i], lore[i]]) {
            if (row) interleaved.push(row);
        }
    }
    // The mixed pool has its own cutoff. Keep each tier interleaved until it is full.
    const pool = [];
    const seen = new Set();
    let duplicates = 0, capped = 0, unique = 0;
    for (const row of byPreference(interleaved)) {
        if (seen.has(row.text)) { duplicates++;continue; }
        seen.add(row.text);
        unique++;
        const sourceType = row.id?.startsWith('lore-') ? 'lore' : row.id ? 'reference' : 'history';
        const candidate = { id: row.id ?? null, sourceType, title: row.title,
            ...(row.historyKey ? { historyKey: row.historyKey, preferred: row.preferred } : {}),
            text: row.id ? '[' + (sourceType === 'lore' ? 'Lore' : 'Reference') + ': ' + row.title + '] ' + row.text : row.text };
        if (pool.length < 12) pool.push(candidate); else capped++;
    }
    return { pool, duplicates, capped, unique };
}

function byPreference(rows) {
    return rows.sort((a, b) => Number(!!b.preferred) - Number(!!a.preferred));
}

function inspectPassage({ sourceType, title, text, historyKey }) {
    return { sourceType, title, text, ...(historyKey ? { historyKey } : {}) };
}

async function checkPreferences(ctx, prefs) {
    const latest = await readPreferences(ctx);
    ctx.signal.throwIfAborted();
    if (latest.revision !== prefs.revision) {
        throw Object.assign(new Error(), { status: 409, publicMessage: 'History preferences changed. Refresh and compare again.' });
    }
}

async function rank(ctx, query, model, baseline, timeout, { topK = 12, truncation = false } = {}) {
    if (!model || baseline.length < 2) return { ranked: baseline, attempted: false };
    const expectedCount = Math.min(topK, baseline.length);
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(timeout)]);
    try {
        const { data, usage } = await Promise.race([
            ctx.client.rerank({ model, query, documents: baseline.map(c => c.text),
                top_k: expectedCount, return_documents: false, truncation }, { signal }),
            new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
        ]);
        if (data.length !== expectedCount || new Set(data.map(row => row.index)).size !== expectedCount
            || data.some(row => !Number.isInteger(row.index) || !baseline[row.index])) throw new Error();
        const tokens = usage?.total_tokens;
        return { ranked: byPreference(data.map(row => baseline[row.index])), attempted: true,
            rerankTokens: Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null,
            rerankTopK: expectedCount, rerankTruncation: truncation };
    } catch (error) {
        await ctx.check();
        const reason = signal.aborted ? 'deadline' : error.faultCode ?? 'invalid response';
        return { ranked: baseline, attempted: true, warning: 'Reranking unavailable (' + reason + '). Kept the original search order.' };
    }
}

function fit(rows, fits) {
    const fitted = [];
    let content = '';
    for (const row of rows) {
        const next = content ? content + '\n' + row.text : row.text;
        if (fits(next) !== true) continue;
        fitted.push(row);
        content = next;
    }
    return { fitted, content };
}

export async function recall(ctx, input, sourceRows, report, telemetry = {}) {
    const start = performance.now();
    const query = searchQuery(input.currentInput.text, sourceRows);
    telemetry.stage = 'history';
    telemetry.eligibleCandidates = Math.max(0, sourceRows.length - 3);
    telemetry.configuredBudget = ctx.grant.memoryBudget;
    telemetry.allowedBudget = Number.isSafeInteger(input.maxTokens) ? Math.min(input.maxTokens, ctx.grant.memoryBudget) : ctx.grant.memoryBudget;
    const started = { history: null, references: null, lore: null, rerank: null };
    // Begin the independent library search only after the host transcript passes its provenance checks.
    let pending;
    function startReferences() {
        if (pending) return pending;
        const referenceStarted = performance.now();
        const deadline = operationDeadline(ctx, ctx.timeoutsMs?.referencesMs ?? 1050);
        const bounded = { ...ctx, signal: deadline, check: async () => { deadline.throwIfAborted();await ctx.check(); } };
        const expiry = new Promise((_, reject) => deadline.addEventListener('abort', () => reject(deadline.reason), { once: true }));
        pending = Promise.race([referenceCandidates(bounded, query), expiry])
            .then(result => { started.references = Math.round(performance.now() - referenceStarted); return result; })
            .catch(error => {
                started.references = Math.round(performance.now() - referenceStarted); return { rows: [], warning: 'Reference search unavailable (' +
                (deadline.aborted ? 'deadline' : error.faultCode ?? 'check library') + ').' };
            });
        return pending;
    }
    const preferences = await readPreferences(ctx);
    const history = await retrieveHistory(ctx, input, sourceRows, query, startReferences, preferences, progress => {
        telemetry.cache = { passageGroups: progress.expectedGroups, indexedMessages: null, indexedGroups: progress.requestedGroups,
            reusedGroups: Math.max(0, progress.completedGroups - progress.requestedGroups),
            reuseRate: progress.expectedGroups ? Number(((progress.completedGroups - progress.requestedGroups) / progress.expectedGroups).toFixed(4)) : null };
        telemetry.stage = 'history';
        if (progress.completedGroups === 1 || progress.completedGroups % 5 === 0)report({ status: 'pending', code: 'retrieving',
            diagnostic: diagnosticSnapshot(telemetry, started, Math.round(performance.now() - start)), returnedPassages: [] });
    });
    started.history = history.elapsedMs;
    telemetry.historyComplete = history.complete;
    telemetry.cache = history.cache ? {
        passageGroups: history.cache.passageGroups ?? null,
        indexedMessages: history.cache.indexedMessages ?? null,
        indexedGroups: history.indexedGroups,
        reusedGroups: history.cache.reusedGroups ?? null,
        reuseRate: history.cache.reuseRate ?? null,
    } : null;
    telemetry.stage = 'references';
    const reportStatus = code => {
        const effectiveCode = ctx.signal.aborted && ctx.signal.reason?.name === 'TimeoutError' ? 'timeout' : code;
        reportVoyageStatus(result => report({ ...result, returnedPassages: [],
            diagnostic: { ...diagnosticSnapshot(telemetry, started, Math.round(performance.now() - start)), code: effectiveCode } }), effectiveCode);
    };
    if (history.unavailable && pending) {
        // The reference lookup began only after the active history and scope
        // passed validation. Do not start new lookups or rerank in this path.
        const refs = await pending;
        await ctx.check();
        const withinDeadline = () => !Number.isSafeInteger(ctx.deadlineAtMs) || Date.now() < ctx.deadlineAtMs;
        if (refs.rows.length && withinDeadline() && await ctx.confirmSource()
            && await referenceVersion(ctx) === refs.version) {
            await checkPreferences(ctx, preferences);
            await ctx.check();
            const fitted = fit(refs.rows, text => input.fitsWithin(text, ctx.grant.memoryBudget)
                && (!Number.isSafeInteger(input.maxBytes) || Buffer.byteLength(text, 'utf8') <= input.maxBytes));
            if (fitted.content && withinDeadline()) {
                telemetry.historyComplete = false;
                telemetry.fittedPassages = fitted.fitted.length;
                telemetry.stage = 'complete';
                report({ code: 'degraded', status: 'degraded',
                    message: 'History was unavailable. Only verified active references were included.',
                    diagnostic: diagnosticSnapshot(telemetry, started, Math.round(performance.now() - start)),
                    returnedPassages: fitted.fitted.map(inspectPassage) });
                return fitted.content;
            }
        }
    }
    if (!['ready', 'empty'].includes(history.verified.status)) {
        telemetry.stage = 'history';
        reportStatus(recallStatusCode(history.verified));
        return null;
    }
    await ctx.check();
    void scheduleLore(ctx);
    telemetry.stage = 'lore';
    const loreStarted = performance.now();
    const loreDeadline = operationDeadline(ctx, ctx.timeoutsMs?.loreMs ?? 2000);
    const boundedLore = { ...ctx, signal: loreDeadline, check: async () => { loreDeadline.throwIfAborted();await ctx.check(); } };
    const loreExpiry = new Promise((_, reject) => loreDeadline.addEventListener('abort', () => reject(loreDeadline.reason), { once: true }));
    const [refs, lore] = await Promise.all([
        startReferences(), Promise.race([loreCandidates(boundedLore, query, { send: true }), loreExpiry]).catch(error => {
            if (ctx.signal.aborted || error.status === 409) throw error;
            if (loreDeadline.aborted) return { rows: [], check: async () => {}, warning: 'Selected lore search reached its operation deadline.' };
            const code = ['unauthorized', 'forbidden', 'rate-limited', 'bad-request', 'service-error', 'http-error', 'timeout', 'transport'].includes(error.faultCode)
                ? error.faultCode : 'unavailable';
            return { rows: [], check: async () => {}, warning: 'Selected lore could not be searched (' + code + ').' };
        }),
    ]);
    started.lore = Math.round(performance.now() - loreStarted);
    await lore.check();
    await ctx.check();
    await checkPreferences(ctx, preferences);
    const merged = merge(history.rows, refs.rows, lore.rows);
    const { pool } = merged;
    telemetry.retrievedCandidates = history.rows.length + refs.rows.length + lore.rows.length;
    telemetry.deduplicatedCandidates = merged.duplicates;
    telemetry.cappedCandidates = merged.capped;
    // Reserve time for fitting and rechecking consent, including on hosts without a deadline hint.
    const hostRemaining = Number.isSafeInteger(ctx.deadlineAtMs)
        ? ctx.deadlineAtMs - Date.now() : 2000 - Math.ceil(performance.now() - start);
    const remaining = hostRemaining - 250;
    telemetry.stage = 'rerank';
    const rerankStarted = performance.now();
    const ranking = remaining > 25
        ? await rank(ctx, query, ctx.grant.rerankModel, pool, Math.min(remaining, ctx.timeoutsMs?.rerankMs ?? 400),
            { topK: ctx.grant.rerankTopK ?? 12, truncation: ctx.grant.rerankTruncation === true })
        : { ranked: pool, warning: ctx.grant.rerankModel && pool.length > 1 ? 'Skipped reranking to protect the turn deadline.' : null };
    started.rerank = Math.round(performance.now() - rerankStarted);
    telemetry.stage = 'fit';
    const fitted = fit(ranking.ranked, text => input.fitsWithin(text, ctx.grant.memoryBudget)
        && (!Number.isSafeInteger(input.maxBytes) || Buffer.byteLength(text, 'utf8') <= input.maxBytes));
    const { content } = fitted;
    telemetry.fittedPassages = fitted.fitted.length;
    telemetry.excludedOversize = Math.max(0, ranking.ranked.length - fitted.fitted.length);
    let returnedTokens = null;
    try {
        const value = input.measureFormattedTokens?.(content);
        if (Number.isSafeInteger(value) && value >= 0)returnedTokens = value;
    } catch { /* Optional host diagnostics never affect retrieval. */ }
    await lore.check();
    if ((refs.rows.length && await referenceVersion(ctx) !== refs.version)
        || (history.rows.length && !await historyIsCurrent(ctx, history.revision))) {
        telemetry.stage = 'complete';
        reportStatus('settings-changed');
        return null;
    }
    await ctx.check();
    await checkPreferences(ctx, preferences);
    const warnings = [!history.complete ? 'History preparation reached its separate deadline; matches use verified completed groups only.' : null,
        refs.warning, lore.warning, ranking.warning].filter(Boolean);
    const diagnostic = diagnosticSnapshot(telemetry, started, Math.round(performance.now() - start), returnedTokens);
    if (warnings.length) {
        report({ code: 'degraded', status: content ? 'degraded' : 'failed', message: warnings.join(' '), diagnostic,
            returnedPassages: fitted.fitted.map(inspectPassage),
            latencyMs: Math.round(performance.now() - start), cache: history.cache ?? null });
    } else {
        const code = content ? 'recall-added' : ranking.ranked.length ? 'does-not-fit' : pool.length ? 'no-matches' : recallStatusCode(history.verified);
        telemetry.stage = 'complete';
        diagnostic.stage = 'complete';
        diagnostic.code = code;
        report({ code, status: content ? 'success' : 'empty', ...(code === 'does-not-fit' ? { message: 'Retrieved passages did not fit the allowed response budget.' } : {}),
            diagnostic,
            returnedPassages: fitted.fitted.map(inspectPassage),
            latencyMs: Math.round(performance.now() - start), cache: history.cache ?? null });
    }
    return content || null;
}

function diagnosticSnapshot(telemetry, stageMs, elapsedMs, returnedTokens = null) {
    return {
        stage: telemetry.stage,
        configuredBudget: telemetry.configuredBudget,
        allowedBudget: telemetry.allowedBudget,
        eligibleCandidates: telemetry.eligibleCandidates ?? null,
        returnedTokens,
        retrievedCandidates: telemetry.retrievedCandidates ?? null,
        deduplicatedCandidates: telemetry.deduplicatedCandidates ?? null,
        cappedCandidates: telemetry.cappedCandidates ?? null,
        fittedPassages: telemetry.fittedPassages ?? null,
        excludedOversize: telemetry.excludedOversize ?? null,
        cache: telemetry.cache ? {
            passageGroups: telemetry.cache.passageGroups ?? null,
            indexedMessages: telemetry.cache.indexedMessages ?? null,
            reusedGroups: telemetry.cache.reusedGroups ?? null,
            reuseRate: telemetry.cache.reuseRate ?? null,
        } : null,
        stageMs: { history: stageMs.history ?? null, references: stageMs.references ?? null,
            lore: stageMs.lore ?? null, rerank: stageMs.rerank ?? null },
        elapsedMs,
        historyComplete: telemetry.historyComplete ?? null,
    };
}

export async function compare(ctx, { query, model, rerankModel, recentContext = '', includeRecentContext = false, confirmed }) {
    if (confirmed !== true) throw Object.assign(new Error(), { status: 400, publicMessage: 'Confirm this comparison before searching.' });
    model = rerankModel === undefined ? model : rerankModel;
    if (typeof query !== 'string' || !query.trim() || query.length > 6000 || !rerankModels.includes(model)) {
        throw Object.assign(new Error(), { publicMessage: 'Enter a search query and choose a supported reranker.' });
    }
    if (typeof includeRecentContext !== 'boolean' || typeof recentContext !== 'string'
        || (includeRecentContext && (recentContext.length > 2000 || query.length + recentContext.length > 6000))) {
        throw Object.assign(new Error(), { status: 400, publicMessage: 'Recent context must be under 2000 characters and fit within the query limit.' });
    }
    const searchText = includeRecentContext && recentContext ? query + '\nRecent conversation for context:\n' + recentContext : query;
    const start = performance.now();
    const history = await historyView(ctx);
    const [memory, refs, lore] = await Promise.all([previewHistory(ctx, searchText, history.preferences), referenceCandidates(ctx, searchText),
        loreCandidates(ctx, searchText)]);
    await lore.check();
    await ctx.check();
    await checkPreferences(ctx, history.preferences);
    const merged = merge(memory, refs.rows, lore.rows);
    const baseline = merged.pool;
    const rankingStart = performance.now();
    const result = await rank(ctx, searchText, model, baseline, 15000,
        { topK: ctx.grant.rerankTopK ?? 12, truncation: ctx.grant.rerankTruncation === true });
    const rankingMs = Math.round(performance.now() - rankingStart);
    // No host tokenizer outside an actual Send. A byte-bound preview is intentionally conservative.
    const { fitted } = fit(result.ranked, text => Buffer.byteLength(text) <= ctx.grant.memoryBudget);
    await lore.check();
    if ((await historyView(ctx)).version !== history.version || await referenceVersion(ctx) !== refs.version) {
        throw Object.assign(new Error(), { publicMessage: 'The source changed. Refresh and compare again.' });
    }
    await ctx.check();
    await checkPreferences(ctx, history.preferences);
    const preview = fitted.map(row => row.text).join('\n');
    return { baseline, ...result, fitted, deduplicatedCandidates: merged.duplicates, cappedCandidates: merged.capped,
        previewBytes: Buffer.byteLength(preview, 'utf8'), rankingMs, elapsedMs: Math.round(performance.now() - start) };
}
