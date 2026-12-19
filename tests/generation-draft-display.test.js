import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { createGenerationDraftDisplay } from '../public/scripts/multihog/generation-draft-display.js';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test('reveals a durable batch over several frames without splitting Unicode code points', () => {
    const display = createGenerationDraftDisplay();
    const render = jest.fn();
    const text = '🙂'.repeat(22);
    display.show('run', text, '', render);
    expect(render).toHaveBeenLastCalledWith('🙂');
    jest.advanceTimersByTime(17);
    expect(render).toHaveBeenLastCalledWith('🙂🙂');
    jest.runAllTimers();
    expect(render).toHaveBeenLastCalledWith(text);
});

test('extends the visible continuation with new snapshots and cancels frames when reset', () => {
    const display = createGenerationDraftDisplay();
    const render = jest.fn(), newer = jest.fn();
    display.show('run', 'Original text followed by a longer continuation.', 'Original text', render);
    expect(render.mock.lastCall[0]).toMatch(/^Original text /);
    const visible = render.mock.lastCall[0];
    display.show('run', 'Original text followed by a longer continuation. Another sentence.', '', newer);
    expect(newer.mock.lastCall[0].startsWith(visible)).toBe(true);
    display.reset();
    jest.runAllTimers();
    expect(render).toHaveBeenCalledTimes(1);
    expect(newer).toHaveBeenCalledTimes(1);
});

test('renders small live deltas immediately and paces large live bursts across frames', () => {
    const display = createGenerationDraftDisplay();
    const render = jest.fn();
    display.show('run', 'Hello ', '', render, { live: true });
    expect(render).toHaveBeenLastCalledWith('Hello ');
    expect(render).toHaveBeenCalledTimes(1);

    const burst = 'Hello ' + 'world! '.repeat(20);
    display.show('run', burst, '', render, { live: true });
    expect(render.mock.calls.at(-1)[0].length).toBeGreaterThan('Hello '.length);
    expect(render.mock.calls.at(-1)[0].length).toBeLessThan(burst.length);
    jest.runAllTimers();
    expect(render).toHaveBeenLastCalledWith(burst);
});

test('still renders when visible text is unchanged so reasoning-only updates paint', () => {
    const display = createGenerationDraftDisplay();
    const render = jest.fn();
    display.show('run', '', '', render, { live: true });
    display.show('run', '', '', render, { live: true });
    expect(render).toHaveBeenCalledTimes(2);
    expect(render).toHaveBeenLastCalledWith('');
});

test('paces large live reasoning bursts across frames', () => {
    const display = createGenerationDraftDisplay();
    const render = jest.fn();
    display.show('run', '', '', render, { live: true, reasoning: 'Thinking... ' });
    expect(render).toHaveBeenLastCalledWith('', 'Thinking... ');
    expect(render).toHaveBeenCalledTimes(1);

    const reasoningBurst = 'Thinking... ' + 'analyzing clues. '.repeat(12);
    display.show('run', '', '', render, { live: true, reasoning: reasoningBurst });
    expect(render.mock.calls.at(-1)[1].length).toBeGreaterThan('Thinking... '.length);
    expect(render.mock.calls.at(-1)[1].length).toBeLessThan(reasoningBurst.length);
    jest.runAllTimers();
    expect(render).toHaveBeenLastCalledWith('', reasoningBurst);
});
