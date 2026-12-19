const FRAME_MS = 1000 / 60;
const REVEAL_MS = 440;
const LIVE_REVEAL_MS = 180;
const LIVE_BURST_THRESHOLD = 24;

/** Show live frames smoothly (pacing large provider bursts) or pace checkpoint batches. */
export function createGenerationDraftDisplay() {
    let runId = null;
    let visible = '';
    let timer;

    function reset() {
        clearTimeout(timer);
        runId = null;
        visible = '';
    }

    function show(id, text, initialText, render, { live = false } = {}) {
        clearTimeout(timer);
        if (runId !== id) {
            runId = id;
            visible = initialText;
        }
        if (!text.startsWith(visible)) {
            visible = text;
            render(visible);
            return;
        }

        const remaining = Array.from(text.slice(visible.length));
        if (!remaining.length) return;
        if (live && remaining.length <= LIVE_BURST_THRESHOLD) {
            visible = text;
            render(visible);
            return;
        }

        const durationMs = live ? LIVE_REVEAL_MS : REVEAL_MS;
        const step = Math.max(1, Math.ceil(remaining.length / (durationMs / FRAME_MS)));
        let offset = 0;
        function frame() {
            visible += remaining.slice(offset, offset + step).join('');
            offset += step;
            render(visible);
            if (offset < remaining.length) timer = setTimeout(frame, FRAME_MS);
        }
        frame();
    }

    return { show, reset };
}
