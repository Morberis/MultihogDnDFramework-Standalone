import { DEFERRED_CHOICE_RULE, SCENE_TOOL_DESCRIPTION, SCENE_TOOL_NAME, scenePlannerInstruction } from '../../public/scripts/multihog/gameplay-prompts.js';
import { stripCyoaChoiceBlocks } from '../../public/scripts/extensions/multihog/src/state/present-now.js';
import { extractFooterLocation, findLatestDungeonLocation } from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { CAMPAIGN_DATE_PATTERN } from '../../public/scripts/multihog/calendar-date.js';
import { compareClockTimes, extractMemoClockTime, parseStrictClockTime } from './tracker-status-duration.js';
import { MultihogStateError } from './errors.js';

export const NPC_SCENE_TOOL_NAME = SCENE_TOOL_NAME;
export const MAX_NPC_SCENE_SEGMENTS = 64;
export const MAX_NPC_SCENE_BEAT_CHARS = 8_000;
export const MAX_NPC_SCENE_CHARS = 32_768;

const SEGMENT_PROPERTIES = Object.freeze({
    kind: { type: 'string', enum: ['narration', 'npc'], description: 'The ordered scene segment type.' },
    id: { type: 'string', description: 'Stable ID for a narration beat.' },
    text: { type: 'string', description: 'Public narrator text for a narration beat.' },
    npcKey: { type: 'string', description: 'Exact native candidate key for this NPC segment.' },
    visibleNarrationRefs: { type: 'array', items: { type: 'string' }, description: 'Earlier narration beat IDs this NPC can perceive.' },
    dependsOnNpcKeys: { type: 'array', items: { type: 'string' }, description: 'Earlier NPC keys whose visible actions or audible responses this NPC must perceive.' },
});

const NARRATION_SEGMENT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['kind', 'id', 'text'],
    properties: {
        kind: { type: 'string', enum: ['narration'], description: 'Required on a narrator-text row.' },
        id: SEGMENT_PROPERTIES.id,
        text: SEGMENT_PROPERTIES.text,
    },
};

const NPC_SEGMENT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['kind', 'npcKey', 'visibleNarrationRefs', 'dependsOnNpcKeys'],
    properties: {
        kind: { type: 'string', enum: ['npc'], description: 'Required on a speaker-reference row; NPC speech is inserted later.' },
        npcKey: SEGMENT_PROPERTIES.npcKey,
        visibleNarrationRefs: SEGMENT_PROPERTIES.visibleNarrationRefs,
        dependsOnNpcKeys: SEGMENT_PROPERTIES.dependsOnNpcKeys,
    },
};

function invalid(message) {
    throw new MultihogStateError(message, 'NPC_SCENE_INVALID_PLAN', 422);
}

function isBoundedString(value, max) {
    return typeof value === 'string' && Boolean(value.trim()) && value.length <= max
        && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value);
}

function boundedString(value, label, max) {
    if (!isBoundedString(value, max)) {
        invalid(`${label} must be a bounded non-empty string.`);
    }
    return value;
}

function emptyString(value, label) {
    if (value !== '') invalid(`${label} must be empty for this segment type.`);
}

function hasStringListShape(value) {
    return Array.isArray(value) && value.length <= MAX_NPC_SCENE_SEGMENTS
        && !value.some(item => typeof item !== 'string' || !item.trim() || item.length > 256
            || /[\x00-\x1f]/.test(item));
}

function isStringList(value) {
    return hasStringListShape(value) && new Set(value).size === value.length;
}

function stringList(value, label) {
    if (!hasStringListShape(value)) invalid(`${label} must be a bounded list of stable IDs.`);
    if (new Set(value).size !== value.length) invalid(`${label} cannot contain duplicates.`);
    return [...value];
}

function candidateRows(candidates) {
    if (!Array.isArray(candidates)) invalid('Native scene candidates are unavailable.');
    const rows = candidates.map(candidate => {
        const id = boundedString(candidate?.id, 'NPC key', 256);
        const label = boundedString(candidate?.label, 'NPC label', 200).trim().replace(/[\r\n\t]+/g, ' ');
        const basis = ['destination', 'room', 'party', 'addressed'].includes(candidate.basis) ? candidate.basis : undefined;
        return { id, label, ...(basis && { basis }) };
    });
    if (new Set(rows.map(row => row.id)).size !== rows.length) invalid('Native scene candidates contain duplicate identities.');
    return rows;
}

// Only flag explicit writer-style attribution. A named action beside a quote
// is ambiguous unless distinct speakers repeat the full dialogue layout.
export function hasDirectNpcDialogue(text, candidates) {
    const labels = new Map();
    for (const { label } of candidateRows(candidates)) {
        labels.set(label, !labels.has(label));
    }
    const quoted = value => /^(?:"[^"]+"|“[^”]+”)$/u.test(value);
    const story = text.split(/<choices\b|<button\b|^\s*\*?\(Status:/im, 1)[0];
    const paragraphs = story.split(/\r?\n\s*\r?\n/).map(part => part.trim());
    const actionSpeakers = new Set();
    for (const [index, paragraph] of paragraphs.entries()) {
        const colon = paragraph.indexOf(':');
        if (colon <= 0) continue;
        const label = paragraph.slice(0, colon);
        if (!labels.get(label)) continue;
        const beat = paragraph.slice(colon + 1).trim();
        if (quoted(beat)) return true;
        if (!quoted(paragraphs[index + 1] ?? '')) continue;
        if (!beat) return true;
        const firstSpace = label.indexOf(' ');
        if (firstSpace > 0 && beat.startsWith(label.slice(0, firstSpace + 1))) actionSpeakers.add(label);
    }
    return actionSpeakers.size >= 2;
}

function hasRecoverableNpcKind(raw) {
    const keys = Object.keys(raw);
    return keys.length === 3 && keys.includes('npcKey') && keys.includes('visibleNarrationRefs')
        && keys.includes('dependsOnNpcKeys') && isBoundedString(raw.npcKey, 256)
        && isStringList(raw.visibleNarrationRefs) && isStringList(raw.dependsOnNpcKeys);
}

/** Only opt-in scenes use the location and clock fields of the terminal response. */
export function sceneEndingContext(snapshot) {
    if (!snapshot.contributions?.some(row => row.kind === 'footer-reminder')) return null;
    const chat = (snapshot.chat?.messages || []).map(row => row.payload || row);
    const clock = extractMemoClockTime(snapshot.components?.tracker?.value?.currentMemo);
    const choiceCount = snapshot.contributions.find(row => row.kind === 'cyoa')?.choiceCount;
    return { choiceCount, location: findLatestDungeonLocation(chat), time: clock.status === 'ok' ? clock.raw : '' };
}
const SCENE_ENDING = {
    type: 'object', additionalProperties: false, required: ['location', 'time'],
    properties: {
        location: { type: 'string', maxLength: 512, description: 'Final site, room as a plain breadcrumb, or unchanged or unknown.' },
        time: { type: 'string', maxLength: 64, description: 'Final HH:MM, Day N or HH:MM, campaign date. Use unchanged or unknown if appropriate.' },
    },
};

const CLOCK = new RegExp('^\\d{1,2}:\\d{2}(?: [AP]M)?,\\s*' + CAMPAIGN_DATE_PATTERN + '$', 'i');
function sceneFooter(value, prior, segments) {
    if (!value || Object.keys(value).length !== 2 || typeof value.location !== 'string' || typeof value.time !== 'string') {
        invalid('Supply ending.location and ending.time, using unchanged or unknown where needed.');
    }
    const resolve = (raw, previous) => {
        const v = raw.trim();
        if (!v || /[\r\n<>[\]]/.test(v)) invalid('The scene ending must contain plain fields.');
        if (/^unchanged$/i.test(v)) return previous || '';
        return /^unknown$/i.test(v) ? '' : v;
    };
    const location = resolve(value.location, prior.location).replace(/\s+[—–·]\s+/gu, ', ');
    const time = resolve(value.time, prior.time);
    const rows = [];
    if (location) {
        const line = '(Location: ' + location + ')';
        if (location.length > 512 || extractFooterLocation(line) !== location) invalid('Use a plain location breadcrumb.');
        rows.push(line);
    }
    if (time) {
        const parsed = parseStrictClockTime(time);
        const original = parseStrictClockTime(prior.time);
        if (!parsed || time.length > 64 || (time !== prior.time && !CLOCK.test(time))
            || (original && !compareClockTimes(original, parsed).ok)) invalid('Use the current campaign day or date and a valid time.');
        rows.push('(Time: ' + time + ')');
    }
    const footer = rows.join('\n');
    const last = segments.at(-1);
    // Only remove the exact, standalone duplicate at the end of the plan.
    // No earlier speaker can reference the last row in this prior-only contract.
    if (footer && last?.kind === 'narration') {
        if (last.text === footer) segments.pop();
        else if (last.text.endsWith('\n' + footer)) last.text = last.text.slice(0, -footer.length).trimEnd();
    }
    for (const row of segments) {
        if (row.kind !== 'narration') continue;
        if (!row.text || extractFooterLocation(row.text) || /\(Time:/i.test(row.text)) invalid('Place the scene footer only in ending.');
    }
    return footer;
}

// Recover only already-authored alternatives. The same normalizer also
// accepts a conventional block in the last, unreferenced narration row.
export function formatSceneChoices(value, count, { numbered = false } = {}) {
    if (Array.isArray(value) && (value.length !== count || value.some(row => typeof row !== 'string' || /[\r\n]/.test(row)))) return '';
    const raw = Array.isArray(value) ? value.join('\n') : value;
    if (typeof raw !== 'string' || raw.length > MAX_NPC_SCENE_BEAT_CHARS) return '';
    const body = raw.trim().replace(/&lt;(\/?(?:button|choices))&gt;/gi, '<$1>')
        .replace(/^<choices>\s*([\s\S]*?)\s*<\/choices>$/i, '$1')
        .replace(/<\/button>\s*<button>/gi, '</button>\n<button>');
    const lines = body.split(/\r?\n/).map(row => row.trim()).filter(Boolean);
    if (lines.length !== count) return '';
    const buttons = [];
    for (const [i, line] of lines.entries()) {
        const content = line.replace(/^<button>(.*)<\/button>$/i, '$1').trim();
        const number = /^(\d+)[.)]\s*/.exec(content);
        if (numbered && !number && !/^<button>.*<\/button>$/i.test(line)) return '';
        const text = content.slice(number?.[0].length ?? 0).trim();
        if (!text || /^(?:…|\.{3})$|[<>]|&lt;|&gt;|\((?:Time|Location|Status):/i.test(text) || (number && Number(number[1]) !== i + 1)) return '';
        buttons.push('<button>' + (i + 1) + '. ' + text + '</button>');
    }
    return '<choices>\n' + buttons.join('\n') + '\n</choices>';
}

export function authoredSceneChoices(text, count) {
    // A single earlier literal button example is not the terminal menu.
    const wrapper = Math.max(text.lastIndexOf('<choices>'), text.lastIndexOf('&lt;choices&gt;'));
    if (wrapper >= 0) {
        const block = formatSceneChoices(text.slice(wrapper), count);
        if (block) return { block, prose: text.slice(0, wrapper).trimEnd() };
    }
    const start = text.search(/(?:<|&lt;)(choices|button)(?:>|&gt;)|^#{0,4}[ \t]*\*{0,2}choices\*{0,2}:\s*\n(?=1[.)])/im);
    if (start < 0) return null;
    const body = text.slice(start).replace(/^#{0,4}[ \t]*\*{0,2}choices\*{0,2}:\s*\n/i, '');
    const block = formatSceneChoices(body, count);
    return block ? { block, prose: text.slice(0, start).trimEnd() } : null;
}

function sceneChoices(value, count, segments) {
    if (!count) return {};
    let choices = formatSceneChoices(value, count);
    const last = segments.at(-1);
    if (last.kind === 'narration') {
        const authored = authoredSceneChoices(last.text, count);
        if (authored) {
            if (choices && authored.block !== choices) invalid('Conflicting alternatives in choices and narration.');
            choices = authored.block;
            last.text = authored.prose;
            if (!last.text) segments.pop();
        }
    }
    if (segments.some(row => row.kind === 'narration' && stripCyoaChoiceBlocks(row.text) !== row.text.replace(/\n{3,}/g, '\n\n').trim())) {
        invalid('Keep alternatives outside narration and speaker cues.');
    }
    if (choices) return { choices };
    const partial = value != null && (!Array.isArray(value) || value.length > 0);
    return { missingChoices: count, ...(partial ? { invalidChoices: true } : {}) };
}

export function buildNpcSceneTool(candidates, { ending } = {}) {
    const rows = candidateRows(candidates);
    if (!rows.length) invalid('At least one native on-scene NPC candidate is required.');
    const keys = rows.map(row => row.id);
    const speaker = structuredClone(NPC_SEGMENT_SCHEMA);
    speaker.properties.npcKey.enum = keys;
    speaker.properties.dependsOnNpcKeys.items.enum = [...keys];
    const identityList = rows.map(row => `${row.id} = ${row.label}${row.basis ? ' (' + row.basis + ')' : ''}`).join('; ');
    return {
        type: 'function',
        function: {
            name: NPC_SCENE_TOOL_NAME,
            description: `${SCENE_TOOL_DESCRIPTION}\n\nNative on-scene NPC candidate identities: ${identityList}`,
            parameters: {
                type: 'object',
                additionalProperties: false,
                required: ['segments', ...(ending ? ['ending'] : []), ...(ending?.choiceCount ? ['choices'] : [])],
                properties: {
                    ...(ending ? { ending: SCENE_ENDING } : {}),
                    ...(ending?.choiceCount ? { choices: {
                        type: 'array', minItems: ending.choiceCount, maxItems: ending.choiceCount,
                        description: 'Numbered alternatives following CYOA_mode. One string each. The renderer adds button and choices tags. ' + DEFERRED_CHOICE_RULE,
                        items: { type: 'string' },
                    } } : {}),
                    segments: {
                        type: 'array',
                        minItems: 1,
                        maxItems: MAX_NPC_SCENE_SEGMENTS,
                        description: 'The full final reply in order. Do not omit requested speakers.',
                        items: { anyOf: [NARRATION_SEGMENT_SCHEMA, speaker] },
                    },
                },
            },
        },
    };
}

/** Validates prior-only audience references and exact native speaker identities before fan-out. */
export function normalizeNpcScenePlan(value, candidates, { priorNarration = [], ending } = {}) {
    const rows = candidateRows(candidates);
    const candidateById = new Map(rows.map(row => [row.id, row]));
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => key !== 'segments' && !(ending && key === 'ending') && !(ending?.choiceCount && key === 'choices'))
        || !Array.isArray(value.segments) || value.segments.length < 1 || value.segments.length > MAX_NPC_SCENE_SEGMENTS) {
        invalid('The NPC scene plan must contain a bounded ordered segment list.');
    }

    if (!Array.isArray(priorNarration) || priorNarration.some(row => !row || typeof row.id !== 'string'
        || !row.id.trim() || typeof row.text !== 'string' || !row.text.trim())) {
        invalid('Prior public narration must contain exact named text beats.');
    }
    const normalizedPriorNarration = priorNarration.map(row => ({ id: row.id, text: row.text }));
    const narrationById = new Map(normalizedPriorNarration.map(row => [row.id, { index: -1, text: row.text }]));
    if (narrationById.size !== normalizedPriorNarration.length) invalid('Prior narration beat IDs must be unique.');
    const seenSpeakers = new Set();
    const earlierSpeakers = new Set();
    const segments = [];
    let totalNarrationChars = 0;

    for (const raw of value.segments) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)
            || Object.keys(raw).some(key => !Object.hasOwn(SEGMENT_PROPERTIES, key))) {
            invalid('Each NPC scene segment must match the declared tool schema.');
        }
        const kind = Object.hasOwn(raw, 'kind') ? raw.kind : hasRecoverableNpcKind(raw) ? 'npc' : undefined;
        if (kind === 'narration') {
            const id = boundedString(raw.id, 'Narration beat ID', 64);
            const text = boundedString(raw.text, 'Narration beat text', MAX_NPC_SCENE_BEAT_CHARS);
            emptyString(raw.npcKey ?? '', 'npcKey');
            stringList(raw.visibleNarrationRefs ?? [], 'visibleNarrationRefs');
            stringList(raw.dependsOnNpcKeys ?? [], 'dependsOnNpcKeys');
            if (narrationById.has(id)) invalid('Narration beat IDs must be unique within the scene.');
            totalNarrationChars += text.length;
            if (totalNarrationChars > MAX_NPC_SCENE_CHARS) invalid('Narration text exceeds the scene limit.');
            narrationById.set(id, { index: segments.length, text });
            segments.push({ kind: 'narration', id, text });
            continue;
        }
        if (kind !== 'npc') invalid('Unknown NPC scene segment type.');
        emptyString(raw.text ?? '', 'text');
        const visibleNarrationRefs = stringList(raw.visibleNarrationRefs ?? [], 'visibleNarrationRefs');
        const dependsOnNpcKeys = stringList(raw.dependsOnNpcKeys ?? [], 'dependsOnNpcKeys');
        const npcKey = boundedString(raw.npcKey, 'NPC key', 256);
        if (!candidateById.has(npcKey)) invalid('An NPC key is not in the current native on-scene candidate set.');
        const suppliedId = raw.id ?? '';
        if (suppliedId !== '') {
            const [id] = stringList([suppliedId], 'NPC segment ID');
            if (candidateById.has(id) && id !== npcKey) invalid('An NPC segment ID cannot override a different native speaker key.');
        }
        if (['destination', 'addressed'].includes(candidateById.get(npcKey).basis) && !visibleNarrationRefs.length) {
            invalid('An arriving or addressed speaker needs an earlier public encounter or communication cue.');
        }
        if (seenSpeakers.has(npcKey)) invalid('Each selected NPC may speak only once in a scene plan.');
        for (const reference of visibleNarrationRefs) {
            if (!narrationById.has(reference)) invalid('An NPC can reference only preceding public narration beats.');
        }
        for (const dependency of dependsOnNpcKeys) {
            if (!earlierSpeakers.has(dependency)) invalid('An NPC can depend only on an earlier selected speaker.');
        }
        seenSpeakers.add(npcKey);
        earlierSpeakers.add(npcKey);
        segments.push({ kind: 'npc', npcKey, visibleNarrationRefs, dependsOnNpcKeys });
    }
    if (!seenSpeakers.size && !ending) invalid('A terminal NPC scene plan must include at least one NPC speaker.');
    const footer = ending && sceneFooter(value.ending, ending, segments);
    if (!segments.length) invalid('A footer alone does not complete a scene.');
    const alternatives = sceneChoices(value.choices, ending?.choiceCount, segments);
    // On an ordinary location/time turn a model can hand off a complete
    // silent scene. It still passes the executor's attributed speech checks.
    if (!seenSpeakers.size && (alternatives.missingChoices
        || !segments.some(row => /[\p{L}\p{N}]/u.test(row.text.replace(/<[^>]*>/g, ''))))) {
        invalid('A silent scene requires public narration and all configured alternatives.');
    }
    return { segments, ...alternatives, ...(ending ? { footer } : {}), ...(normalizedPriorNarration.length ? { priorNarration: normalizedPriorNarration } : {}) };
}

export function npcSceneInstruction(candidates, { afterRoll } = {}) {
    return scenePlannerInstruction(candidateRows(candidates), afterRoll);
}
