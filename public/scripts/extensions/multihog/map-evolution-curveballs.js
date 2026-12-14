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

export function selectEvolutionCurveball(minutes, roll, choice) {
    if (!Number.isFinite(minutes) || minutes <= 0) return null;
    const chance = -Math.expm1(-minutes / (96 * 60));
    if (roll >= chance) return { chance, roll };
    let remaining = choice * 100;
    for (const [category, weight, direction] of DIRECTIONS) {
        remaining -= weight;
        if (remaining < 0) return { chance, roll, category, direction };
    }
    throw new RangeError('Curveball choice must be in [0, 1).');
}
