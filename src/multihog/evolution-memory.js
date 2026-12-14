import {
    applyCompressedThreadDigests, buildReportOutcomeStamps, estimateMapHistoryTokens,
    formatClosedThreadsForCompression, formatEvolutionThreadLine, normalizeMapEvolutionCompressThreshold,
    MAX_EVOLUTION_DIGEST_CHARS, partitionCompressibleThreads, storedEvolutionThreads,
} from '../../public/scripts/extensions/multihog/map-evolution-lib.js';
import { DEFAULT_MAP_EVOLUTION_COMPRESS_SYSTEM_PROMPT } from '../../public/scripts/extensions/multihog/map-evolution-compress-prompt.js';
import { parseMapArchitectResponse } from '../../public/scripts/extensions/multihog/map-architect-parser.js';
import { normalizeWorldReportMetadata, resolveWorldProgressionRoot, selectPendingWorldReportsForLocation }
    from '../../public/scripts/extensions/multihog/world-progression-lib.js';
import { MultihogStateError } from './errors.js';
import { isWorldReportEntry } from '../../public/scripts/extensions/multihog/src/state/lore-entry-role.js';

export function scopedEvolutionReports(lore, scopeId) {
    const ids = lore.catalog({ scopeId }).filter(isWorldReportEntry).map(row => row.id);
    return lore.readEntries(ids).map(row => ({ ...normalizeWorldReportMetadata(row.entry, row.book, row.entry.uid),
        content: String(row.entry.content || '') }));
}

export function pendingEvolutionReports(reports, settings, site, sites = [site]) {
    const root = resolveWorldProgressionRoot(site, sites);
    return selectPendingWorldReportsForLocation(reports, root?.siteRoot || site.siteRoot, {
        lookback: settings.mapEvolutionWorldReportLookback,
        applied: settings.mapEvolutionWorldReportApplications?.[site.entryId] || {},
    });
}

export function stampEvolutionReports(settings, siteId, rawOutcomes, reports, { noop, digest, currentTime }) {
    const key = siteId;
    const applications = structuredClone(settings.mapEvolutionWorldReportApplications || {});
    const site = applications[key] || {};
    for (const outcome of buildReportOutcomeStamps(rawOutcomes, reports, { noop, digest })) {
        site[outcome.reportId] = { status: outcome.status, localDigest: outcome.localDigest, consideredAt: currentTime };
    }
    const keys = Object.keys(site);
    for (const id of keys.slice(0, Math.max(0, keys.length - 50))) delete site[id];
    applications[key] = site;
    return applications;
}

/** Compression prepares a replacement, never writes live state before the map job commits. */
export async function compressEvolutionThreads({ settings, siteRoot, siteId, request, collectText }) {
    const stored = storedEvolutionThreads(settings.mapEvolutionThreadsBySite, siteId);
    const { open, closed } = partitionCompressibleThreads(stored);
    const threshold = normalizeMapEvolutionCompressThreshold(settings.mapEvolutionCompressThreshold);
    const closedText = formatClosedThreadsForCompression(closed);
    const tokens = estimateMapHistoryTokens(closedText);
    if (settings.mapEvolutionCompressEnabled === false || closed.length < 2 || tokens < threshold) return null;
    const openText = open.map(entry => formatEvolutionThreadLine({ ...entry, status: 'open', compressed: false })).join('\n');
    const system = String(settings.mapEvolutionCompressSystemPrompt || DEFAULT_MAP_EVOLUTION_COMPRESS_SYSTEM_PROMPT);
    // At the default threshold, aim for about 1,250 tokens across all summaries.
    const budget = Math.min(MAX_EVOLUTION_DIGEST_CHARS, Math.max(800, Math.floor(threshold / 2)));
    let error = '';
    for (let attempt = 0; attempt < 2; attempt++) {
        const raw = await collectText({ ...request, purpose: 'map-evolution-compress',
            profile: { ...request.profile, config: { ...request.profile.config,
                max_tokens: Math.max(1000, Math.min(8000, Number(settings.mapEvolutionMaxTokens) || 4000)) } },
            messages: [{ role: 'system', content: system + (attempt ? `\nPrevious digest JSON was invalid: ${error}` : '') },
                { role: 'user', content: `SITE: ${siteRoot}\n\nOPEN THREADS — keep these verbatim.\n${openText || '(none)'}
\nCLOSED / RESOLVED / TRANSFORMED EVENTS AND PRIOR DIGESTS — only compress this pool (${tokens} estimated tokens; threshold ${threshold}):
${closedText}\n\nUse 1–4 complete summaries totaling at most ${budget} characters. Preserve lasting changes, unresolved implications, named actors and exact deadlines before routine details. Keep separate obligations distinct. Preserve known settlements, remaining balances and custody of pledges without guessing missing amounts. Return JSON only.` }] });
        const parsed = parseMapArchitectResponse(raw);
        const value = parsed.value;
        const rows = Array.isArray(value?.digests) ? value.digests : Array.isArray(value) ? value
            : typeof value?.summary === 'string' ? [value] : [];
        const digests = rows.map(row => typeof row === 'string' ? { at: 'Compressed history', summary: row }
            : { at: String(row?.at || row?.span || '').trim(), summary: String(row?.summary || row?.cause || '').trim() })
            .filter(row => row.summary);
        if (digests.length > 4 || digests.reduce((sum, row) => sum + row.summary.length, 0) > budget) {
            // Never replace history with fragments or discard the end of a long arc.
            if (attempt) return null;
            error = `Rewrite more concisely within 4 summaries and ${budget} characters total.`;
            continue;
        }
        if (digests.length) return applyCompressedThreadDigests(settings.mapEvolutionThreadsBySite, siteId, digests);
        error = parsed.error || 'No valid digests.';
    }
    throw new MultihogStateError('Map Evolution returned invalid history compression.', 'MAP_EVOLUTION_COMPRESSION_INVALID', 502);
}
