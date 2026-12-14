export const DEVELOPMENT_TYPES = Object.freeze([
    'Continuity', 'Intensification', 'Adaptation', 'Improvement', 'Deterioration',
    'Resolution', 'Reversal', 'Transformation', 'Emergence', 'Disruption',
]);
export const MAGNITUDE_TYPES = Object.freeze(['Minor', 'Moderate', 'Significant', 'Exceptional']);

export const DYNAMISM_PRESETS = Object.freeze({
    Stable: Object.freeze([35, 12, 13, 9, 9, 8, 4, 4, 5, 1]),
    Dynamic: Object.freeze([15, 12, 12, 10, 10, 10, 8, 8, 12, 3]),
    Volatile: Object.freeze([5, 10, 10, 10, 10, 12, 11, 10, 15, 7]),
});
const MAGNITUDE_DEFAULTS = Object.freeze([35, 40, 20, 5]);

export const WORLD_DRIFT_DEFAULTS = Object.freeze({
    enabled: true,
    preset: 'Dynamic',
    domainRolls: true,
    originRolls: true,
    temporalScaling: true,
    referenceHours: 24,
    developmentWeights: DYNAMISM_PRESETS.Dynamic,
    magnitudeWeights: MAGNITUDE_DEFAULTS,
});

export function validDriftWeights(weights, length) {
    return Array.isArray(weights) && weights.length === length && [...weights].every(weight =>
        Number.isFinite(weight) && weight >= 0 && weight <= 100
        && Number(weight.toFixed(2)) === weight)
        && weights.reduce((sum, weight) => sum + Math.round(weight * 100), 0) === 10000;
}

export function validWorldDriftSettings(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).every(key => Object.hasOwn(WORLD_DRIFT_DEFAULTS, key))
        && ['enabled', 'domainRolls', 'originRolls', 'temporalScaling'].every(key => typeof value[key] === 'boolean')
        && typeof value.preset === 'string' && (value.preset === 'Custom' || Object.hasOwn(DYNAMISM_PRESETS, value.preset))
        && Number.isFinite(value.referenceHours) && value.referenceHours >= 0.01
        && validDriftWeights(value.developmentWeights, DEVELOPMENT_TYPES.length)
        && validDriftWeights(value.magnitudeWeights, MAGNITUDE_TYPES.length));
}

export function readWorldDriftSettings(value) {
    return validWorldDriftSettings(value) ? value : WORLD_DRIFT_DEFAULTS;
}

export function worldDriftWeights(policy) {
    return policy.preset === 'Custom'
        ? { development: policy.developmentWeights, magnitude: policy.magnitudeWeights }
        : { development: DYNAMISM_PRESETS[policy.preset], magnitude: MAGNITUDE_DEFAULTS };
}
