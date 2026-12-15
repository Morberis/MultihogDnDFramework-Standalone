import { normalizeProviderUsage } from './provider-accounting.js';
import { Readable } from 'node:stream';

const TRAILER_DEADLINE_MS = 750;
const MAX_FRAME_BUFFER = 256 * 1024;

/** Telemetry has its own bounded reader. A usage trailer never delays the reply/tool barrier. */
export function observeProviderUsage(body, record, { deadlineMs = TRAILER_DEADLINE_MS } = {}) {
    const [output, telemetry] = (body.tee ? body : Readable.toWeb(body)).tee();
    const reader = telemetry.getReader(), decoder = new TextDecoder();
    let buffer = '', usage = null, invalid = false, outcome = null, closed = false, timer, reported = false;
    const report = () => {
        if (!closed || !outcome || reported) return;
        reported = true; clearTimeout(timer);
        try {
            Promise.resolve(record({ outcome, usage, usageStatus: usage ? 'reported' : invalid ? 'invalid' : 'missing' }))
                .catch(() => console.warn('[Multihog] Provider accounting could not be recorded.'));
        } catch { console.warn('[Multihog] Provider accounting could not be recorded.'); }
    };
    const inspect = frame => {
        const lines = frame.split(/\r?\n/);
        const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim() || '';
        const data = lines.filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trimStart()).join('\n').trim();
        if (data === '[DONE]') return true;
        try {
            const payload = JSON.parse(data);
            const rawUsage = payload.usage !== undefined ? payload.usage : payload.response?.usage;
            if (rawUsage != null) {
                const normalized = normalizeProviderUsage(rawUsage);
                if (normalized) usage = normalized; else invalid = true;
            }
            const eventType = event || payload.type || '';
            if (['response.completed', 'response.incomplete', 'response.failed'].includes(eventType)) {
                return true;
            }
        } catch { /* Invalid telemetry never turns an acknowledged reply into a failure. */ }
        return false;
    };
    const reading = (async () => {
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) { buffer += decoder.decode(); if (buffer) inspect(buffer); break; }
                buffer += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
                const frames = buffer.split(/\r?\n\r?\n/); buffer = frames.pop() || '';
                if (buffer.length > MAX_FRAME_BUFFER) { buffer = ''; invalid = true; }
                if (frames.some(inspect)) break;
            }
        } catch { /* Transport cancellation leaves explicitly missing usage, never fabricated zeros. */ }
        finally {
            closed = true; report();
            // The output branch owns foreground completion; cancelling this branch alone must not wait for it.
            void reader.cancel().catch(() => {});
        }
    })();
    void reading.catch(() => {});
    return {
        body: output,
        finish(result) {
            if (outcome) return;
            outcome = result;
            report();
            if (!closed) {
                timer = setTimeout(() => { closed = true; report(); void reader.cancel().catch(() => {}); }, deadlineMs);
                timer.unref?.();
            }
        },
    };
}
