// One optional direction per site window. Keep the chance independent of tick cadence.
const DIRECTIONS = [
    ['Independent development', 25, 'Choose a neglected eligible actor, place or process with its own local trigger. Would this still happen if the dominant recent incident had never occurred? Require a yes. More helpers, repairs and fallout from that incident do not qualify. If no independent change fits, skip this direction.'],
    ['Personal initiative', 20, 'Let an eligible actor pursue a personal priority that changes an existing arrangement. Consider a refusal, negotiation, alliance or independent plan.'],
    ['Unintended consequence', 20, 'Trace a recent intervention to an overlooked effect on another subject. Preserve what the intervention achieved.'],
    ['External development', 15, 'Consider an arrival, departure or outside pressure through established access, trade or ecology. Respect isolation and World Reports.'],
    ['Historical resurgence', 10, 'Bring an established unresolved tension back through new evidence or a decision possible now. Leave settled matters settled.'],
    ['Opportunity or discovery', 5, 'Create a locally plausible opportunity, discovery or beneficial change that gives someone a new choice.'],
    ['Major disruption', 5, 'Use existing pressures to change what someone can reach, obtain or rely on. Show who loses or gains options and reflect the change in map state. If an existing route becomes impassable, use SET_CONNECTION on the affected link. Damage alone need not block passage. Let recovery depend on available time, labor and supplies.'],
];

export const EVOLUTION_CURVEBALL_CATEGORIES = Object.freeze(DIRECTIONS.map(([category]) => category));
export const EVOLUTION_CURVEBALL_DEFAULT_WEIGHTS = Object.freeze(DIRECTIONS.map(([, weight]) => weight));

export const MAP_EVOLUTION_CURVEBALL_DEFAULTS = Object.freeze({
    enabled: true,
    meanHours: 96,
    weights: EVOLUTION_CURVEBALL_DEFAULT_WEIGHTS,
});

export function validEvolutionCurveballWeights(weights) {
    return Array.isArray(weights) && weights.length === DIRECTIONS.length && [...weights].every(weight =>
        Number.isFinite(weight) && weight >= 0 && weight <= 100
        && Number(weight.toFixed(2)) === weight)
        && weights.reduce((sum, weight) => sum + Math.round(weight * 100), 0) === 10000;
}

export function validEvolutionCurveballSettings(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).every(key => Object.hasOwn(MAP_EVOLUTION_CURVEBALL_DEFAULTS, key))
        && typeof value.enabled === 'boolean'
        && Number.isFinite(value.meanHours) && value.meanHours >= 0.01
        && validEvolutionCurveballWeights(value.weights));
}

export function readEvolutionCurveballSettings(value) {
    return validEvolutionCurveballSettings(value) ? value : MAP_EVOLUTION_CURVEBALL_DEFAULTS;
}

export function selectEvolutionCurveball(minutes, roll, choice, policy) {
    const config = readEvolutionCurveballSettings(policy);
    if (!config.enabled || !Number.isFinite(minutes) || minutes <= 0) return null;
    const chance = -Math.expm1(-minutes / (config.meanHours * 60));
    if (roll >= chance) return { chance, roll };
    let remaining = choice * 10000;
    for (let i = 0; i < DIRECTIONS.length; i++) {
        remaining -= Math.round(config.weights[i] * 100);
        if (remaining < 0) {
            const [category, , direction] = DIRECTIONS[i];
            return { chance, roll, category, direction };
        }
    }
    throw new RangeError('Curveball choice must be in [0, 1).');
}
