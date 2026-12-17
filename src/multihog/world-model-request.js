import { modelCorrection } from './model-correction.js';
import { MultihogStateError } from './errors.js';
import { redactSecrets } from './provider-dispatch.js';
import { collectModelText } from './model-text.js';

/** Bounded, provider-normalized world prose. Partial output never reaches a lore mutation. */
export async function requestWorldText({ provider, job, run, profile, secrets, messages,
    purpose = job.kind, errorPrefix = 'WORLD_PROGRESSION' }) {
    const correctable = ['INVALID_REPORT', 'INVALID_OUTPUT', 'INVALID_SUMMARY', 'EMPTY', 'RESPONSE_TOO_LARGE', 'UNEXPECTED_TOOL_CALL'];
    const previousError = correctable.some(suffix => job.error?.code === `${errorPrefix}_${suffix}`) ? job.error : null;
    let text;
    try {
        text = await collectModelText(provider, { purpose, runId: run.id, jobId: job.id, secrets, messages: [...messages, ...modelCorrection(previousError)],
            profile: { ...profile, config: { ...profile.config, stream: true } } }, { errorPrefix });
    } catch (error) {
        throw new MultihogStateError(redactSecrets(error.message, secrets), error.code || `${errorPrefix}_FAILED`,
            error.status || 502, redactSecrets(error.details, secrets));
    }
    if (/\[\/?(?:CORE|MAP)\]/i.test(text)) throw new MultihogStateError(
        'Return plain world prose. Remove [CORE] and [MAP] blocks and their delimiters.', `${errorPrefix}_INVALID_REPORT`, 502);
    return text.trim();
}
