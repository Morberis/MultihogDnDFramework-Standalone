const FRAME_MS = 1000 / 60;
const REVEAL_MS = 440;
const LIVE_REVEAL_MS = 180;
const LIVE_BURST_THRESHOLD = 24;

function planChannel(current, target, live, durationMs) {
    if (target === undefined) {
        return { immediate: undefined, remaining: null, step: 0 };
    }
    if (!target.startsWith(current)) {
        return { immediate: target, remaining: null, step: 0 };
    }
    const remaining = Array.from(target.slice(current.length));
    if (!remaining.length || (live && remaining.length <= LIVE_BURST_THRESHOLD)) {
        return { immediate: target, remaining: null, step: 0 };
    }
    const step = Math.max(1, Math.ceil(remaining.length / (durationMs / FRAME_MS)));
    return { immediate: current, remaining, step };
}

/** Show live frames smoothly (pacing large provider bursts) or pace checkpoint batches. */
export function createGenerationDraftDisplay() {
    let runId = null;
    let visible = '';
    let visibleReasoning = '';
    let timer;

    function reset() {
        clearTimeout(timer);
        runId = null;
        visible = '';
        visibleReasoning = '';
    }

    function show(id, text, initialText, render, { live = false, reasoning = undefined, initialReasoning = '' } = {}) {
        clearTimeout(timer);
        if (runId !== id) {
            runId = id;
            visible = initialText;
            visibleReasoning = initialReasoning;
        }
        const durationMs = live ? LIVE_REVEAL_MS : REVEAL_MS;
        const textPlan = planChannel(visible, text, live, durationMs);
        const reasoningPlan = planChannel(visibleReasoning, reasoning, live, durationMs);
        visible = textPlan.immediate;
        if (reasoning !== undefined) visibleReasoning = reasoningPlan.immediate;

        if (!textPlan.remaining && !reasoningPlan.remaining) {
            if (reasoning !== undefined) render(visible, visibleReasoning);
            else render(visible);
            return;
        }

        let textOffset = 0;
        let reasoningOffset = 0;
        function frame() {
            if (textPlan.remaining && textOffset < textPlan.remaining.length) {
                visible += textPlan.remaining.slice(textOffset, textOffset + textPlan.step).join('');
                textOffset += textPlan.step;
            }
            if (reasoningPlan.remaining && reasoningOffset < reasoningPlan.remaining.length) {
                visibleReasoning += reasoningPlan.remaining.slice(reasoningOffset, reasoningOffset + reasoningPlan.step).join('');
                reasoningOffset += reasoningPlan.step;
            }
            if (reasoning !== undefined) render(visible, visibleReasoning);
            else render(visible);
            const hasMoreText = textPlan.remaining && textOffset < textPlan.remaining.length;
            const hasMoreReasoning = reasoningPlan.remaining && reasoningOffset < reasoningPlan.remaining.length;
            if (hasMoreText || hasMoreReasoning) timer = setTimeout(frame, FRAME_MS);
        }
        frame();
    }

    return { show, reset };
}
