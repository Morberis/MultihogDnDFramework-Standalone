import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    identity: { state: 'loading' },
    load: vi.fn(),
    submit: vi.fn(),
    controller: new AbortController(),
    readComponent: vi.fn(() => ({ value: {} })),
}));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: mocks.readComponent }));
vi.mock('../../../chat-state-client.js', () => ({
    getChatIdentity: () => mocks.identity,
    getChatViewSignal: () => mocks.controller.signal,
}));
vi.mock('../../../multihog/campaign-lore-views.js', () => ({ readCampaignMaps: mocks.load }));
vi.mock('../../../chat-submission-service.js', () => ({ submitEvolutionTask: mocks.submit, stopEvolutionTask: vi.fn() }));
vi.mock('../src/state/section-enabled.js', () => ({ isLocationMappingEnabled: () => true }));

import { listMappedEvolutionSites, loadMappedEvolutionSite, runMapEvolutionPass } from '../map-evolution.js';

describe('Evolution picker startup', () => {
    beforeEach(() => {
        mocks.load.mockReset();
        mocks.submit.mockReset();
        mocks.readComponent.mockReset().mockReturnValue({ value: {} });
        mocks.identity = { state: 'loading' };
        mocks.controller = new AbortController();
    });

    it.each(['loading', 'failed', 'idle'])('does not query a lore scope while chat state is %s', async state => {
        mocks.identity = { state };
        expect(await listMappedEvolutionSites()).toEqual([]);
        expect(await loadMappedEvolutionSite('Old Ward')).toBeNull();
        expect(mocks.load).not.toHaveBeenCalled();
    });

    it('still surfaces real scoped read failures after loading', async () => {
        mocks.identity = { state: 'loaded', chatId: 'A' };
        mocks.load.mockRejectedValue(new Error('Scope unavailable'));
        await expect(listMappedEvolutionSites()).rejects.toThrow('Scope unavailable');
        await expect(loadMappedEvolutionSite('LOC:1')).rejects.toThrow('Scope unavailable');
    });

    it('does not publish a delayed map read after A to B to A navigation', async () => {
        mocks.identity = { state: 'loaded', chatId: 'A' };
        let release;
        mocks.load.mockImplementation(() => new Promise(resolve => { release = resolve; }));
        const pending = listMappedEvolutionSites();
        mocks.controller.abort();
        mocks.controller = new AbortController();
        release({ sites: [{ siteRoot: 'Old Ward', entryId: 'LOC:1', document: {} }] });
        expect(await pending).toEqual([]);
    });

    it('targets equal labels by ID and rejects legacy labels or malformed intent before reading', async () => {
        mocks.identity = { state: 'loaded', chatId: 'A' };
        mocks.submit.mockReset().mockResolvedValue({ status: 'finalized', jobResults: [] });
        mocks.load.mockResolvedValue({ sites: [
            { entryId: 'LOC:1', siteRoot: 'Old Ward', document: {} },
            { entryId: 'LOC:2', siteRoot: 'Old Ward', document: {} },
        ] });
        expect((await runMapEvolutionPass({ isManual: true, siteIds: ['LOC:2'] })).ok).toBe(true);
        expect(mocks.submit).toHaveBeenCalledWith(expect.objectContaining({ siteIds: ['LOC:2'] }), { stopSignal: undefined });
        expect((await loadMappedEvolutionSite('LOC:2')).entryId).toBe('LOC:2');
        mocks.load.mockClear();
        for (const intent of [{ siteRoots: ['Old Ward'] }, { siteIds: 'LOC:2' },
            { siteIds: ['Old Ward'] }, { siteIds: ['LOC:2', 'LOC:2'] }]) {
            expect(await runMapEvolutionPass({ isManual: true, ...intent })).toMatchObject({ code: 'MAP_SITE_ID_REQUIRED' });
        }
        expect(await loadMappedEvolutionSite('Old Ward')).toBeNull();
        expect(mocks.load).not.toHaveBeenCalled();
    });

    it('does not queue a pass stopped during the scoped map read', async () => {
        mocks.identity = { state: 'loaded', chatId: 'A' };
        mocks.submit.mockClear();
        const load = Promise.withResolvers();
        mocks.load.mockReturnValue(load.promise);
        const stop = new AbortController();
        const pass = runMapEvolutionPass({ siteIds: ['LOC:1'], stopSignal: stop.signal });
        stop.abort();
        load.resolve({ sites: [{ siteRoot: 'Old Ward', entryId: 'LOC:1', document: {} }] });
        expect(await pass).toMatchObject({ ok: false, skipped: 'stopped' });
        expect(mocks.submit).not.toHaveBeenCalled();
    });

    it('uses the configured tick scope when Evolve Now omits explicit siteIds', async () => {
        mocks.identity = { state: 'loaded', chatId: 'A' };
        mocks.submit.mockResolvedValue({ status: 'finalized', jobResults: [] });
        mocks.load.mockResolvedValue({
            currentLocation: 'The Watch-Tower > Lock-Room',
            sites: [
                { entryId: 'LOC:1', siteRoot: 'River Cities', document: {} },
                { entryId: 'LOC:2', siteRoot: 'Haskhold', document: {} },
            ],
        });

        mocks.readComponent.mockImplementation(component => component === 'scheduler'
            ? { value: { mapEvolutionTickScope: 'all' } } : { value: {} });
        expect((await runMapEvolutionPass({ isManual: true })).ok).toBe(true);
        expect(mocks.submit).toHaveBeenLastCalledWith(expect.objectContaining({ siteIds: ['LOC:1', 'LOC:2'] }), { stopSignal: undefined });

        mocks.readComponent.mockImplementation((component, options) => {
            if (component === 'scheduler') {
                expect(options.fields).toEqual(['mapEvolutionTickScope']);
                return { value: { mapEvolutionTickScope: 'selected' } };
            }
            if (component === 'map') {
                expect(options.fields).toEqual(['mapEvolutionSelectedSiteIds']);
                return { value: { mapEvolutionSelectedSiteIds: ['LOC:2'] } };
            }
            return { value: {} };
        });
        expect((await runMapEvolutionPass({ isManual: true })).ok).toBe(true);
        expect(mocks.submit).toHaveBeenLastCalledWith(expect.objectContaining({ siteIds: ['LOC:2'] }), { stopSignal: undefined });

        mocks.readComponent.mockImplementation(component => component === 'scheduler'
            ? { value: { mapEvolutionTickScope: 'active' } } : { value: {} });
        expect(await runMapEvolutionPass({ isManual: true })).toMatchObject({ ok: false, code: 'MAP_SITE_REQUIRED' });
    });
});
