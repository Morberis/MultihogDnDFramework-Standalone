import { randomInt } from 'node:crypto';
import {
    DEVELOPMENT_TYPES, MAGNITUDE_TYPES, worldDriftWeights,
} from '../../public/scripts/multihog/world-drift-config.js';
import { MultihogStateError } from './errors.js';

const DOMAINS = [
    'Environment and surroundings', 'Resources and availability', 'Movement and accessibility',
    'Population and distribution', 'Relationships and interactions', 'Organization and coordination',
    'Knowledge and information', 'Activity and behavior', 'Capacity and functionality', 'Setting-defined phenomena',
];
const ORIGINS = ['Internal', 'External', 'Interaction', 'Delayed consequence', 'Independent occurrence'];
const DOMAIN_WEIGHTS = DOMAINS.map(() => 10);
const ORIGIN_WEIGHTS = [35, 25, 20, 10, 10];
const alwaysDomain = new Set(['Emergence', 'Disruption']);
const withOrigin = new Set(['Emergence', 'Transformation', 'Disruption']);

function distribution(labels, weights) {
    return Object.fromEntries(labels.map((label, index) => [label, weights[index]]));
}

function select(labels, weights, percentile) {
    let remaining = percentile;
    for (const [index, weight] of weights.entries()) {
        remaining -= weight;
        if (remaining < 0) return labels[index];
    }
    return labels[weights.findLastIndex(weight => weight > 0)];
}

export function rollWorldDrift(policy, { elapsedMinutes, force = false, random = () => randomInt(1_000_000_000) / 1_000_000_000 }) {
    const weights = worldDriftWeights(policy);
    const continuity = weights.development[0];
    const elapsedHours = elapsedMinutes / 60;
    const forced = force && elapsedMinutes === 0 && continuity < 100;
    let developmentWeights = weights.development;
    const timeRatio = elapsedHours / policy.referenceHours;
    if (forced || (policy.temporalScaling && timeRatio !== 1)) {
        const change = forced ? 1 : elapsedMinutes === 0 ? 0
            : -Math.expm1(Math.log(continuity / 100) * timeRatio);
        developmentWeights = [100 * (1 - change), ...weights.development.slice(1)
            .map(weight => continuity === 100 ? 0 : weight / (100 - continuity) * 100 * change)];
    }
    const rawRolls = {};
    const draw = key => {
        const percentile = random() * 100;
        rawRolls[key] = { d100: Math.floor(percentile) + 1, percentile };
        return percentile;
    };
    const development = select(DEVELOPMENT_TYPES, developmentWeights, draw('development'));
    const changed = development !== 'Continuity';
    const domainChance = changed && policy.domainRolls ? (alwaysDomain.has(development) ? 100 : 40) : 0;
    const magnitude = changed ? select(MAGNITUDE_TYPES, weights.magnitude, draw('magnitude')) : null;
    const domain = domainChance && (domainChance === 100 || draw('domainApplicability') < domainChance)
        ? select(DOMAINS, DOMAIN_WEIGHTS, draw('domain')) : null;
    const origin = changed && policy.originRolls && withOrigin.has(development)
        ? select(ORIGINS, ORIGIN_WEIGHTS, draw('origin')) : null;
    return {
        elapsedHours, forced, rawRolls, development, magnitude, domain, origin,
        probabilities: {
            development: distribution(DEVELOPMENT_TYPES, developmentWeights),
            magnitude: changed ? distribution(MAGNITUDE_TYPES, weights.magnitude) : null,
            domainApplicability: domainChance,
            domain: domainChance ? distribution(DOMAINS, DOMAIN_WEIGHTS) : null,
            origin: origin ? distribution(ORIGINS, ORIGIN_WEIGHTS) : null,
        },
    };
}

/** Strip the optional diagnostics trailer before the report can reach lore. */
export function extractWorldDriftFallbacks(report, rolls) {
    const lines = report.trimEnd().split(/\r?\n/);
    const fallbacks = [];
    while (lines.length && /WORLD_DRIFT_FALLBACK/i.test(lines.at(-1))) {
        const match = /^\[WORLD_DRIFT_FALLBACK (\d{1,2}) (domain|origin|magnitude|development)\]$/i.exec(lines.pop().trim());
        const index = Number(match?.[1]) - 1;
        const requirement = match?.[2].toLowerCase();
        if (!rolls[index]?.[requirement]) {
            throw new MultihogStateError('Put optional diagnostics after the prose, one per line as [WORLD_DRIFT_FALLBACK 1 domain]. Use a supplied roll number and a requirement present on that roll (domain, origin, magnitude, or development). Omit the line if none applies.', 'WORLD_PROGRESSION_INVALID_REPORT', 502);
        }
        fallbacks.unshift({ scope: rolls[index].scope, requirement });
        while (lines.at(-1)?.trim() === '') lines.pop();
    }
    const prose = lines.join('\n').trim();
    const mechanicalHeading = /^\s*#{1,6}\s+EXTERNALLY DETERMINED WORLD DEVELOPMENTS\b/im;
    const mechanicalField = /^\s*(?:[-*]\s+)?(?:\*\*)?(?:Development|Magnitude|Domain|Origin|Raw rolls|Effective probabilities):/im;
    if (!prose) {
        throw new MultihogStateError('Write a nonempty in-world report before any optional diagnostics trailer.', 'WORLD_PROGRESSION_INVALID_REPORT', 502);
    }
    if (/WORLD_DRIFT_FALLBACK/i.test(prose) || mechanicalHeading.test(prose) || mechanicalField.test(prose)) {
        throw new MultihogStateError('Keep roll mechanics out of the report. Remove roll headings and fields. Put any WORLD_DRIFT_FALLBACK lines at the very end.', 'WORLD_PROGRESSION_INVALID_REPORT', 502);
    }
    return { prose, fallbacks };
}
