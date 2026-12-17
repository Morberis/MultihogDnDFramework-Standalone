import { describe, expect, test } from '@jest/globals';
import { requestWorldText } from '../src/multihog/world-model-request.js';

const base = () => ({ job: { id: 'job', kind: 'world-progression' }, run: { id: 'run' },
    profile: { provider: 'openai', config: { model: 'model', stream: false } }, secrets: { apiKey: 'private-fixture-key' },
    messages: [{ role: 'user', content: 'Committed world context.' }] });
describe('bounded world prose transport', () => {
    test('requires provider completion and does not mutate the frozen profile', async () => {
        const input = base(); let request;
        expect(await requestWorldText({ ...input, provider: { async *dispatch(value) {
            request = value; yield { type: 'delta', text: ' A complete report. ' }; yield { type: 'done' };
        } } })).toBe('A complete report.');
        expect(request.profile.config.stream).toBe(true); expect(input.profile.config.stream).toBe(false);
        await expect(requestWorldText({ ...input, provider: { async *dispatch() { yield { type: 'delta', text: 'Partial report.' }; } } }))
            .rejects.toMatchObject({ code: 'WORLD_PROGRESSION_INCOMPLETE' });
    });
    test('bounds prompt bytes before provider dispatch without silently truncating history', async () => {
        let dispatched = false;
        await expect(requestWorldText({ ...base(), errorPrefix: 'WORLD_CONSOLIDATION',
            messages: [{ role: 'user', content: 'é'.repeat(4 * 1024 * 1024 + 1) }], provider: { async *dispatch() { dispatched = true; } } }))
            .rejects.toMatchObject({ code: 'WORLD_CONSOLIDATION_CONTEXT_TOO_LARGE', status: 413 });
        expect(dispatched).toBe(false);
    });
    test('includes only the applicable previous validation error on retry', async () => {
        const input = base();
        input.job.error = { code: 'WORLD_SKELETON_INVALID_OUTPUT', message: 'Include a ### Title and description.' };
        const prompts = [];
        const provider = { async *dispatch(request) {
            prompts.push(request.messages);
            yield { type: 'delta', text: 'Complete world prose.' };
            yield { type: 'done' };
        } };
        await requestWorldText({ ...input, provider });
        await requestWorldText({ ...input, provider, errorPrefix: 'WORLD_SKELETON' });
        expect(prompts[0]).toEqual(input.messages);
        expect(prompts[1].at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining(input.job.error.message) });
        expect(input.messages).toHaveLength(1);
    });
    test('redacts secret-bearing provider errors before they can become job errors', async () => {
        await expect(requestWorldText({ ...base(), errorPrefix: 'WORLD_CONSOLIDATION', provider: { async *dispatch() {
            throw Object.assign(new Error('Rejected private-fixture-key'), { details: { response: 'private-fixture-key' } });
        } } })).rejects.toMatchObject({ code: 'WORLD_CONSOLIDATION_FAILED',
            message: 'Rejected [redacted]', details: { response: '[redacted]' } });
    });
});
