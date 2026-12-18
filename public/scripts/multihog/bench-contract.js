export const BENCH_TOOL_NAME = 'BenchPartyMember';
export const BENCH_TRIGGER_MODES = Object.freeze(['tag', 'tool']);

export function benchTriggerMode(settings) {
    if (settings.enabled === false || settings.modules?.party === false || settings.modules?.['benched party'] === false
        || settings.syspromptModules?.party_bench === false) return null;
    return settings.benchTriggerMode === 'tool' ? 'tool' : 'tag';
}

/** Assemble the same bench rules for the Main preview and the Narrator snapshot. */
export function applyBenchPromptRules(prompt, mode) {
    let main = prompt
        .replace(/\s*<bench_ETA_system>[\s\S]*?<\/bench_ETA_system>/gi, '')
        .trim()
        .replace(/(<leaving_vs_benching>\s*)Only permanent departure needs annotation:/gi, '$1For a permanent departure:')
        .replace(/^- Never for temporary separation, however dramatic\. Temporary\/contactable = Benched \(the common case\)\.$/gmi,
            '- Use party benching for temporary separations when reunion remains plausible.');
    if (mode === undefined) return main;
    main = main.replace(/\s*<bench_rules>[\s\S]*?<\/bench_rules>/gi, '').trim();
    if (!mode) return main;
    const trigger = mode === 'tool'
        ? 'When a party member leaves temporarily on an errand, call BenchPartyMember with their name, task, estimated duration in world hours, and DC.'
        : 'When a party member leaves temporarily on an errand, annotate the departure with *(Benched: Name — task | ETA: 6h | DC: 14)*. Choose the world-hour duration and DC for that errand.';
    const returnRule = 'Do NOT spontaneously return or unbench a benched party member. Keep them off-screen until a [BENCH RETURN DUE — MANDATORY] directive for that member. The only exception is when the player physically travels to their location to intercept them early.';
    const rules = `<bench_rules>\n${trigger}\nPrefix the task with [routine], [minor], [standard] or [major] according to its stakes. On return interpret the recorded outcome. The engine grants assignment XP separately.\n${returnRule}\n</bench_rules>`;
    return /<\/leaving_vs_benching>/i.test(main)
        ? main.replace(/\s*<\/leaving_vs_benching>/i, `\n${rules}\n</leaving_vs_benching>`)
        : [main, `<leaving_vs_benching>\n${rules}\n</leaving_vs_benching>`].filter(Boolean).join('\n\n');
}

export const BENCH_TOOL = Object.freeze({
    type: 'function',
    function: {
        name: BENCH_TOOL_NAME,
        description: 'Schedule a temporary party departure when you narrate it. Choose the errand, its duration in world hours, and its difficulty.',
        parameters: {
            type: 'object',
            properties: { name: { type: 'string' }, task: { type: 'string' }, eta_hours: { type: 'number' }, dc: { type: 'integer' } },
            required: ['name', 'task', 'eta_hours', 'dc'],
            additionalProperties: false,
        },
    },
});

const benchPattern = () => /\*\(\s*Benched\s*:\s*([^\r\n|]{1,500}?)(?:\s*[—–]\s*|\s+-\s+)([^\r\n|]{1,1000}?)\s*\|\s*ETA\s*:\s*([+-]?\d+(?:\.\d+)?)\s*h\s*\|\s*DC\s*:\s*([+-]?\d+(?:\.\d+)?)\s*\)\*/gi;

export function parseBenchTags(text) {
    return [...String(text || '').matchAll(benchPattern())].slice(0, 64)
        .map(([, name, task, hours, dc]) => ({ name: name.trim(), task: task.trim(), eta_hours: Number(hours), dc: Number(dc) }));
}

export function hideBenchTagTiming(text) {
    return String(text || '').replace(benchPattern(), (_match, name, task) => `*(Benched: ${name.trim()} — ${task.trim()})*`);
}
