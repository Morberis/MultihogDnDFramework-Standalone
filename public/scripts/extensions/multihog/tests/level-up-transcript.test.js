import { expect, it } from 'vitest';
import { syncLevelUpTranscript } from '../../../multihog/level-up-transcript.js';

function step(levelUpPhase, targetLevel = 4) {
    return { extra: { multihogLevelUp: true, levelUpPhase, targetLevel } };
}

function view(indices) {
    const hidden = new Set();
    const rows = indices.map(index => ({
        getAttribute: () => String(index),
        classList: { toggle: (_, value) => value ? hidden.add(index) : hidden.delete(index) },
    }));
    return messages => {
        syncLevelUpTranscript({ querySelectorAll: () => rows }, messages);
        return indices.filter(index => hidden.has(index));
    };
}

it('shows only the final summary and restores the choices when rewind removes it', () => {
    const messages = [{ mes: 'Story' }, step('proposal'), step('choice'), step('clarify'), step('choice')];
    const render = view([0, 1, 2, 3, 4, 5]);
    expect(render(messages)).toEqual([]);
    messages.push(step('resolved'));
    const saved = structuredClone(messages);
    expect(render(messages)).toEqual([1, 2, 3, 4]);
    expect(view([3, 4, 5])(messages)).toEqual([3, 4]);
    expect(messages).toEqual(saved);
    expect(render(messages.slice(0, -1))).toEqual([]);
});

it('keeps unrelated, incomplete and automatic levels visible across consecutive advancements', () => {
    const messages = [step('proposal'), step('choice'), { mes: 'Story' }, step('resolved'),
        step('proposal'), step('choice'), step('resolved', 5), step('resolved'),
        step('proposal'), step('choice'), step('resolved'), step('proposal'), step('choice')];
    expect(view(messages.map((_, i) => i))(messages)).toEqual([8, 9]);
});
