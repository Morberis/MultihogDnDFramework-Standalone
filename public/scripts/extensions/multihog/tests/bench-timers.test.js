import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BENCH_TOOL, benchTriggerMode, parseBenchTags } from '../../../multihog/bench-contract.js';
import { composeNarratorMessages } from '../../../multihog/prompt-snapshot.js';
import { applyBenchCommands, removeDepartedPartyMembers } from '../memo-processor.js';
import { ensureMultihogSchema } from '../../../../../src/multihog/schema.js';
import {
    benchPartyMember, captureBenchReturns, commitBenchReturns, EARLY_BENCH_RETURN, expectedBenchReturnAt, overdueBenchNames, updateBenchTimers,
} from '../../../../../src/multihog/bench-timers.js';

const memberKey = randomUUID();
const chatId = randomUUID();
const clock = time => `[TIME]\nDay 1, ${time}\n[/TIME]`;
const sheet = '[BENCHED PARTY]\nGarrick: 20/20 HP\nKey Skills: Perception +2\nStatus: Benched (scouting the mill)\n[/BENCHED PARTY]';

describe('code-backed bench returns', () => {
    let database;
    beforeEach(() => {
        database = new DatabaseSync(':memory:');
        database.exec('CREATE TABLE chats (id TEXT PRIMARY KEY); CREATE TABLE chat_messages (message_id TEXT PRIMARY KEY)');
        ensureMultihogSchema(database);
        database.prepare('INSERT INTO chats VALUES (?)').run(chatId);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        database.close();
    });

    const request = { memberKey, name: 'Garrick', task: 'scouting the mill', etaHours: 2, dc: 14, currentWorldTime: 360 };
    const timer = (database, id) => database.prepare('SELECT * FROM multihog_bench_timers WHERE chat_id = ? AND id = ?').get(chatId, id);

    it('clamps both bounds, anchors world time, and reuses an identical active schedule', () => {
        const minimum = { ...request, etaHours: -4, dc: -6 };
        const first = benchPartyMember(database, chatId, minimum);
        expect(timer(database, first)).toMatchObject({ benched_at: 360, return_at: 420, dc: 5, status: 'BENCHED' });
        expect(benchPartyMember(database, chatId, minimum, { previousId: first })).toBe(first);
        const maximum = benchPartyMember(database, chatId, { ...request, etaHours: 800, dc: 45 }, { previousId: first, rng: () => 1 });
        expect(timer(database, maximum)).toMatchObject({ return_at: 360 + 720 * 60, dc: 30 });
    });

    it('clears the active timer when the player intercepts a member before the due minute', () => {
        const id = benchPartyMember(database, chatId, request, { rng: () => 1 });
        const tracker = { currentMemo: `${clock('07:00')}\n${sheet}`,
            memoActorBindings: { [memberKey]: { label: 'Garrick' } }, benchTimerIds: { [memberKey]: id } };
        const currentMemo = applyBenchCommands(tracker.currentMemo, tracker.currentMemo, { benches: [], unbenches: ['Garrick'] });
        const next = { ...tracker, currentMemo };
        updateBenchTimers(database, chatId, tracker, next, 10);
        expect(next.benchTimerIds).toBeUndefined();
        expect(next.currentMemo).toContain('[PARTY]');
        next.currentMemo = next.currentMemo.replace('07:00', '08:00');
        expect(captureBenchReturns(database, { chatId, tracker: next })).toEqual([]);
        expect(timer(database, id)).toMatchObject({ status: 'RESOLVED', roll_result_json: null });
    });

    it.each([[1, 'CRITICAL FAILURE'], [2, 'CRITICAL FAILURE'], [3, 'FAILURE'], [12, 'SUCCESS'], [20, 'CRITICAL SUCCESS']])(
        'persists a roll of %i as %s and reuses it until a variant commits delivery', (roll, tier) => {
            const rng = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(buffer => {
                buffer[0] = roll - 1;
                return buffer;
            });
            const id = benchPartyMember(database, chatId, request, { modifier: 2, rng: () => 1 });
            const tracker = { currentMemo: `${clock('07:59')}\n${sheet}`,
                memoActorBindings: { [memberKey]: { label: 'Garrick' } }, benchTimerIds: { [memberKey]: id } };
            const capture = options => captureBenchReturns(database, { chatId, tracker, ...options });
            expect(capture()).toEqual([]);
            expect(rng).not.toHaveBeenCalled();
            tracker.currentMemo = `${clock('08:00')}\n${sheet}`;
            const result = capture();
            expect(result[0].text).not.toContain('TIMING');
            expect(result[0].text).toContain(`Pre-return check: ${tier} (rolled ${roll} + 2 = ${roll + 2} vs DC 14)`);
            expect(timer(database, id)).toMatchObject({ status: 'PENDING_RESOLUTION' });
            expect(JSON.parse(timer(database, id).roll_result_json)).toMatchObject({ roll, modifier: 2, total: roll + 2, dc: 14, tier });
            expect(capture()).toEqual(result);
            expect(rng).toHaveBeenCalledTimes(1);
            const messageId = randomUUID(), variantId = randomUUID();
            database.prepare('INSERT INTO chat_messages VALUES (?)').run(messageId);
            database.prepare("INSERT INTO multihog_message_variants(id, chat_id, message_id, payload_json, checksum, created_at) VALUES (?, ?, ?, '{}', '', 0)")
                .run(variantId, chatId, messageId);
            database.prepare('INSERT INTO multihog_variant_selection(message_id, variant_id, selected_at) VALUES (?, ?, 0)')
                .run(messageId, variantId);
            commitBenchReturns(database, chatId, variantId, result, { finalize: true });
            expect(timer(database, id).status).toBe(tier === 'CRITICAL FAILURE' ? 'OVERDUE' : 'RESOLVED');
            expect(overdueBenchNames(database, chatId, tracker)).toEqual(tier === 'CRITICAL FAILURE' ? ['Garrick'] : []);
            expect(capture()).toEqual([]);
            expect(capture({ mode: 'swipe', targetMessageId: messageId })).toEqual(result);
            const currentMemo = tier === 'CRITICAL FAILURE' ? removeDepartedPartyMembers(tracker.currentMemo, ['Garrick'])
                : applyBenchCommands(tracker.currentMemo, tracker.currentMemo, { benches: [], unbenches: ['Garrick'] });
            const next = { ...tracker, currentMemo };
            updateBenchTimers(database, chatId, tracker, next, 10);
            expect(next.benchTimerIds).toBeUndefined();
            expect(timer(database, id).status).toBe('RESOLVED');
        },
    );

    it('rolls once per eligible absence, applies the hour floor, and projects the original ETA', () => {
        const rng = vi.fn().mockReturnValue(0);
        const id = benchPartyMember(database, chatId, request, { rng });
        expect(benchPartyMember(database, chatId, request, { previousId: id, rng })).toBe(id);
        expect(rng).toHaveBeenCalledTimes(2);
        expect(timer(database, id)).toMatchObject({ is_early: 1, benched_at: 360, return_at: 420, original_return_at: 480 });
        expect(expectedBenchReturnAt(timer(database, id))).toBe(480);
        const shortOrDisabled = vi.fn().mockReturnValue(0);
        const short = benchPartyMember(database, chatId, { ...request, etaHours: 1.99 }, { rng: shortOrDisabled });
        const disabled = benchPartyMember(database, chatId, request, {
            rng: shortOrDisabled, config: { ...EARLY_BENCH_RETURN, earlyReturnChance: 0 },
        });
        expect(timer(database, short).is_early).toBe(0);
        expect(timer(database, disabled)).toMatchObject({ is_early: 0, return_at: 480, original_return_at: 480 });
        expect(shortOrDisabled).not.toHaveBeenCalled();
        const miss = benchPartyMember(database, chatId, request, { rng: () => EARLY_BENCH_RETURN.earlyReturnChance });
        expect(timer(database, miss)).toMatchObject({ is_early: 0, return_at: 480, original_return_at: 480 });
    });

    it.each(['07:00', '08:00', '08:30'])('uses the clock at first delivery (%s) and preserves the exact directive on retry', time => {
        const id = benchPartyMember(database, chatId, request, { rng: () => 0 });
        const tracker = { currentMemo: `${clock('06:59')}\n${sheet}`,
            memoActorBindings: { [memberKey]: { label: 'Garrick' } }, benchTimerIds: { [memberKey]: id } };
        const die = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(buffer => {
            buffer[0] = 0;
            return buffer;
        });
        expect(captureBenchReturns(database, { chatId, tracker })).toEqual([]);
        tracker.currentMemo = `${clock(time)}\n${sheet}`;
        const result = captureBenchReturns(database, { chatId, tracker });
        expect(result[0].text.includes('TIMING: Returned EARLY (after 1h of an expected 2h)')).toBe(time === '07:00');
        expect(result[0].text.includes('overdue silence')).toBe(time !== '07:00');
        expect(result[0].text).toContain('CRITICAL FAILURE');
        const frozen = timer(database, id);
        tracker.currentMemo = `${clock('09:00')}\n${sheet}`;
        expect(captureBenchReturns(database, { chatId, tracker })).toEqual(result);
        expect(timer(database, id)).toEqual(frozen);
        expect(die).toHaveBeenCalledTimes(1);
    });

    it('anchors an early roll made before the campaign has a clock without drawing again', () => {
        const id = benchPartyMember(database, chatId, { ...request, currentWorldTime: null }, { rng: () => 0 });
        expect(expectedBenchReturnAt(timer(database, id))).toBeNull();
        const tracker = { currentMemo: `${clock('06:00')}\n${sheet}`,
            memoActorBindings: { [memberKey]: { label: 'Garrick' } }, benchTimerIds: { [memberKey]: id } };
        expect(captureBenchReturns(database, { chatId, tracker })).toEqual([]);
        expect(timer(database, id)).toMatchObject({ return_at: 420, original_return_at: 480, is_early: 1 });
    });

    it('backfills legacy timers as ordinary returns and preserves an unanchored timer', () => {
        const anchored = benchPartyMember(database, chatId, request, { rng: () => 1 });
        const waiting = benchPartyMember(database, chatId, { ...request, currentWorldTime: null }, { rng: () => 1 });
        database.exec(`
            ALTER TABLE multihog_bench_timers DROP COLUMN trigger_duration;
            ALTER TABLE multihog_bench_timers DROP COLUMN is_early;
            ALTER TABLE multihog_bench_timers DROP COLUMN original_return_at;
        `);
        ensureMultihogSchema(database);
        ensureMultihogSchema(database);
        expect(timer(database, anchored)).toMatchObject({ return_at: 480, original_return_at: 480, is_early: 0 });
        expect(expectedBenchReturnAt(timer(database, waiting))).toBeNull();
    });
});

it('parses valid annotations with optional surrounding whitespace and ignores prose or malformed fields', () => {
    expect(parseBenchTags('*(Benched: Garrick— scouting the mill | ETA: 2.5 h | DC: 14 )*\nGarrick was benched.\n*(Benched: Garrick — mill | ETA: later | DC: 14)*'))
        .toEqual([{ name: 'Garrick', task: 'scouting the mill', eta_hours: 2.5, dc: 14 }]);
});

it.each(['tool', 'tag'])('includes only the selected %s trigger and keeps actual ETAs out of the GM history', mode => {
    const snapshot = {
        benchTriggerMode: benchTriggerMode({ benchTriggerMode: mode }),
        managedMain: '<[PARTY]_mechanics><leaving_vs_benching>Temporary separations.</leaving_vs_benching><bench_ETA_system>old check</bench_ETA_system></[PARTY]_mechanics>',
        components: { tracker: { value: { currentMemo: sheet } } },
        chat: { messages: [{ mes: '*(Benched: Garrick — scouting the mill | ETA: 9h | DC: 22)*' },
            { is_system: true, extra: { tool_invocations: [{ name: BENCH_TOOL.function.name, parameters: { eta_hours: 9 } }] } }] },
    };
    const messages = JSON.stringify(composeNarratorMessages(snapshot));
    expect(messages.includes('call BenchPartyMember')).toBe(mode === 'tool');
    expect(messages.includes('ETA: 6h')).toBe(mode === 'tag');
    expect(messages).toContain('Do NOT spontaneously return or unbench a benched party member.');
    expect(messages).toContain('physically travels to their location to intercept them early');
    expect(messages).toContain('Garrick (Benched — scouting the mill)');
    expect(messages).not.toMatch(/bench_ETA_system|old check|ETA: 9h|DC: 22|eta_hours|Perception/);
});
