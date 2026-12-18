// Keep the full transcript and message positions intact for rewind and branching.
export function syncLevelUpTranscript(root, messages) {
    const hidden = new Set();
    let proposal = null;
    let steps = [];
    for (const message of messages) {
        const extra = message?.extra;
        const phase = extra?.multihogLevelUp === true ? extra.levelUpPhase : null;
        if (phase === 'proposal' && Number.isInteger(extra.targetLevel)) {
            proposal = extra;
            steps = [message];
            continue;
        }
        if (!proposal) continue;
        if (extra?.targetLevel === proposal.targetLevel) {
            if (phase === 'choice' || phase === 'clarify') {
                steps.push(message);
                continue;
            }
            if (phase === 'resolved' && steps.length > 1) {
                for (const step of steps) hidden.add(step);
            }
        }
        proposal = null;
    }

    // mesid maps rendered rows to the current view, including paged history.
    for (const row of root.querySelectorAll('#chat .mes[mesid]')) {
        const message = messages[Number(row.getAttribute('mesid'))];
        row.classList.toggle('rt-levelup-intermediate', hidden.has(message));
    }
}
