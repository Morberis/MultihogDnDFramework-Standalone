import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Linter } = require('eslint');

const startBlankChat = jest.fn();
const addOneMessage = jest.fn();
const chat = [];
const getCurrentChatId = jest.fn(() => undefined);
const getSystemMessageByType = jest.fn(() => ({ mes: '' }));
const renderTemplateAsync = jest.fn(async () => '<div class="welcomePanel"></div>');
const accountStorage = { getItem: jest.fn(() => null), setItem: jest.fn(), removeItem: jest.fn() };
const toastrError = jest.fn();

jest.unstable_mockModule('../public/script.js', () => ({
    addOneMessage,
    characters: [],
    chat,
    deleteCharacterChatByName: jest.fn(),
    displayVersion: '2026.12.18',
    doNewChat: jest.fn(),
    event_types: { CHAT_CHANGED: 'chat_changed', APP_READY: 'app_ready', CHARACTER_MANAGEMENT_DROPDOWN: 'dropdown', CHARACTER_RENAMED: 'char_renamed', CHAT_RENAMED: 'chat_renamed' },
    eventSource: { makeFirst: jest.fn(), on: jest.fn() },
    getCharacters: jest.fn(),
    getCurrentChatId,
    getRequestHeaders: jest.fn(() => ({})),
    getSystemMessageByType,
    getThumbnailUrl: jest.fn(() => ''),
    is_send_press: false,
    neutralCharacterName: 'Assistant',
    newAssistantChat: jest.fn(),
    openCharacterChat: jest.fn(),
    printCharactersDebounced: jest.fn(),
    renameGroupOrCharacterChat: jest.fn(),
    saveSettingsDebounced: jest.fn(),
    selectCharacterById: jest.fn(),
    setActiveCharacter: jest.fn(),
    startBlankChat,
    system_avatar: '',
    system_message_types: { WELCOME_PROMPT: 'welcome_prompt' },
    this_chid: undefined,
    updateRemoteChatName: jest.fn(),
}));

jest.unstable_mockModule('../public/scripts/group-chats.js', () => ({ is_group_generating: false }));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({ t: strings => strings[0] }));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({ callGenericPopup: jest.fn(), POPUP_TYPE: { CONFIRM: 1 } }));
jest.unstable_mockModule('../public/scripts/templates.js', () => ({ renderTemplateAsync }));
jest.unstable_mockModule('../public/scripts/util/AccountStorage.js', () => ({ accountStorage }));
jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    clamp: x => x,
    flashHighlight: jest.fn(),
    isElementInViewport: jest.fn(() => true),
    sortMoments: jest.fn(() => 0),
    timestampToMoment: jest.fn(() => ({ format: () => '' })),
}));

const { openWelcomeScreen } = await import('../public/scripts/welcome-screen.js');

class FakeButton {
    constructor() {
        this.disabled = false;
        this.listeners = new Map();
    }
    addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }
    async click() {
        for (const fn of this.listeners.get('click') ?? []) {
            await fn();
        }
    }
}

const originalDocument = global.document;
const originalFetch = global.fetch;
const originalHTMLButtonElement = global.HTMLButtonElement;
const originalToastr = global.toastr;

let startNewChatButton;

beforeEach(() => {
    chat.length = 0;
    startBlankChat.mockReset();
    toastrError.mockReset();
    startNewChatButton = new FakeButton();
    const chatElement = { append: jest.fn() };
    const fragment = {
        firstChild: {},
        querySelectorAll(selector) {
            if (selector === 'button.startNewChat') return [startNewChatButton];
            return [];
        },
    };
    global.HTMLButtonElement = FakeButton;
    global.toastr = { error: toastrError };
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => [] }));
    global.document = {
        getElementById: id => (id === 'chat' ? chatElement : null),
        createRange: () => ({ createContextualFragment: () => fragment }),
    };
});

afterEach(() => {
    global.document = originalDocument;
    global.fetch = originalFetch;
    global.HTMLButtonElement = originalHTMLButtonElement;
    global.toastr = originalToastr;
});

test('welcomePanel template and CSS include a prominent single-line New Chat button', () => {
    const html = readFileSync(new URL('../public/scripts/templates/welcomePanel.html', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../public/css/welcome.css', import.meta.url), 'utf8');

    expect(html).toContain('class="welcomePrimaryActions"');
    expect(html).toContain('class="startNewChat menu_button menu_button_icon"');
    expect(html).toContain('data-i18n="New Chat"');
    expect(html.indexOf('class="startNewChat')).toBeLessThan(html.indexOf('class="welcomeHeader"'));
    expect(css).toContain('.welcomePanel .startNewChat');
    expect(css).toContain('white-space: nowrap;');
    expect(css).toContain('width: fit-content;');
});

test('welcome screen New Chat button starts a blank chat and guards against double clicks', async () => {
    let finish;
    startBlankChat.mockImplementation(() => new Promise(resolve => { finish = resolve; }));

    await openWelcomeScreen();

    const firstClick = startNewChatButton.click();
    expect(startNewChatButton.disabled).toBe(true);
    await startNewChatButton.click();
    expect(startBlankChat).toHaveBeenCalledTimes(1);

    finish(true);
    await firstClick;
    expect(startNewChatButton.disabled).toBe(false);
    expect(toastrError).not.toHaveBeenCalled();
});

test('welcome screen New Chat button reports non-abort errors and stays silent on AbortError', async () => {
    await openWelcomeScreen();

    startBlankChat.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await startNewChatButton.click();
    expect(toastrError).not.toHaveBeenCalled();
    expect(startNewChatButton.disabled).toBe(false);

    startBlankChat.mockRejectedValueOnce(new Error('Network down'));
    await startNewChatButton.click();
    expect(toastrError).toHaveBeenCalledWith('Network down', 'Could not start chat');
    expect(startNewChatButton.disabled).toBe(false);
});

test('modified welcome-screen.js passes ESLint core rules without undefined symbols', () => {
    const eslintrc = require('../.eslintrc.cjs');
    const { plugins: _ignoredPlugins, rules } = eslintrc;
    const filteredRules = Object.fromEntries(Object.entries(rules).filter(([name]) => !name.startsWith('jsdoc/')));
    const linter = new Linter();

    const welcomeSource = readFileSync(new URL('../public/scripts/welcome-screen.js', import.meta.url), 'utf8');
    const welcomeErrors = linter.verify(welcomeSource, {
        env: { es6: true, es2022: true, browser: true, jquery: true },
        parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
        globals: eslintrc.overrides.find(o => o.files?.includes('public/**/*.js'))?.globals,
        rules: { ...filteredRules, 'no-undef': 'error' },
    }).filter(m => m.severity === 2);
    expect(welcomeErrors).toEqual([]);

    const scriptSource = readFileSync(new URL('../public/script.js', import.meta.url), 'utf8');
    const scriptErrors = linter.verify(scriptSource, {
        env: { es6: true, es2022: true, browser: true, jquery: true },
        parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
        globals: eslintrc.overrides.find(o => o.files?.includes('public/**/*.js'))?.globals,
        rules: { 'no-undef': 'error' },
    }).filter(m => m.severity === 2);
    expect(scriptErrors).toEqual([]);
});
