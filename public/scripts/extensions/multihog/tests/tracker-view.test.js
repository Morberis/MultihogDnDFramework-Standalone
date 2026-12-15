vi.mock('../src/ui/panel/campaign-records-controller.js', () => ({ refreshCampaignRecordsView: vi.fn(async () => {}) }));
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ view: null, committed: vi.fn(), tint: vi.fn(), backdrop: vi.fn(), substitute: vi.fn(), renderedActive: false, activeChatId: 'chat-a', bind: vi.fn() }));
vi.mock('../../../../script.js', () => ({ substituteParams: fixture.substitute }));
vi.mock('../../../multihog/tracker-display-state.js', () => ({ readTrackerDisplayState: () => fixture.view }));
vi.mock('../../../multihog/tracker-history-selection.js', () => ({ getTrackerHistoryIndex: history => (history || fixture.view.history).index }));
vi.mock('../../../multihog/panel-ui-state.js', () => ({ readPanelUi: key => key === 'renderedViewActive' ? fixture.renderedActive : false }));
vi.mock('../state-manager.js', () => ({ getActiveChatId: () => fixture.activeChatId }));
vi.mock('../../../multihog/renderer-state.js', () => ({ readOnboardingConfiguration: () => ({}), readVisualState: () => ({}) }));
vi.mock('../../../multihog/raw-memo-editor.js', () => ({ renderCommittedMemo: fixture.committed }));
vi.mock('../src/ui/panel/card-events.js', () => ({ bindRenderedCardEvents: fixture.bind }));
vi.mock('../character-creator.js', () => ({ showCharacterRollPanel: vi.fn() }));
vi.mock('../portraits.js', () => ({ checkAndTriggerAutoGenerations: vi.fn() }));
vi.mock('../immersion.js', () => ({ getCurrentLocationText: vi.fn() }));
vi.mock('../../../multihog/agent-view-refresh.js', () => ({ refreshAgentManifestIfVisible: vi.fn(async () => {}) }));
vi.mock('../src/ui/panel/panel-scene-view.js', () => ({ refreshImmersionView: vi.fn() }));
vi.mock('../src/ui/panel/panel-appearance.js', () => ({ refreshDayNightCycleFromMemo: fixture.tint, applyPanelBackgroundToDom: fixture.backdrop }));
import { refreshRenderedView, syncMemoView, substituteDisplayMacros } from '../../../multihog/tracker-view.js';

let nodes;
beforeEach(() => {
    vi.clearAllMocks();
    fixture.renderedActive = false;
    fixture.activeChatId = 'chat-a';
    fixture.view = { chatId: 'chat-a', tracker: { currentMemo: '[TIME]Noon[/TIME] {{user}}', lastDelta: 'Committed change' }, config: {}, history: { index: -1, memos: ['Earlier'], stale: false } };
    const classes = new Set();
    nodes = { 'rpg-tracker-memo': { value: '', readOnly: false },
        'rpg-tracker-nav-label': { classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) } },
        'rpg-tracker-nav-back': {}, 'rpg-tracker-nav-fwd': {}, 'rpg-tracker-count': {}, 'rpg-tracker-delta-content': {} };
    fixture.committed.mockImplementation((textarea, text) => { textarea.value = text; });
    vi.stubGlobal('HTMLElement', class {});
    vi.stubGlobal('document', { getElementById: key => nodes[key], querySelectorAll: () => [] });
});
afterEach(() => vi.unstubAllGlobals());

it('renders acknowledged live memo through the draft-aware raw editor and updates its navigation', () => {
    syncMemoView();
    expect(fixture.committed).toHaveBeenCalledExactlyOnceWith(nodes['rpg-tracker-memo'], fixture.view.tracker.currentMemo);
    expect(nodes['rpg-tracker-memo'].value).toContain('{{user}}');
    expect(nodes['rpg-tracker-memo'].readOnly).toBe(false);
    expect(nodes['rpg-tracker-nav-label'].textContent).toBe('[ LIVE ]');
    expect(nodes['rpg-tracker-nav-fwd'].disabled).toBe(true);
    expect(nodes['rpg-tracker-nav-back'].disabled).toBe(false);
    expect(nodes['rpg-tracker-delta-content'].innerHTML).toBe('Committed change');
    expect(fixture.tint).toHaveBeenCalledWith(fixture.view.tracker.currentMemo);
});
it('displays historical memo read-only without replacing the live draft or writing state', () => {
    fixture.view.history = { index: 0, memos: ['[TIME]Dawn[/TIME]', '[TIME]Night[/TIME]'], stale: false };
    syncMemoView();
    expect(fixture.committed).not.toHaveBeenCalled();
    expect(nodes['rpg-tracker-memo']).toMatchObject({ value: '[TIME]Dawn[/TIME]', readOnly: true });
    expect(nodes['rpg-tracker-nav-label'].classList.contains('clickable')).toBe(true);
    expect(nodes['rpg-tracker-nav-fwd'].disabled).toBe(false);
    expect(fixture.view.tracker.currentMemo).toContain('{{user}}');
});
it('clears and locks the editor on an unloaded chat and tolerates an absent panel', () => {
    fixture.view.chatId = null; fixture.view.tracker.currentMemo = '';
    syncMemoView();
    expect(nodes['rpg-tracker-memo']).toMatchObject({ value: '', readOnly: true });
    expect(nodes['rpg-tracker-nav-back'].disabled).toBe(true);
    delete nodes['rpg-tracker-memo'];
    expect(() => syncMemoView()).not.toThrow();
});
it('expands macros only in returned display text and preserves input on unavailable host substitution', () => {
    fixture.substitute.mockImplementation(text => text.replace('{{user}}', 'Sera'));
    const stored = '{{user}} walks.';
    expect(substituteDisplayMacros(stored)).toBe('Sera walks.');
    expect(stored).toBe('{{user}} walks.');
    fixture.substitute.mockImplementation(() => { throw new Error('not loaded'); });
    expect(substituteDisplayMacros(stored)).toBe(stored);
});

it('preserves mounted onboarding Create Adventure and Instant Action DOM on same-chat or active-wizard refresh', () => {
    fixture.renderedActive = true;
    fixture.activeChatId = '';
    fixture.view = { chatId: null, tracker: { currentMemo: '' }, config: {}, history: { index: -1, memos: [], stale: false } };
    let wizardOpen = true;
    let mountedEmpty = { querySelector: sel => (wizardOpen && sel.includes('#rt-adventure-wizard.is-open') ? {} : null) };
    let innerHtmlWrites = 0;
    let currentHtml = '<div class="rt-empty">user draft</div>';
    const renderHost = {
        dataset: { onboardingChatKey: 'global' },
        querySelector: sel => (sel === '.rt-empty' ? mountedEmpty : null),
        querySelectorAll: () => [],
        get innerHTML() { return currentHtml; },
        set innerHTML(val) { innerHtmlWrites++; currentHtml = val; },
    };
    nodes['rpg-tracker-render'] = renderHost;

    // Same-chat refresh (e.g. toggling portrait settings) must not wipe onboarding DOM.
    refreshRenderedView();
    expect(innerHtmlWrites).toBe(0);
    expect(renderHost.innerHTML).toBe('<div class="rt-empty">user draft</div>');
    expect(fixture.bind).not.toHaveBeenCalled();

    // Transitioning from global welcome into a newly created empty chat while Create Adventure is open preserves DOM.
    fixture.activeChatId = 'chat-new';
    refreshRenderedView();
    expect(innerHtmlWrites).toBe(0);
    expect(renderHost.dataset.onboardingChatKey).toBe('chat-new');

    // Switching to another chat when no wizard is active re-renders normally.
    wizardOpen = false;
    fixture.activeChatId = 'chat-other';
    refreshRenderedView();
    expect(innerHtmlWrites).toBe(1);
    expect(fixture.bind).toHaveBeenCalledOnce();
});
