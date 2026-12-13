/** Pure Map Evolution prompt composition shared by server-owned jobs. */
import { formatDungeonMapForEvolution, normalizeMapSiteKind } from './dungeon-reality.js';
import { formatEvolutionThreadLine, formatEvolutionElapsedMinutes, stripEvolutionDigestSitePrefix } from './map-evolution-lib.js';

export const EVOLUTION_AUTHORITY_CONTRACT = `AUTONOMOUS EVOLUTION RULES
Apply these rules if earlier wording or examples conflict.

ASSET STATE
- For living actors, use ALERT while braced for an imminent threat, keeping watch, guarding, or tracking an intruder or predator.
- Otherwise use ACTIVE while patrolling, traveling, crafting, investigating, doing non-routine work, or responding to an event.
- Use IDLE only for resting, unengaged, or off-duty actors with no task or crisis. Use DORMANT for actual dormancy. Being alive alone never justifies IDLE.
- Match state to detail when an actor's activity or posture changes. Record lasting injury and impairment in detail until recovery is established. Never leave or set an actor IDLE in an operation where they suffer serious injury or do crisis work. Use ACTIVE or ALERT for an injured actor still working or guarding. Do not invent an injury state.

MATERIAL CHANGES
- Emit zero operations for an entity or area with no material change. Check physical condition, location, activity, threat posture, and possessions. Ignore routine continuation.
- Record each beat once on the primary changed subject, including a new object or changed area. Add a second operation only when that subject's own state, location, count, physical condition, or possessions independently changed. Describe its own change. Do not echo an event on unchanged actors, hazards, or geometry.
- Use noop when there is no material change or valid thread closure, even after a long gap. Keep report_outcomes for every supplied report ID.

ELAPSED WINDOW
- Use Last Evolved through current time. Manual and site-exit triggers do not imply a full interval. If the window is unclear, do not assume that it includes an actor's active hours.
- Night-only actors and hazards act only during night in the window. Day-only actors and hazards act only during daylight in the window. No theft, attack, movement, or other escalation while dormant. Skip their unfinished threads until they can act.
- An active observer may discover established older damage once if it adds a missing map fact. Do not invent or advance the older event. Backlog can explain a change now. It cannot grant an earlier action window.

CAUSAL THREADS
- thread_status values are open (unfinished), resolved (ended), and transformed (continues in a new form). Omitted thread_status defaults to open. Set resolved or transformed explicitly.
- Review the latest open thread per subject. Resolve finished observations, restored baseline, and plots with no remaining causal momentum. Age alone does not close live tension. Passive sightseeing creates no new open thread.
- Close on the same subject. Use a material operation if one fits. For closure alone outside the frozen area, use SET_ASSET with no state or detail changes, SET_AREA with geometry_append:[], or SET_CONNECTION with the existing direction, state, and detail plus bidirectional:false. Include cause, evidence "EVOLVED", and thread_status "resolved". Preserve established injury and kill facts. Do not invent a physical change to close a thread.
- Recent Story can establish prior play on this map. Reconcile stale occupancy and leave unrelated sites and the frozen area untouched.`;

function formatWorldReportPressures(reports) {
    if (!Array.isArray(reports) || reports.length === 0) {
        return '(No unconsumed World Report pressure applies to this location.)';
    }
    return reports.map(report =>
        `### ${report.periodLabel || 'World Report'} [report_id: ${report.reportId}]\n${report.excerpt}`,
    ).join('\n\n');
}

function formatEvolutionThreads(threads) {
    const openLines = (threads.open || []).map(entry => formatEvolutionThreadLine({ ...entry, status: 'open', compressed: false }));
    const recentLines = (threads.entries || []).map(entry => formatEvolutionThreadLine(entry));
    const open = openLines.length
        ? openLines.join('\n')
        : '(No open causal threads are retained for this site.)';
    const recent = recentLines.length
        ? recentLines.join('\n')
        : '(No attributed map changes are retained as threads yet.)';
    return `Open threads (latest per subject):
${open}
${threads.truncated ? '(Only the most recent bounded portion of the thread ledger is shown.)\n' : ''}Recent attributed events (DIGEST lines are already-compressed closed history; do not treat them as live open plots):
${recent}`;
}

function formatEvolutionBacklog(backlog, siteRoot = '') {
    const lines = backlog.entries.map(entry => {
        const outcome = entry.kind === 'commit' ? 'MATERIAL COMMIT' : 'QUIET CHECKPOINT';
        const interval = entry.elapsedMinutes >= 0
            ? formatEvolutionElapsedMinutes(entry.elapsedMinutes)
            : 'Unknown interval';
        const passes = entry.kind === 'quiet' && entry.passes > 1 ? ` across ${entry.passes} passes` : '';
        const operation = entry.operationId ? ` [operation_id: ${entry.operationId}]` : '';
        const summary = stripEvolutionDigestSitePrefix(entry.summary, siteRoot);
        return `- ${entry.at} — ${outcome}${passes}${operation}; accumulated preceding time: ${interval}; ${summary}`;
    });
    const history = lines.length
        ? lines.join('\n')
        : '(No prior Map Evolution checkpoints are retained for this site.)';
    return `Recent trajectory represented, including the current gap: ${backlog.representedElapsed}
Quiet time accumulated since the most recent material commit, including the current gap: ${backlog.quietElapsed}
${backlog.truncated ? '(Only the most recent bounded portion of the trajectory is shown.)\n' : ''}${history}`;
}

function formatFailure(errors) {
    return JSON.stringify({
        ok: false,
        retryable: true,
        code: errors?.[0]?.code || 'INVALID_MAP_TRANSACTION',
        errors: errors || [],
        hint: 'Correct only the rejected fields and retry with the same operation_id. Nothing from the rejected commit was written.',
    }, null, 2);
}

function kindPolicy(kind) {
    if (kind === 'SETTLEMENT') {
        return 'SETTLEMENT: evolve districts, BUILDING assets, props, and occupants through civic life or unrest. CreateAreaMap owns peer-map promotion.';
    }
    if (kind === 'INTERIOR') {
        return 'INTERIOR: evolve ordinary room-scale occupancy, schedules, projects, access, and wear conservatively. Do not manufacture dungeon danger; respect NONE/LOW threat and established purpose.';
    }
    return 'DUNGEON: allow plausible restock, local projects, and arrivals with access. Co-located groups may cooperate. Keep play-established deaths and destruction.';
}

function triggerHeadline(trigger) {
    if (trigger === 'site_exit') return 'SITE EXIT RESTOCK / DECAY';
    if (trigger === 'manual') return 'MANUAL MAP EVOLUTION';
    return 'INTERVAL RESTLESSNESS';
}

function formatDirectInstructionBlock(directInstruction) {
    const text = String(directInstruction || '').trim();
    if (!text) return '';
    return `\n## DIRECT INSTRUCTION (THIS PASS ONLY)\nFollow this user instruction for this evolution pass. It does not override JSON output rules or the durable-only contract.\n${text}\n`;
}

function evolutionDetailPolicy(partyIsHere, onSitePreset) {
    if (!partyIsHere || onSitePreset === 'standard') return '';
    return `## LEVEL OF DETAIL — CURRENT MAP (TACTICAL AND FELT)
Outside the frozen area, prioritize material developments the party could discover soon. Reactions, reinforcements, and projects must fit the elapsed window. Map Updater owns observed/current-area events. Do not invent a development just because the party is nearby.`;
}

function formatRecentStoryBlock(recentStory) {
    return `## RECENT STORY
${recentStory || '(None — lookback is 0 or chat is empty.)'}
This block may be empty. When present, it is global recent play — not pre-filtered to this site. Apply only facts that belong to THIS map: occupants who left, went elsewhere, joined the party away from here, died off-map, or other contradictions with CURRENT MAP. Ignore unrelated events on other maps. Map Updater runs only on the party's current map; Map Evolution runs on every due map and must reconcile stale ACTIVE occupancy when play says someone is gone. Do not restage events in the frozen bubble. When empty, evolve from the map, time window, backlog, threads, and World Reports only.`;
}

export function initialUserPrompt({ site, trigger, worldReports, digest, bubble, currentLocation, partyIsHere, onSitePreset = 'dynamic', timeWindow, backlog, threads, directInstruction = '', recentStory = '' }) {
    const kind = normalizeMapSiteKind(site.document?.kind);
    const bubbleLine = bubble.area
        ? `${bubble.area.id} (${bubble.area.name})${bubble.combatActive ? ' — combat is active' : ''}`
        : '(Party is not inside this site. No freeze.)';
    const reportBlock = formatWorldReportPressures(worldReports);
    const digestBlock = String(digest || '').trim() || '(None yet this period.)';
    const instruction = String(directInstruction || '').trim();
    const detailPolicy = evolutionDetailPolicy(partyIsHere, onSitePreset);
    if (instruction) {
        return `${triggerHeadline(trigger)}
Exact site root: ${site.siteRoot}
Kind: ${kind}

## PLAYER BUBBLE (FROZEN)
${partyIsHere ? bubbleLine : '(Party is not inside this site. No freeze.)'}
Do not MOVE, ADD, SET, or REMOVE assets in the frozen area. Do not SET_CONNECTION or SET_AREA on it.

## CURRENT LOCATION
${currentLocation || 'Unknown'}

## CURRENT MAP
${formatDungeonMapForEvolution(site.document, partyIsHere ? currentLocation : '')}

${formatRecentStoryBlock(recentStory)}
${formatDirectInstructionBlock(instruction)}
Output only the required JSON object. Apply only the direct instruction. Prefer {"noop":true} when the instruction cannot be applied safely.`;
    }
    return `${triggerHeadline(trigger)}
Exact site root: ${site.siteRoot}
Kind: ${kind}
${kindPolicy(kind)}

## EVOLUTION TIME WINDOW (AUTHORITATIVE)
Last Evolved for this site: ${timeWindow.lastEvolved}
Current in-world time: ${timeWindow.currentTime}
Elapsed since Last Evolved: ${timeWindow.elapsed}
New actions must fit this window and the actor's active hours. Skip actors and hazards outside their active hours.
${detailPolicy ? `\n${detailPolicy}\n` : '\n'}## ACCUMULATED EVOLUTION BACKLOG (THIS SITE)
${formatEvolutionBacklog(backlog, site.siteRoot)}

Use earlier commits and quiet time to explain current developments. Do not repeat earlier commits or backdate new activity.

## OPEN CAUSAL THREADS (THIS SITE)
${formatEvolutionThreads(threads || { open: [], entries: [] })}

Skip live threads whose actors are dormant. Close completed observations and spent threads on the same subject with thread_status "resolved".

## PLAYER BUBBLE (FROZEN)
${partyIsHere ? bubbleLine : '(Party is not inside this site. No freeze.)'}
Do not MOVE, ADD, SET, or REMOVE assets in the frozen area. Do not SET_CONNECTION or SET_AREA on it.

## CURRENT LOCATION
${currentLocation || 'Unknown'}

## CURRENT MAP
${formatDungeonMapForEvolution(site.document, partyIsHere ? currentLocation : '')}

${formatRecentStoryBlock(recentStory)}

## WORLD REPORT PRESSURES
${reportBlock}

These reports are directional prose, not explicit deltas. Decide the best concrete local realization using this map and its current state. A newer pressure may reverse or supersede an older direction while leaving plausible aftermath. If play or the Map Updater already realized a pressure, preserve it and mark that report already_realized_by_play instead of duplicating it.

## PRIOR EVOLUTION THIS PERIOD
${digestBlock}

Output only the required JSON object. Include report_outcomes when World Report pressures are supplied: [{"report_id":"exact supplied id","status":"materialized|already_realized_by_play|considered"}]. Without a material change or valid closure, use {"noop":true}.`;
}

export function correctionPrompt({ site, trigger, worldReports, digest, bubble, currentLocation, partyIsHere, onSitePreset = 'dynamic', timeWindow, backlog, threads, priorOutput, errors, attempt, directInstruction = '', recentStory = '' }) {
    return `CORRECTION PASS ${attempt}
Your previous map evolution was rejected. Return a complete corrected JSON object, not a patch. Reuse the same operation_id unless the error says to mint a new one.

Requested site: ${site.siteRoot}

VALIDATION ERRORS
${formatFailure(errors)}

Field reminder: Every operation needs cause. DEAD/DESTROYED also needs actor ("party", an asset id, or a short off-map name). Packs are one GROUP with count (2-99), not many singleton CREATUREs. SET_ASSET count for attrition. MOVE_ASSET uses "to" and optional "from", never "location". SET_AREA geometry_append is an array of strings. ADD_ASSET uses "location" for the destination area.

PREVIOUS OUTPUT
${priorOutput}

${initialUserPrompt({ site, trigger, worldReports, digest, bubble, currentLocation, partyIsHere, onSitePreset, timeWindow, backlog, threads, directInstruction, recentStory })}`;
}

