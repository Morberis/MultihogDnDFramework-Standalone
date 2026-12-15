import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEvolutionPanelEditor, readEvolutionPanelState } from '../../../multihog/evolution-panel-state.js';
import { MAP_EVOLUTION_CURVEBALL_DEFAULTS } from '../map-evolution-curveballs.js';
afterEach(() => vi.useRealTimers());
function fixture(component = 'scheduler') {
    let identity = { state: 'loaded', chatId: 'a' };
    const fence = new AbortController(), drains = new Set();
    const read = vi.fn(name => ({ component: name, scopeId: name === 'global-config' ? 'current' : 'a', revision: 3,
        value: name === 'global-config' ? { mapEvolutionEnabled: true, mapEvolutionIntervalHours: 8, mapEvolutionOnSiteIntervalHours: 1, mapEvolutionOnSiteIntervalMinutes: 0 }
            : name === 'campaign-config' ? { mapEvolutionCurveballs: structuredClone(MAP_EVOLUTION_CURVEBALL_DEFAULTS) }
                : name === 'tracker' ? { currentMemo: 'Memo' } : { mapEvolutionLastSiteId: 'LOC:1', mapEvolutionLastFiredBySite: { 'LOC:1': 120 },
                    mapEvolutionTickScope: 'all', mapEvolutionTickCount: 2, mapEvolutionTickRandomize: true, mapEvolutionIntervalHoursBySite: {} } }));
    const commit = vi.fn(async (value, options) => ({ component, scopeId: component === 'global-config' ? 'current' : 'a', revision: options.expectedRevision + 1, value: structuredClone(value) }));
    const saved = vi.fn();
    const options = { identity: () => identity, signal: () => fence.signal, read, global: commit, campaign: commit,
        register: drain => { drains.add(drain); return () => drains.delete(drain); }, mutationId: vi.fn(() => 'evo-id'), onSaved: saved };
    return { editor: createEvolutionPanelEditor(component, options), options, commit, saved, drains, fence,
        navigate() { identity = { state: 'loaded', chatId: 'b' }; } };
}
describe('Evolution owning panel preferences', () => {
    it('coalesces global intervals without serializing campaign clocks', async () => {
        vi.useFakeTimers(); const f = fixture('global-config');
        f.editor.stage({ mapEvolutionIntervalHours: 12 }); f.editor.stage({ mapEvolutionOnSiteIntervalHours: 0, mapEvolutionOnSiteIntervalMinutes: 30 });
        await vi.advanceTimersByTimeAsync(599); expect(f.commit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.commit).toHaveBeenCalledExactlyOnceWith({ mapEvolutionIntervalHours: 12, mapEvolutionOnSiteIntervalHours: 0, mapEvolutionOnSiteIntervalMinutes: 30 },
            { expectedRevision: 3, mutationId: 'evo-id' }); expect(f.drains.size).toBe(0);
    });
    it('writes tick policy to the captured scheduler and rejects foreign fields or invalid bounds', async () => {
        const f = fixture(); await f.editor.save({ mapEvolutionTickScope: 'selected', mapEvolutionTickCount: 0, mapEvolutionTickRandomize: false });
        expect(f.commit.mock.calls[0][1]).toMatchObject({ chatId: 'a', component: 'scheduler', expectedRevision: 3 });
        for (const value of [{ mapEvolutionTickScope: 'invalid' }, { mapEvolutionTickCount: 51 }, { mapEvolutionIntervalHours: 4 }, { mapEvolutionLastFiredBySite: { 'LOC:1': 99 } }]) {
            expect(() => f.editor.stage(value)).toThrow('owning Evolution');
        }
        const g = fixture('global-config'); expect(() => g.editor.stage({ mapEvolutionOnSiteIntervalMinutes: 60 })).toThrow('owning Evolution');
    });
    it('accepts the existing count tick scope from the shared scheduling enum', async () => {
        const f = fixture(); await f.editor.save({ mapEvolutionTickScope: 'count' });
        expect(f.commit.mock.calls[0][0]).toEqual({ mapEvolutionTickScope: 'count' });
    });
    it('keeps an independent reset envelope and retries it exactly after an uncertain result', async () => {
        const f = fixture(); f.commit.mockRejectedValueOnce(new TypeError('lost ack'));
        const reset = {}; f.editor.stage({ mapEvolutionLastFiredBySite: reset, mapEvolutionNextDueBySite: {} }, 0); reset.injected = 500;
        await expect(f.editor.flush()).rejects.toThrow('lost ack'); expect(f.saved).not.toHaveBeenCalled();
        expect(f.editor.hasPending('mapEvolutionLastFiredBySite')).toBe(true);
        await f.editor.flush(); expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]);
        expect(f.commit.mock.calls[0][0]).toEqual({ mapEvolutionLastFiredBySite: {}, mapEvolutionNextDueBySite: {} }); expect(f.saved).toHaveBeenCalledOnce();
    });
    it('requires an empty acknowledged watermark map and preserves failed drafts', async () => {
        const f = fixture(); f.commit.mockResolvedValueOnce({ scopeId: 'a', component: 'scheduler', revision: 4,
            value: { mapEvolutionLastFiredBySite: { 'LOC:1': 120 } } });
        await expect(f.editor.save({ mapEvolutionLastFiredBySite: {}, mapEvolutionNextDueBySite: {} })).rejects.toThrow('Invalid Evolution'); expect(f.saved).not.toHaveBeenCalled();
        expect(f.editor.hasPending('mapEvolutionLastFiredBySite')).toBe(true); f.fence.abort();
    });
    it('fences navigation and same-chat reload before dispatch and publication', async () => {
        const f = fixture(); f.editor.stage({ mapEvolutionTickCount: 4 }, 0); f.navigate();
        await expect(f.editor.flush()).rejects.toMatchObject({ code: 'CHAT_CHANGED' }); expect(f.commit).not.toHaveBeenCalled(); f.fence.abort();
        const g = fixture(); let finish;
        g.commit.mockImplementationOnce(value => new Promise(resolve => { finish = () => resolve({ scopeId: 'a', component: 'scheduler', revision: 4, value }); }));
        const pending = g.editor.save({ mapEvolutionTickCount: 4 }); g.fence.abort(); finish();
        await expect(pending).rejects.toMatchObject({ code: 'CHAT_CHANGED' }); expect(g.saved).not.toHaveBeenCalled();
    });
    it('reads explicit current-campaign schedule fields and never a map body or all settings', () => {
        const f = fixture(); const state = readEvolutionPanelState(f.options);
        expect(state.currentMemo).toBe('Memo'); expect(state.mapEvolutionLastSiteId).toBe('LOC:1');
        expect(state.mapEvolutionCurveballs).toEqual(MAP_EVOLUTION_CURVEBALL_DEFAULTS);
        expect(f.options.read.mock.calls.map(([name]) => name)).toEqual(['global-config', 'campaign-config', 'scheduler', 'tracker']);
        expect(f.options.read.mock.calls[2][1].fields).toContain('mapEvolutionIntervalHoursBySite');
        expect(readEvolutionPanelState({ ...f.options, identity: () => ({ state: 'failed' }) }).available).toBe(false);
        expect(() => readEvolutionPanelState({ ...f.options, read: () => ({ scopeId: 'foreign', value: {} }) })).toThrow('not loaded');
    });
    it('validates and commits curveball weights to campaign-config', async () => {
        const f = fixture('campaign-config');
        const custom = { enabled: true, meanHours: 48, weights: [40, 15, 15, 10, 10, 5, 5] };
        await f.editor.save({ mapEvolutionCurveballs: custom });
        expect(f.commit).toHaveBeenCalledExactlyOnceWith({ mapEvolutionCurveballs: custom },
            expect.objectContaining({ chatId: 'a', component: 'campaign-config', expectedRevision: 3 }));
        expect(() => f.editor.stage({ mapEvolutionCurveballs: { ...custom, weights: [50, 50, 1, 0, 0, 0, 0] } })).toThrow('owning Evolution');
    });
});
