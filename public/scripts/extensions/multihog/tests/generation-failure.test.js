import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
    isServerGenerationFailureHandled,
    markServerGenerationFailureHandled,
} from '../../../multihog/generation-failure.js';

describe('server generation failure handling', () => {
    it('tracks handled error objects without mutating them, including frozen errors', () => {
        const plain = new Error('Lorebook Agent is still running.');
        const frozen = Object.freeze(Object.assign(new Error('Blocked'), { code: 'TURN_BARRIER_PENDING' }));

        expect(isServerGenerationFailureHandled(plain)).toBe(false);
        expect(isServerGenerationFailureHandled(null)).toBe(false);
        expect(isServerGenerationFailureHandled('string error')).toBe(false);

        expect(markServerGenerationFailureHandled(plain)).toBe(plain);
        expect(markServerGenerationFailureHandled(frozen)).toBe(frozen);
        expect(isServerGenerationFailureHandled(plain)).toBe(true);
        expect(isServerGenerationFailureHandled(frozen)).toBe(true);
    });

    it('prevents duplicate toasts between core generation failure reporting and Multihog callers', () => {
        const core = readFileSync(new URL('../../../../script.js', import.meta.url), 'utf8');
        const reportFn = core.slice(
            core.indexOf('function reportServerGenerationFailure('),
            core.indexOf('const generationDraftDisplay'),
        );
        const submitFn = core.slice(
            core.indexOf('async function submitThroughServerGeneration('),
            core.indexOf('registerUserMessageSubmitter(async'),
        );
        expect(reportFn).toContain('markServerGenerationFailureHandled(error)');
        expect(submitFn).toContain('markServerGenerationFailureHandled(error)');

        for (const file of ['../index.js', '../quickstart.js', '../adventure-wizard.js']) {
            const source = readFileSync(new URL(file, import.meta.url), 'utf8');
            expect(source).toContain('isServerGenerationFailureHandled(');
        }
    });
});
