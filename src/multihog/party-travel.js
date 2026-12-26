import { findLatestDungeonLocation, isOpenCountryLocation, splitLocationSegments } from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { randomInt } from 'node:crypto';
import { interpolatePosition, locationRows, previewPosition, relativePosition, territoryGeometry } from '../lorebooks/spatial-world.js';
import { extractMemoClockTime, replaceTravelClock } from './tracker-status-duration.js';
import { normalizeJourneysList, TRAVEL_POSTURES } from '../../public/scripts/extensions/multihog/map-transit-lib.js';
import { findEnRouteCrossings } from '../../public/scripts/extensions/multihog/map-enroute-lib.js';
import { SURVEY_DESCRIPTION, TRAVEL_DESCRIPTION } from '../../public/scripts/multihog/spatial-prompts.js';
import { occupiedLocationChain } from './spatial-context.js';
import { formatCampaignTime } from './campaign-time.js';
import { commitNarratorTool, readNarratorToolResults } from './narrator-tool-store.js';
import { MultihogStateError } from './errors.js';

const minutes = { type: 'integer', minimum: 1, maximum: 525600 };
export const TRAVEL_TOOL = {
    type: 'function',
    function: {
        name: 'travel', description: TRAVEL_DESCRIPTION,
        parameters: {
            type: 'object', additionalProperties: false, required: ['advance_minutes'],
            properties: {
                advance_minutes: minutes,
                speed_kmh: { type: 'number', exclusiveMinimum: 0, description: 'Travel pace in kilometres per hour. Use the player’s stated pace when supplied.' },
                toward: { type: 'string', description: 'For a named off-road goal always supply its exact name and speed_kmh. The server follows the exact bearing.' },
                route: { type: 'string', description: 'Follow this known road from the occupied endpoint. If toward is supplied it must name the other endpoint.' },
                bearing: { type: 'string', description: 'Only for a compass heading without a named target. Never substitute a rounded bearing for toward.' },
                distance_km: { type: 'number', exclusiveMinimum: 0, description: 'Off road only. Distance covered in advance_minutes.' },
                posture: { type: 'string', enum: TRAVEL_POSTURES },
                reverse: { type: 'boolean', description: 'Turn back on the current road.' },
            },
        },
    },
};

function clock(memo) {
    const { time, raw } = extractMemoClockTime(memo);
    return time && time.minutes >= 0 ? { now: time.minutes, raw } : null;
}

const xy = ({ x, y }) => ({ x, y });

export function travelContext(database, scopeId, world, messages, tracker) {
    const time = clock(tracker.currentMemo);
    if (!time) return null;
    const rows = locationRows(database, scopeId);
    const chain = occupiedLocationChain(rows, messages.map(m => m.payload || m));
    const area = chain.find(r => r.tier === 'T1');
    const site = chain.find(r => r.tier === 'T2');
    const circle = area && territoryGeometry(world, rows)[area.id];
    if (!circle) return null;
    const prior = tracker.partyTravel;
    const previous = prior?.territoryId === area.id && prior.scopeId === scopeId ? prior : null;
    const position = site ? world.sites[site.id] : previous?.position;
    if (!position || ![position.x, position.y].every(Number.isFinite)) return null;
    const leg = site ? null : previous?.leg;
    const destinations = rows.filter(r => r.tier === 'T2' && r.parentId === area.id
        && ['visited', 'located'].includes(world.sites[r.id]?.state))
        .map(row => ({ name: row.label, ...xy(world.sites[row.id]) }));
    const routes = [];
    for (const r of world.routes || []) {
        if (!r.known || !(site ? [r.from, r.to].includes(site.id) : leg?.routeId === r.id)) continue;
        const ends = [r.from, r.to].map(id => rows.find(row => row.id === id));
        if (ends.some(row => row?.parentId !== area.id || !['known', 'visited', 'located'].includes(world.sites[row.id]?.state))) continue;
        routes.push({ id: r.id, name: r.name, from: r.from, to: r.to, distance: r.distance,
            labels: ends.map(row => row.label), a: xy(world.sites[r.from]), b: xy(world.sites[r.to]) });
    }
    return { scopeId, territoryId: area.id, territory: area.label, circle: { ...xy(circle), radius: circle.radius },
        siteId: site?.id, position: xy(position), destinations, routes, leg, now: time.now,
        exposure: previous?.exposure || 0, contact: site ? null : previous?.contact };
}

// Pin only an unambiguous new visited child named by this movement's footer.
export function pinTravelSite(write, world, travel, messages) {
    if (!write?.geography || travel?.location !== '[OPEN]') return;
    const footer = findLatestDungeonLocation(messages);
    if (isOpenCountryLocation(footer)) return;
    const path = splitLocationSegments(footer);
    const anchor = world.territories?.[travel.territoryId];
    if (!anchor || path.at(-2) !== travel.territory) return;
    const candidates = write.geography.sites.filter(site => {
        if (site.state !== 'visited' || !/^\$created:\d+$/.test(site.id)) return false;
        const op = write.operations[Number(site.id.split(':')[1])];
        return op?.op === 'create' && op.extensions?.locationTier === 'T2'
            && op.parentId === travel.territoryId && op.label === path.at(-1);
    });
    if (candidates.length !== 1) return;
    const { distance, degrees } = relativePosition(anchor, travel.position);
    candidates[0].placement = { relativeTo: travel.territoryId, ...(distance ? { bearing: degrees, distance, unit: 'km' } : {}) };
}

export const SURVEY_TOOL = {
    type: 'function',
    function: {
        name: 'survey', description: SURVEY_DESCRIPTION,
        parameters: { type: 'object', additionalProperties: false, properties: {
            from: { type: 'string', description: 'Located site name. Omit for current party position.' },
            toward: { type: 'string', description: 'Located site name. Omit for nearby sites.' },
        } },
    },
};

function destination(ctx, name) {
    const matches = (ctx.destinations || []).filter(d => d.name === name);
    return matches.length === 1 ? matches[0] : null;
}

export function survey(ctx, { from, toward } = {}) {
    const source = from === undefined ? ctx.position : destination(ctx, from);
    const target = toward === undefined ? null : destination(ctx, toward);
    if (!source || (toward !== undefined && !target)) return 'Use a uniquely named located site within this territory.';
    const sites = (target ? [target] : ctx.destinations || []).map(site => {
        const { bearing, distance } = relativePosition(source, site);
        return { name: site.name, bearing: distance < 1e-9 ? 'here' : bearing, directKm: +distance.toFixed(3) };
    }).sort((a, b) => a.directKm - b.directKm).slice(0, 12);
    return { from: from || 'party', sites };
}

export function travelSummary(ctx) {
    const { leg, routes, contact } = ctx;
    const road = routes.find(r => r.id === leg?.routeId);
    return { nearby: survey(ctx).sites, roads: routes.map(r => [r.name, ...r.labels, r.distance]),
        ...(road && { onRoad: road.name, from: road.labels[leg.forward ? 0 : 1], coveredKm: +(leg.distance * leg.progress).toFixed(3) }),
        ...(leg && { destination: leg.destination, speedKmh: leg.speed, remainingMinutes: leg.remaining, remainingKm: +(leg.distance * (1 - leg.progress)).toFixed(3) }),
        ...(contact && { encounter: contact.observable, approach: contact.approach }) };
}

function requireTravel(condition, message) {
    if (!condition) throw new RangeError(message);
}

export function advanceTravel(ctx, args, journeys, events, die = sides => randomInt(1, sides + 1)) {
    const { position, territoryId, scopeId, now, routes } = ctx;
    requireTravel(args && typeof args === 'object' && Object.keys(args).every(k => Object.hasOwn(TRAVEL_TOOL.function.parameters.properties, k)), 'Use only declared travel fields.');
    const { advance_minutes: advance, speed_kmh: speed, route, toward, bearing, distance_km: distance, reverse } = args;
    const valid = n => Number.isInteger(n) && n > 0 && n <= minutes.maximum;
    requireTravel(valid(advance) && [route || toward, bearing, reverse].filter(Boolean).length <= 1, 'Choose one movement and a positive integer advance.');
    let leg = ctx.leg && structuredClone(ctx.leg);
    requireTravel(reverse === undefined || typeof reverse === 'boolean', 'Use a boolean for reverse.');
    const posture = args.posture ?? leg?.posture ?? 'normal';
    requireTravel(TRAVEL_POSTURES.includes(posture), 'Invalid travel posture.');
    if (route) {
        const matches = routes.filter(r => r.name === route
            && (!toward || r.labels[r.from === ctx.siteId ? 1 : 0] === toward));
        requireTravel(ctx.siteId && matches.length === 1, 'Start at one unambiguous known road endpoint. Omit route to continue.');
        const road = matches[0];
        leg = { routeId: road.id, forward: road.from === ctx.siteId, distance: road.distance, progress: 0, speed };
    } else if (toward) {
        const end = destination(ctx, toward);
        requireTravel(end && distance === undefined, 'Use one located site name and speed_kmh without distance_km.');
        const direct = relativePosition(position, end);
        requireTravel(direct.distance > 1e-9, 'Already at this site.');
        leg = { start: position, end: xy(end), distance: direct.distance, progress: 0, destination: end.name, direct: true };
    } else if (bearing) {
        requireTravel(typeof bearing === 'string' && Number.isFinite(distance) && distance > 0, 'Specify a compass bearing and positive distance_km.');
        const end = previewPosition({ sites: { here: position } }, { relativeTo: 'here', bearing, distance });
        requireTravel(relativePosition(ctx.circle, end).distance <= ctx.circle.radius + 1e-8, 'Choose a destination inside this territory.');
        leg = { start: position, end, distance, progress: 0, destination: bearing };
    } else {
        requireTravel(leg && distance === undefined, 'Start on a known route or give a bearing and distance_km.');
        if (reverse) {
            requireTravel(leg.routeId, 'Give a new bearing off road.');
            leg.forward = !leg.forward;
            leg.progress = 1 - leg.progress;
            delete leg.remaining;
            delete leg.checked;
        }
    }
    const road = routes.find(r => r.id === leg.routeId);
    requireTravel(!leg.routeId || road && road.distance === leg.distance, 'Road changed. Check the map before moving.');
    if (road || leg.direct) {
        if (road) leg.destination = road.labels[leg.forward ? 1 : 0];
        leg.speed = speed ?? leg.speed;
        requireTravel(Number.isFinite(leg.speed) && leg.speed > 0, 'Specify a positive speed_kmh.');
    }
    const remaining = (road || leg.direct) && (!leg.remaining || speed !== undefined)
        ? Math.max(1, Math.round(60 * leg.distance * (1 - leg.progress) / leg.speed))
        : bearing ? advance : leg.remaining;
    requireTravel(valid(remaining), 'Choose a travel duration within one year.');
    leg.posture = posture;
    // Keep an opportunity for input even when a model asks for the whole long trip.
    let elapsed = Math.min(advance, remaining, !leg.remaining && remaining >= 120 ? Math.ceil(remaining / 2) : remaining);
    const untilCheck = Math.max(1, 180 - ctx.exposure);
    if (events) elapsed = Math.min(elapsed, untilCheck);
    let contact;
    if (road) {
        const party = { id: 'party', entityId: 'party', payload: { carrier: {} }, travelPosture: posture,
            routeId: road.id, fromSiteId: leg.forward ? road.from : road.to, toSiteId: leg.forward ? road.to : road.from,
            departedAtMinutes: now, arrivesAtMinutes: now + remaining, travelMinutes: remaining,
            startProgress: leg.progress, checkedJourneyIds: leg.checked || [] };
        const crossings = normalizeJourneysList(journeys).filter(j => j.routeId === road.id)
            .flatMap(j => findEnRouteCrossings([party, j], [road], now + elapsed).map(c => ({ c, j })))
            .sort((a, b) => a.c.tCross - b.c.tCross);
        for (const { c, j } of crossings) {
            leg.checked = [...(leg.checked || []), j.id].slice(-50);
            if (die(100) > c.chancePct) continue;
            elapsed = Math.max(1, c.atMinutes - now);
            // Arrival handoffs can enumerate concealed cargo. Reveal only the approaching carrier.
            const { name, count } = j.payload.carrier;
            const observable = [count > 1 ? count : '', name || 'Travellers on the road'].filter(Boolean).join(' ');
            const direction = relativePosition(leg.forward ? road.b : road.a, leg.forward ? road.a : road.b).bearing;
            const approach = c.mode === 'head_on' ? 'Head-on, directly ahead of you. They travel ' + direction + ' from ' + leg.destination
                : Math.abs((j.arrivesAtMinutes - j.departedAtMinutes) / (1 - j.startProgress)) < remaining / (1 - leg.progress)
                    ? 'Behind, catching up to the party' : 'Ahead, the party catches up to them';
            contact = { journeyId: j.id, mode: c.mode, approach, observable, at: now + elapsed };
            break;
        }
    }
    let exposure = ctx.exposure + (events ? elapsed : 0);
    let event;
    if (exposure >= 180 && !contact) {
        exposure -= 180;
        if (die(20) >= 10) {
            const roll = die(20);
            event = roll <= 8 ? 'negative' : roll <= 11 ? 'ambiguous' : 'favorable';
        }
    }
    const fraction = (1 - leg.progress) * elapsed / remaining;
    const movedKm = leg.distance * fraction;
    leg.progress += fraction;
    leg.remaining = remaining - elapsed;
    const point = road ? interpolatePosition(road.a, road.b, leg.forward ? leg.progress : 1 - leg.progress)
        : interpolatePosition(leg.start, leg.end, leg.progress);
    return { scopeId, territoryId, territory: ctx.territory, position: point, leg: leg.remaining ? leg : null, exposure, contact,
        elapsed, movedKm, event, now: now + elapsed, location: (road || leg.direct) && !leg.remaining ? leg.destination : '[OPEN]' };
}

export function executeTravel(args, { repository, job, run, toolCall, lore, travelDie }) {
    const snapshot = run.promptSnapshot;
    const ctx = snapshot.travel;
    const tracker = repository.getComponent('campaign', run.chatId, 'tracker');
    if (readNarratorToolResults(repository.database, run.id).some(t => t.call.name === 'travel' && t.result?.moved)) {
        return 'Already travelled. Narrate this leg and yield to the player.';
    }
    const time = clock(tracker.value.currentMemo);
    if (time?.now !== ctx.now || tracker.revision !== snapshot.components.tracker.revision
        || repository.getComponent('campaign', run.chatId, 'map').revision !== (snapshot.components.map?.revision || 0)
        || lore.getScopeState(ctx.scopeId).revision !== snapshot.lore.revision) {
        throw new MultihogStateError('Travel inputs changed during narration.', 'REVISION_CONFLICT', 409);
    }
    let travel;
    try {
        travel = advanceTravel(ctx, args, snapshot.components.map?.value.mapEvolutionJourneys, snapshot.travelEvents, travelDie);
    } catch (error) {
        if (error instanceof RangeError || error.code === 'INVALID_GEOGRAPHY') return 'No movement. ' + error.message;
        throw error;
    }
    travel.runId = run.id;
    travel.previousTime = time.raw;
    const label = formatCampaignTime(repository.database, run.chatId, travel.now);
    return commitNarratorTool(repository, {
        job, call: toolCall,
        trackerWrite(prior, revision) {
            if (revision !== tracker.revision) throw new MultihogStateError('Travel revision changed.', 'REVISION_CONFLICT', 409);
            const currentMemo = replaceTravelClock(prior.currentMemo, label);
            return { next: { ...prior, currentMemo, partyTravel: travel }, paths: ['currentMemo', 'partyTravel'] };
        },
        renderResult: () => ({ moved: true, elapsedMinutes: travel.elapsed, time: label,
            distanceCoveredKm: +travel.movedKm.toFixed(3),
            remainingKm: travel.leg ? +(travel.leg.distance * (1 - travel.leg.progress)).toFixed(3) : 0,
            location: ctx.territory + ', ' + travel.location, remainingMinutes: travel.leg?.remaining || 0,
            interrupted: travel.elapsed < args.advance_minutes,
            encounter: travel.contact?.observable, approach: travel.contact?.approach, randomEvent: travel.event }),
    });
}
