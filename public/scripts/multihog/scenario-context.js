export function scenarioContext(scenario) {
    return [...new Set([scenario?.openingScene, scenario?.context]
        .filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean))].join('\n\n');
}

export function isInitialScenarioTurn(snapshot) {
    const messages = Array.isArray(snapshot?.chat?.messages) ? snapshot.chat.messages : [];
    const nonSystem = messages.filter(message => {
        const payload = message?.payload || message;
        return payload && !payload.is_system;
    });
    const assistantMessages = nonSystem.filter(message => {
        const payload = message?.payload || message;
        return !payload.is_user;
    });
    if (assistantMessages.length === 0) return true;
    const mode = snapshot?.mode;
    if ((mode === 'swipe' || mode === 'continue') && assistantMessages.length === 1 && nonSystem.at(-1) === assistantMessages[0]) {
        const targetId = snapshot?.targetMessageId;
        return !targetId || assistantMessages[0]?.id === targetId;
    }
    return false;
}
