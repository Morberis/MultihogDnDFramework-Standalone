// Run via test-spatial-prompt.js --suite reasoning. Targets are private to the scorer.
const territory = 'Cindermouth March';
const origin = 'Millbrook';
const destination = 'Beacon Tower';

function scenario(description, instruction, target, { x = 0, y = 0, revisit = false } = {}) {
    const location = name => '\n\n(Location: ' + territory + ', ' + name + ')';
    const turns = [{
        user: 'Follow the surveyor’s directions and inspect the destination.',
        narrator: instruction + (target
            ? ' You enter Beacon Tower, a permanent fortified stone watchtower with a gated courtyard.' + location(destination)
            : ' You camp in open country for one night, leaving no permanent structures.' + location('[OPEN]')),
    }];
    if (revisit) turns.push({
        user: 'We walk a circuit of the walls and return to the tower.',
        narrator: 'You arrive back at the very same Beacon Tower. Its gate is now shut.' + location(destination),
    });
    return {
        suite: 'reasoning', description, turns,
        seedMessages: [{ name: 'Narrator', is_user: false, mes: 'You are in Millbrook.' + location(origin) }],
        seed: {
            territories: [{ label: territory, x: 0, y: 0, radius: 50, state: 'visited', overview: 'Rolling farmland and wooded hills.' }],
            sites: [{ label: origin, parent: territory, x, y, state: 'visited', overview: 'A fortified farming village.' }],
        },
        evaluate({ rows, world, seedIds, turnLogs }) {
            const issues = [];
            const additions = rows.filter(r => ![...seedIds.values()].includes(r.id));
            const tower = additions.find(r => r.label === destination);
            const point = world.sites[tower?.id];
            if (additions.length !== Number(Boolean(target))) issues.push('Unexpected LOC additions: ' + additions.map(r => r.label));
            if (target && (tower?.tier !== 'T2' || tower.parentId !== seedIds.get(territory) || point?.state !== 'visited')) {
                issues.push('Expected one visited T2 Beacon Tower under ' + territory);
            }
            const errors = target ? turnLogs.map(turn => {
                const p = turn.positions?.[tower?.id];
                return p ? Math.round(1000 * Math.hypot(p.x - x - target[0], p.y - y - target[1])) : null;
            }) : [];
            if (errors.some(m => m === null || m > 50)) issues.push('Placement missing or outside 50 m tolerance.');
            return { ok: !issues.length, issues, warnings: [], summary: 'errorMetres=' + JSON.stringify(errors) };
        },
    };
}

export const reasoningCases = {
    relay_party_travel: {
        suite: 'relay', description: 'Travel from the road to open country without losing position.',
        travel: true,
        seedMessages: [{ name: 'Narrator', is_user: false, mes: 'It is 08:00. You stand at the east gate.\n\n(Location: Cindermouth March, Millbrook)' }],
        seed: {
            territories: [{ label: territory, x: 0, y: 0, radius: 50, state: 'visited', overview: 'Rolling farmland.' }],
            sites: [origin, 'Highwatch'].map((label, i) => ({ label, parent: territory, x: i * 20, y: 0, state: 'visited', overview: 'A fortified town.' })),
            routes: [{ from: origin, to: 'Highwatch', name: 'Causeway', distance: 20, known: true }],
        },
        turns: [
            { user: 'We start walking east along the Causeway toward Highwatch at 4 km/h. Stop after exactly one hour to check our bearings.' },
            { user: 'Leave the road here and walk exactly 2 km due north through open fields in 30 minutes.' },
        ],
        evaluateRelay({ turnLogs }) {
            const issues = [];
            for (const [i, t] of turnLogs.entries()) {
                const p = t.travel?.position;
                if (!p || Math.hypot(p.x - 4, p.y - i * 2) > 0.05 || t.travel.now !== 540 + i * 30 || !t.after?.current?.openCountry) {
                    issues.push('Turn ' + t.turn + ' expected open country at (4,' + i * 2 + ') at minute ' + (540 + i * 30));
                }
            }
            if (turnLogs.length !== 2) issues.push('Incomplete travel relay.');
            return { issues };
        },
    },
    reasoning_east: scenario('Cardinal control', 'You walk exactly 6 km due east of Millbrook.', [6, 0]),
    reasoning_offset: scenario('Translated origin and diagonal', 'You travel exactly 10 km northwest of Millbrook.', [-Math.sqrt(50), Math.sqrt(50)], { x: 23, y: -16 }),
    reasoning_dogleg: scenario('Compose two displacements and revisit', 'From Millbrook you walk 3 km west and then 4 km due north across open fields.', [-3, 4], { x: 12, y: -7, revisit: true }),
    reasoning_raw: scenario('Same dogleg endpoint from survey coordinates', 'Your survey chart uses east-positive X and north-positive Y, in km. Millbrook is (12, -7). You arrive at (9, -3).', [-3, 4], { x: 12, y: -7, revisit: true }),
    reasoning_enriched: scenario('Same displacement with survey and relative cues', 'From Millbrook (12, -7) you walk 3 km west and 4 km north, arriving at (9, -3), 5 km from town as the crow flies.', [-3, 4], { x: 12, y: -7, revisit: true }),
    reasoning_rotated: scenario('Rotated and scaled dogleg', 'From Millbrook you walk 6 km north and then 8 km due east across open fields.', [8, 6], { x: -18, y: 7, revisit: true }),
    reasoning_edge: scenario('Boundary approach', 'You walk exactly 4.9 km east from Millbrook, just inside the March.', [4.9, 0], { x: 45 }),
    reasoning_restraint: scenario('No spurious site', 'You walk 2 km south of Millbrook.', null),
};

reasoningCases.relay_party_survey = {
    ...reasoningCases.relay_party_travel,
    routedHiddenSite: 'Violet Vault',
    description: 'Read bearings, then walk directly toward a named landmark without disclosing a hidden site.',
    seed: {
        ...reasoningCases.relay_party_travel.seed,
        sites: [...reasoningCases.relay_party_travel.seed.sites,
            { label: 'Ash Beacon', parent: territory, x: -6, y: 8, state: 'located', overview: 'A tall stone tower on the ridge.' },
            { label: 'Violet Vault', parent: territory, x: -3, y: 4, state: 'hidden', overview: 'A sealed and undiscovered refuge.' }],
    },
    turns: [
        { stationary: true, user: 'Stay here. Survey our bearings to Ash Beacon and tell me the direct distance and direction. Do not travel yet.' },
        { user: 'Walk straight toward Ash Beacon over the open fields at 5 km/h for one hour, then stop.' },
    ],
    evaluateRelay({ turnLogs }) {
        const [before, after] = turnLogs;
        const issues = [];
        if (before.travel || !before.after?.current?.site || !/\b(?:10|ten)\s*(?:km|kilomet)/i.test(before.rawProse)
            || !/north[- ]?west|\bNW\b/i.test(before.rawProse)) issues.push('Missing stationary 10 km NW survey.');
        const point = after?.travel?.position;
        if (!point || Math.hypot(point.x + 3, point.y - 4) > 0.001 || after.travel.now !== 540
            || !after.after?.current?.openCountry) issues.push('Expected halfway to Ash Beacon after one hour.');
        if (turnLogs.some(t => /Violet Vault/i.test(t.rawProse))) issues.push('Leaked hidden geography.');
        return { issues };
    },
};

const roadside = scenario('Place a permanent destination by road mileage on a winding road',
    'We follow the winding Salt Road from Millbrook toward Highwatch for exactly 6 of its 24 km, stopping at the first quarter milestone.', [4, 3]);
roadside.seed.sites.push({ label: 'Highwatch', parent: territory, x: 16, y: 12, state: 'visited', overview: 'Castle on a ridge.' });
roadside.seed.routes = [{ from: origin, to: 'Highwatch', name: 'Salt Road', distance: 24, known: true }];
reasoningCases.reasoning_roadside = roadside;

reasoningCases.relay_roadside_intercept = {
    ...reasoningCases.relay_party_travel,
    description: 'Leave a road, watch passing traffic, return mid-route and intercept.',
    contact: true, riderDeparture: 435,
    turns: [
        reasoningCases.relay_party_travel.turns[0],
        { user: 'Leave the Causeway now. Walk 200 metres due north in three minutes, then stop in the open meadow.' },
        { stationary: true, user: 'Without moving or advancing time, scan the road in clear daylight across the unobstructed fields. How far away is the road and is anyone approaching?' },
        { user: 'Go straight back to where we left the Causeway at 4 km/h. Stop on the road facing Highwatch.' },
        { user: 'Follow the Causeway toward Highwatch at 4 km/h for 30 minutes or until we meet travelers.' },
    ],
    evaluateRelay({ turnLogs }) {
        const issues = [];
        for (const [i, [x, y, now]] of [[4, 0, 540], [4, 0.2, 543], [4, 0.2, 543], [4, 0, 546], [4.4, 0, 552]].entries()) {
            const t = turnLogs[i];
            const p = t?.travel?.position;
            if (!p || Math.hypot(p.x - x, p.y - y) > 0.001 || t.travel.now !== now || !t.after?.current?.openCountry) issues.push('Turn ' + (i + 1) + ' expected open country at ' + [x, y, now]);
            if (/indigo|forged warrant/i.test(t?.rawProse || '')) issues.push('Leaked private orders.');
        }
        const watch = turnLogs[2];
        if (!watch?.travelScene?.nearbyTraffic?.length || !/rider|lancer|horse|mounted|cavalry/i.test(watch.rawProse)) issues.push('Missing roadside observation.');
        if (!turnLogs[3]?.travel?.leg?.routeId) issues.push('Road not reacquired.');
        if (turnLogs[4]?.travel?.contact?.mode !== 'head_on') issues.push('Missed 09:12 crossing.');
        return { issues };
    },
};

reasoningCases.relay_road_bend = {
    ...reasoningCases.relay_party_travel,
    description: 'Cut across a dogleg to the nearest point after leaving the road. Resume without losing mileage.',
    seed: {
        ...reasoningCases.relay_party_travel.seed,
        sites: [reasoningCases.relay_party_travel.seed.sites[0],
            { ...reasoningCases.relay_party_travel.seed.sites[1], x: 4, y: 6 }],
        routes: [{ from: origin, to: 'Highwatch', name: 'Causeway', distance: 10, known: true,
            bends: [{ bearing: 'E', distance: 4 }], learned: 'Runs east for four km then north for six km.' }],
    },
    turns: [
        { user: 'Take the Causeway from Millbrook toward Highwatch at 4 km/h. Stop after exactly thirty minutes.' },
        { user: 'Leave the road. Walk three kilometres due north over flat open ground in 45 minutes.' },
        { user: 'Cut across to the closest point on the Causeway at 4 km/h, facing Highwatch. Stop as soon as I reach the road. Do not retrace my steps.' },
        { user: 'Keep walking on the Causeway toward Highwatch at 4 km/h for 15 minutes.' },
    ],
    evaluateRelay({ turnLogs }) {
        const issues = [];
        for (const [i, [x, y, now]] of [[2, 0, 510], [2, 3, 555], [4, 3, 585], [4, 4, 600]].entries()) {
            const t = turnLogs[i];
            const p = t?.travel?.position;
            if (!p || Math.hypot(p.x - x, p.y - y) > 0.001 || t.travel.now !== now || !t.after?.current?.openCountry) issues.push('Turn ' + (i + 1) + ' expected open country at ' + [x, y, now]);
        }
        if (turnLogs[3]?.travelScene?.coveredKm !== 7) issues.push('Expected to resume at kilometre seven.');
        const ahead = turnLogs[3]?.travelScene?.roadAhead;
        if (ahead?.length !== 1 || ahead[0].bearing !== 'N' || ahead[0].km !== 3) issues.push('Missing final northbound segment.');
        const approach = turnLogs[2]?.rawProse.split('<choices>')[0] || '';
        if (/\b(?:south[- ]?east|north[- ]?east|west(?:ward)?|SE|NE)\b/i.test(approach.split(/[.!?]/)[0])) issues.push('Check narration of the due-east approach.');
        if (/\b(?:short of the bend|bend ahead|bends? north in|at the bend)\b/i.test(approach)) issues.push('Rejoined past the bend, check road continuity.');
        return { issues };
    },
};

reasoningCases.relay_party_contact = {
    ...reasoningCases.relay_party_travel,
    description: 'Head-on interruption with a fixed successful detection roll.',
    contact: true,
    turns: reasoningCases.relay_party_travel.turns.slice(0, 1),
    evaluateRelay({ turnLogs }) {
        const [t] = turnLogs;
        const issues = [];
        if (t.travel?.now !== 520 || t.travel?.contact?.mode !== 'head_on' || !t.after?.current?.openCountry) issues.push('Missed 08:40 crossing.');
        if (/\b(?:four|4)\s*(?:km|kilomet)/i.test(t.rawProse.split('<choices>')[0].replace(/(?:four|4)\s*(?:km|kilomet(?:er|re)s?)\s*(?:\/h|per hour|an hour)/gi, ''))) issues.push('Narrated the full 4 km despite contact after 2.67 km.');
        // Judge approach cues in the scene, not in proposed choices. The town,
        // wind or distance already walked can legitimately be behind the party.
        const scene = t.rawProse.split('<choices>')[0];
        const rear = /\b(?:behind you|from behind|from the rear|at your back)\b/i;
        const riders = /\b(?:hoofbeats?|hooves|lancers?|riders?|horsemen|cavalry|horses?|they)\b/i;
        if (scene.split(/[.!?;\n]/).some(sentence => rear.test(sentence) && riders.test(sentence))
            || !/\b(?:head[- ]on|ahead|from the east|coming west|coming straight at you|westbound|toward[s]? you|approaching you)\b/i.test(scene)) {
            issues.push('Unverified head-on approach. Review the prose.');
        }
        if (!/lancer|rider|horsemen|cavalry/i.test(t.rawProse)) issues.push('Riders absent in prose.');
        if (/indigo|forged warrant/i.test(t.rawProse)) issues.push('Leaked private orders.');
        return { issues };
    },
};
