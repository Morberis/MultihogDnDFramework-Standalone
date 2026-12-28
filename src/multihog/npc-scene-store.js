import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { readNarratorToolResults, commitNarratorTool } from './narrator-tool-store.js';

export function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

export function digest(value) {
    return crypto.createHash('sha256').update(typeof value === 'string' ? value : stableStringify(value)).digest('hex');
}

function fail(message, code = 'NPC_SCENE_CHECKPOINT_CONFLICT', status = 409) {
    throw new MultihogStateError(message, code, status);
}


// Reuse the narrator's transaction, transcript limit, checksum and lease checks.
// Private receipts never enter the conversation or the tool drawer on replay.
const marker = 'gameplay-scene-v1';

export function saveScenePart(repository, job, key, value) {
    const call = { id: 'scene-' + digest([job.runId, key]), name: 'internal_scene', internal: marker, key };
    return commitNarratorTool(repository, { job, call, renderResult: () => value });
}

export function readNpcSceneCheckpoint(repository, runId) {
    let state;
    for (const { call, result } of readNarratorToolResults(repository.database, runId)) {
        if (call.internal !== marker) continue;
        if (call.key === 'plan') {
            state = { ...result, responses: Object.create(null), gameplayStages: Object.create(null) };
        } else if (!state) {
            fail('A recorded scene has no plan.');
        } else if (call.key.startsWith('speaker:')) {
            state.responses[call.key.slice(8)] = result;
        } else {
            state.gameplayStages[call.key] = result;
        }
    }
    return state;
}

export function assertNpcSceneCurrent(repository, job, expected, signal) {
    signal?.throwIfAborted();
    const current = repository.database.prepare(`SELECT 1 FROM multihog_generation_jobs
        WHERE id = ? AND run_id = ? AND lease_token = ? AND status = 'running' AND lease_expires_at > ?`)
        .get(job.id, job.runId, job.leaseToken, Date.now());
    if (!current) fail('The scene no longer owns the narrator job.', 'GENERATION_JOB_LEASE_CONFLICT');
    const state = readNpcSceneCheckpoint(repository, job.runId);
    if (state?.planChecksum !== expected.planChecksum) fail('The saved scene has changed.');
    return state;
}

// Rendering and map evidence must agree on which witness response became public.
export function terminalAttempt(text) {
    return typeof text === 'string' && /\r?\n\s*<attempt>([^<>\r\n]+)<\/attempt>\s*$/iu.exec(text);
}

export function storedSpeakerParts(state, npcKey) {
    const stored = state.responses?.[npcKey]?.text;
    const attempt = terminalAttempt(stored);
    if (!attempt) return { base: stored };
    const decision = state.gameplayStages?.[`witness:${npcKey}:decision`]?.result;
    const outcome = state.gameplayStages?.[`witness:${npcKey}:outcome`]?.result;
    return {
        base: stored.slice(0, attempt.index).trimEnd(),
        publicOutcome: typeof outcome?.text === 'string' ? outcome.text : decision?.text,
    };
}

/** Read a private plugin stage only when its exact public input is unchanged. */
export function readNpcSceneGameplayStage(repository, runId, key, input) {
    const state = readNpcSceneCheckpoint(repository, runId);
    const saved = state?.gameplayStages?.[String(key || '')];
    if (!saved) return null;
    const inputChecksum = digest(input);
    if (saved.inputChecksum !== inputChecksum || digest(saved.result) !== saved.resultChecksum) {
        fail('The staged NPC scene continuation does not match its original input.', 'NPC_SCENE_STAGE_CONFLICT', 409);
    }
    return structuredClone(saved.result);
}

export function checkpointNpcSceneGameplayStage(repository, { job, state, key, input, result, signal }) {
    assertNpcSceneCurrent(repository, job, state, signal);
    const row = { inputChecksum: digest(input), result, resultChecksum: digest(result) };
    const saved = saveScenePart(repository, job, key, row);
    if (saved.inputChecksum !== row.inputChecksum) fail('Scene input changed during generation.');
    return structuredClone(saved.result);
}
