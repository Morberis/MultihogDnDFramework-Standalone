import { beforeEach, describe, expect, it } from 'vitest';
import {
    clearOnboardingDraft,
    createOnboardingDraftState,
    patchOnboardingDraft,
    readOnboardingDraft,
} from '../../../multihog/onboarding-draft-state.js';

describe('onboarding-draft-state', () => {
    beforeEach(() => {
        localStorage.clear();
        clearOnboardingDraft();
    });

    it('persists and merges section drafts across fresh instances (simulating F5 reload)', () => {
        patchOnboardingDraft('adventureWizard', {
            open: true,
            activeTab: 'adventure',
            genre: 'scifi',
            premise: 'Orbital station in lockdown',
            countLoc: 3,
            startingCircumstances: 'Alarms sound across Dock 4.',
        });
        patchOnboardingDraft('quickStart', {
            genre: 'horror',
            name: 'Evelyn Crane',
            instructions: 'Fog-shrouded lighthouse keeper',
        });
        patchOnboardingDraft('otherWays', {
            open: true,
            rolledName: 'Garrick Ironclad',
        });

        const afterReload = createOnboardingDraftState();
        expect(afterReload.read('adventureWizard')).toEqual({
            open: true,
            activeTab: 'adventure',
            genre: 'scifi',
            premise: 'Orbital station in lockdown',
            countLoc: 3,
            startingCircumstances: 'Alarms sound across Dock 4.',
        });
        expect(afterReload.read('quickStart')).toEqual({
            genre: 'horror',
            name: 'Evelyn Crane',
            instructions: 'Fog-shrouded lighthouse keeper',
        });
        expect(afterReload.read('otherWays')).toEqual({
            open: true,
            rolledName: 'Garrick Ironclad',
        });
    });

    it('rejects unknown sections, truncates oversized strings, and clears sections cleanly', () => {
        expect(() => readOnboardingDraft('unknown')).toThrow(TypeError);
        const huge = 'x'.repeat(12000);
        patchOnboardingDraft('quickStart', { instructions: huge, ignored: { nested: true } });
        const saved = readOnboardingDraft('quickStart');
        expect(saved.instructions).toHaveLength(8000);
        expect(saved).not.toHaveProperty('ignored');

        clearOnboardingDraft('quickStart');
        expect(readOnboardingDraft('quickStart')).toBeNull();
    });

    it('falls back safely when localStorage contains corrupt JSON or throws', () => {
        localStorage.setItem('multihog_onboarding_drafts_v1', '{bad json');
        expect(readOnboardingDraft('adventureWizard')).toBeNull();

        const throwingStore = createOnboardingDraftState({
            storage: () => ({
                getItem() { throw new Error('denied'); },
                setItem() { throw new Error('quota'); },
                removeItem() { throw new Error('denied'); },
            }),
        });
        throwingStore.patch('characterCreator', { name: 'Lyra' });
        expect(throwingStore.read('characterCreator')).toEqual({ name: 'Lyra' });
    });
});
