import { beforeEach, afterEach, expect, it, vi } from 'vitest';

const chat = vi.hoisted(() => ({
    identity: { state: 'unloaded', chatId: '', name: '', revision: 0, loadToken: '' },
    signal: new AbortController().signal,
}));

vi.mock('../../../chat-state-client.js', () => ({
    getChatIdentity: () => chat.identity,
    getChatViewSignal: () => chat.signal,
}));

import {
    CAMPAIGN_REQUIRED_SETTINGS_TABS,
    isChatLoaded,
    createNoChatBanner,
} from '../../../multihog/no-chat-gate.js';

function makeElement(tag) {
    const classes = new Set();
    const attrs = new Map();
    const children = [];
    const el = {
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        disabled: false,
        type: '',
        isConnected: true,
        dataset: {},
        children,
        classList: {
            add: (...names) => names.forEach(n => classes.add(n)),
            remove: (...names) => names.forEach(n => classes.delete(n)),
            toggle: (name, force) => (force ? classes.add(name) : classes.delete(name)),
            contains: name => classes.has(name),
        },
        setAttribute: (k, v) => attrs.set(k, v),
        getAttribute: k => attrs.get(k),
        appendChild: child => { children.push(child); return child; },
        addEventListener: vi.fn(),
        remove: vi.fn(),
    };
    return el;
}

beforeEach(() => {
    chat.identity = { state: 'unloaded', chatId: '', name: '', revision: 0, loadToken: '' };
    vi.stubGlobal('document', { createElement: makeElement });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

it('detects whether a campaign chat is loaded', () => {
    expect(isChatLoaded()).toBe(false);
    expect(isChatLoaded({ state: 'loaded', chatId: '' })).toBe(false);
    expect(isChatLoaded({ state: 'loading', chatId: 'abc' })).toBe(false);
    expect(isChatLoaded({ state: 'loaded', chatId: 'abc' })).toBe(true);
});

it('keeps global settings tabs out of the campaign-required set', () => {
    for (const globalTab of ['general', 'connections', 'portraits']) {
        expect(CAMPAIGN_REQUIRED_SETTINGS_TABS.has(globalTab)).toBe(false);
    }
    for (const campaignTab of ['gamesystems', 'statetracker', 'customization', 'agent', 'maparchitect', 'worldprog', 'companion']) {
        expect(CAMPAIGN_REQUIRED_SETTINGS_TABS.has(campaignTab)).toBe(true);
    }
});

it('builds an accessible no-chat banner with a Start New Chat button', () => {
    const banner = createNoChatBanner({
        variant: 'empty',
        title: 'No chat open',
        message: 'Start a chat first.',
        buttonLabel: 'Start New Chat',
        secondaryLabel: 'Global Settings',
        onSecondary: vi.fn(),
    });
    expect(banner.className).toBe('rt-no-chat-empty');
    expect(banner.getAttribute('role')).toBe('status');
    const actions = banner.children.find(c => c.className === 'rt-no-chat-actions');
    expect(actions.children).toHaveLength(2);
    expect(actions.children[0].className).toContain('rt-no-chat-btn-primary');
    expect(actions.children[1].textContent).toBe('Global Settings');
});
