import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

// Optional development-only test. Load an existing local Playwright install, never a browser profile.
export async function checkOptOut(pageUrl, chatId, host) {
    const { chromium } = await import(pathToFileURL(process.env.VOYAGE_PLAYWRIGHT_ENTRY));
    const browser = await chromium.launch({ executablePath: process.env.VOYAGE_CHROMIUM_PATH, headless: true });
    try {
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        await page.route('**/*', route => new URL(route.request().url()).origin === new URL(pageUrl).origin
            ? route.continue() : route.abort());
        const shortcut = process.env.VOYAGE_SHORTCUT_PATH ? await shortcutFixture(page, host, pageUrl, chatId) : null;
        await page.goto(pageUrl);
        await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: /Settings/ }).click();
        const selector = page.getByLabel('Host-identified save');
        await selector.locator('option').nth(1).waitFor({ state: 'attached' });
        const selected = await selector.locator('option').evaluateAll((options, expectedChatId) =>
            options.find(option => option.textContent.includes(expectedChatId))?.value, chatId);
        assert.ok(selected, 'The expected observed save must be available for the explicit opt-out test.');
        await selector.selectOption(selected);
        await page.getByLabel('Per-save retrieval mode').selectOption('off');
        await page.getByRole('button', { name: 'Save save override' }).click();
        await page.getByText('Settings saved on this server.', { exact: true }).waitFor();
        await page.getByText(/Current state · explicitly off/).waitFor();
        await page.locator('input[type=password]').fill('synthetic-before-rotation');
        await page.getByRole('button', { name: /Save settings/ }).click();
        await page.getByText('Settings saved on this server.').waitFor();
        await page.getByText(/Current state · explicitly off/).waitFor();
        if (shortcut) await shortcut.verify();
    } finally { await browser.close(); }
}

export async function checkWorkspace(pageUrl, chatId) {
    const { chromium } = await import(pathToFileURL(process.env.VOYAGE_PLAYWRIGHT_ENTRY));
    const browser = await chromium.launch({ executablePath: process.env.VOYAGE_CHROMIUM_PATH, headless: true });
    const origin = new URL(pageUrl).origin;
    const problems = [];
    try {
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        await page.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.origin === origin) return route.continue();
            problems.push('unexpected browser request');
            return route.abort();
        });
        page.on('pageerror', e => problems.push(e.name));
        page.on('response', r => { if (r.status() >= 400) problems.push(String(r.status()) + ' ' + new URL(r.url()).pathname); });
        const checkWidth = async () => {
            const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
            if (overflow > 1) {
                const box = await page.evaluate(() => [...document.querySelectorAll('*')].filter(el => el.getBoundingClientRect().right > innerWidth + 1)
                    .map(el => [el.tagName, String(el.className), Math.round(el.getBoundingClientRect().right)]).slice(0, 12));
                console.error('Overflow', await page.locator('[aria-current="page"]').first().textContent(), page.viewportSize().width, box);
            }
            assert.ok(overflow <= 1, 'Workspace overflows viewport by ' + overflow);
        };
        await page.goto(pageUrl);
        await page.getByRole('button', { name: 'Choose save', exact: true }).click();
        const selector = page.getByLabel('Host-identified save');
        await selector.locator('option').nth(1).waitFor({ state: 'attached' });
        await checkWidth();
        const id = await selector.locator('option').evaluateAll((options, chatId) =>
            options.find(option => option.textContent.includes(chatId))?.value, chatId);
        assert.ok(id);
        await selector.selectOption(id);
        const selected = page.waitForResponse(response => response.url().endsWith('/v1/workspace'));
        await page.getByRole('button', { name: 'Open workspace', exact: true }).click();
        assert.equal((await selected).status(), 200);
        await page.getByText(/Refresh selected save/).first().waitFor();
        const nav = page.getByRole('navigation', { name: 'Main navigation' });
        for (const width of [320, 390, 1280]) {
            await page.setViewportSize({ width, height: 800 });
            for (const view of ['Library', 'History', 'Operations', 'Settings', 'Overview']) {
                await nav.getByRole('button', { name: new RegExp(view) }).click();
                await checkWidth();
            }
        }
        await nav.getByRole('button', { name: /Library/ }).click();
        await page.getByText('Text records', { exact: true }).first().waitFor();
        await page.getByText('Field guide', { exact: true }).first().waitFor();
        const visual = page.locator('.migration').filter({ hasText: 'VISUAL INDEX' });
        let submissions = 0;
        page.on('request', r => { if (r.url().endsWith('/v1/workspace')) submissions++; });
        for (const name of ['Rebuild / migrate', 'Resume']) {
            const prompt = page.waitForEvent('dialog');
            const click = visual.getByRole('button', { name, exact: true }).click();
            const dialog = await prompt;
            const message = dialog.message();
            await dialog.dismiss();
            await click;
            assert.match(message, /images .*to Voyage/i);
        }
        assert.equal(submissions, 0, 'Dismissing image transfer must not post an action.');
        await page.locator('#doc-title').fill('Another reference');
        await page.locator('textarea').first().fill('Only this save has this text.');
        const addResponsePromise = page.waitForResponse(response => response.url().endsWith('/v1/workspace') && response.request().postDataJSON().action === 'text.put' && response.request().postDataJSON().title === 'Another reference');
        await page.getByRole('button', { name: /Add local record/ }).click();
        await page.getByText('Another reference', { exact: true }).first().waitFor();
        const addResponse = await addResponsePromise;
        assert.equal(addResponse.status(), 200);
        const addData = await addResponse.json();
        const addedSource = (addData.library?.documents || addData.result?.documents || []).find(source => source.title === 'Another reference');
        assert.ok(addedSource?.id, 'The save response identifies the exact source changed by the test.');
        const addedId = addedSource.id;
        const added = page.locator('.doc-row').filter({ hasText: 'Another reference' });
        const updateSource = async ({ field, value, change }) => {
            const matches = request => request.url().endsWith('/v1/workspace') && request.method() === 'POST'
                && request.postDataJSON().action === 'text.put' && request.postDataJSON().id === addedId
                && request.postDataJSON().binding?.chatId === chatId && request.postDataJSON()[field] === value;
            const requestPromise = page.waitForRequest(matches).then(request => ({ request }), error => ({ error }));
            const responsePromise = page.waitForResponse(response => matches(response.request())).then(response => ({ response }), error => ({ error }));
            await change();
            const requestResult = await requestPromise;
            assert.ok(requestResult.request, 'The selected source did not submit a text.put request: ' + requestResult.error?.message);
            const responseResult = await responsePromise;
            assert.ok(responseResult.response, 'The selected source update did not receive a response: ' + responseResult.error?.message);
            const { request } = requestResult, { response } = responseResult;
            assert.equal(response.status(), 200);
            const payload = request.postDataJSON();
            assert.equal(payload.id, addedId, 'The change remains bound to the exact source ID.');
            assert.equal(payload[field], value);
            const data = await response.json();
            const source = (data.library?.documents || data.result?.documents || []).find(item => item.id === addedId);
            assert.equal(source?.[field], value, 'The response persists the requested source state.');
            return source;
        };
        const prioritySource = await updateSource({ field: 'priority', value: 3, change: () => added.getByLabel('Admission priority').selectOption('3') });
        assert.equal(prioritySource.active, true);
        await added.getByText(/active · admission tier 3/).waitFor();
        assert.equal(await added.getByRole('checkbox', { name: 'Include' }).isChecked(), true);
        const excludedSource = await updateSource({ field: 'active', value: false, change: () => added.getByRole('checkbox', { name: 'Include' }).click() });
        assert.equal(excludedSource.priority, 3);
        await added.getByText(/excluded · admission tier 3/).waitFor();
        assert.equal(await added.getByRole('checkbox', { name: 'Include' }).isChecked(), false);
        const includedSource = await updateSource({ field: 'active', value: true, change: () => added.getByRole('checkbox', { name: 'Include' }).click() });
        assert.equal(includedSource.priority, 3);
        await added.getByText(/active · admission tier 3/).waitFor();
        assert.equal(await added.getByRole('checkbox', { name: 'Include' }).isChecked(), true);
        const normalPrioritySource = await updateSource({ field: 'priority', value: 0, change: () => added.getByLabel('Admission priority').selectOption('0') });
        assert.equal(normalPrioritySource.active, true);
        await added.getByText(/active · admission tier 0/).waitFor();
        assert.equal(await added.getByRole('checkbox', { name: 'Include' }).isChecked(), true);
        await nav.getByRole('button', { name: /History/ }).click();
        const memories = page.getByRole('region', { name: 'Chat memory preferences' });
        await memories.locator('summary').click();
        const setMemory = async (name, choice) => {
            const pending = page.waitForResponse(response => response.url().endsWith('/v1/workspace')
                && response.request().postDataJSON().action === 'history.preference'
                && response.request().postDataJSON().choice === choice);
            await memories.getByRole('button', { name, exact: true }).first().click();
            const response = await pending;
            assert.equal(response.status(), 200);
            const records = (await response.json()).history.preferences.items;
            assert.deepEqual(records.map(x => x.choice), choice === 'default' ? [] : [choice]);
            await memories.getByRole('button', { name: 'Undo', exact: true }).waitFor({ state: choice === 'default' ? 'hidden' : 'visible' });
            await checkWidth();
        };
        await setMemory('Prioritize', 'priority');
        await setMemory('Undo', 'default');
        await setMemory('Exclude', 'exclude');
        await setMemory('Undo', 'default');
        await page.getByLabel('Test query').fill('amber gate');
        const compareDisclosure = page.waitForEvent('dialog').then(async dialog => {
            const message = dialog.message();
            await dialog.accept();
            return message;
        });
        const compareRequest = page.waitForRequest(request => request.url().endsWith('/v1/workspace') && request.method() === 'POST' && request.postDataJSON().action === 'compare').catch(() => null);
        await page.getByRole('button', { name: 'Run comparison' }).click();
        assert.match(await compareDisclosure, /query and selected-save passages to Voyage/i);
        const noContextBody = (await compareRequest)?.postDataJSON();
        assert.ok(noContextBody, 'Confirmed compare should send a workspace action.');
        assert.equal(noContextBody.includeRecentContext, false, 'Recent context must be excluded unless manually enabled.');
        assert.equal(Object.hasOwn(noContextBody, 'recentContext'), false, 'The connector must not read or send transcript context by default.');
        await page.getByText('Comparison complete', { exact: true }).waitFor();
        await page.getByLabel('Compare with manually supplied recent context').check();
        await page.getByLabel('Recent context to include').fill('Synthetic recent clue.');
        const contextualDisclosure = page.waitForEvent('dialog').then(async dialog => {
            const message = dialog.message();
            await dialog.accept();
            return message;
        });
        const contextualRequest = page.waitForRequest(request => request.url().endsWith('/v1/workspace') && request.method() === 'POST' && request.postDataJSON().action === 'compare').catch(() => null);
        await page.getByRole('button', { name: 'Run comparison' }).click();
        assert.match(await contextualDisclosure, /manually entered recent context/i);
        const contextBody = (await contextualRequest)?.postDataJSON();
        assert.ok(contextBody, 'Confirmed context compare should send a workspace action.');
        assert.equal(contextBody.includeRecentContext, true);
        assert.equal(contextBody.recentContext, 'Synthetic recent clue.');
        assert.equal(contextBody.confirmed, true);
        await page.getByText('Comparison complete', { exact: true }).waitFor();
        await nav.getByRole('button', { name: /Settings/ }).click();
        await selector.selectOption({ index: 0 });
        await nav.getByRole('button', { name: /Library/ }).click();
        await page.getByText('No workspace open', { exact: true }).waitFor();
        assert.equal(await page.getByText('Another reference', { exact: true }).count(), 0);
        await page.getByRole('button', { name: 'Change theme' }).click();
        assert.deepEqual(problems, []);
        await checkSettingsDraftConflict(pageUrl, chatId);
        await checkStaleSettingsSuccess(pageUrl, chatId);
        await checkLoreAndLocalIndexActions(pageUrl, chatId);
        console.log('Headless workspace, save selection, all sections and theme at 320 / 390 / 1280 widths passed.');
    } finally { await browser.close(); }
}
async function checkSettingsDraftConflict(pageUrl, chatId) {
    const { chromium } = await import(pathToFileURL(process.env.VOYAGE_PLAYWRIGHT_ENTRY));
    const browser = await chromium.launch({ executablePath: process.env.VOYAGE_CHROMIUM_PATH, headless: true });
    const origin = new URL(pageUrl).origin;
    const settingsPath = new URL('./v1/settings', pageUrl).pathname;
    const posts = [];
    const tests = [];
    let providerAttempts = 0;
    const binding = { chatId, ownerKey: 'Synthetic Player', scenarioId: '00000000-0000-4000-8000-000000000001' };
    let saved = {
        revision: 1, hasKey: false, options: { preset: 'balanced', model: 'voyage-context-4', memoryBudget: 1024, rerankModel: 'rerank-3-lite' },
        defaultRecall: false, recallPreference: false, disabledChatIds: [], saves: [], bindings: [binding],
        models: ['voyage-context-4', 'voyage-context-3'], rerankModels: ['rerank-3-lite', 'rerank-3'],
        prices: { byModel: { 'voyage-4': null } }, lastSeen: null, lastRecall: null,
    };
    const conflictState = { ...saved, revision: 2, hasKey: true, defaultRecall: true, recallPreference: true,
        options: { preset: 'custom', model: 'voyage-context-4', memoryBudget: 768, rerankModel: null } };
    try {
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        await page.route('**/*', async route => {
            const request = route.request(), url = new URL(request.url());
            if (url.origin !== origin) { providerAttempts++; return route.abort(); }
            if (url.pathname === '/csrf-token')
                return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ token: 'synthetic-csrf' }) });
            if (url.pathname === settingsPath && request.method() === 'GET')
                return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(saved) });
            if (url.pathname === settingsPath && request.method() === 'POST') {
                const body = request.postDataJSON();
                posts.push(body);
                if (posts.length === 1) {
                    saved = conflictState;
                    return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({
                        error: 'reload_settings', message: 'Voyage settings changed. Review the current settings before reapplying.', current: saved,
                    }) });
                }
                if (posts.length === 3) {
                    assert.equal(body.prices.byModel['voyage-4'], 1.25);
                    assert.ok(!('key' in body));
                    return route.fulfill({ status: 200, json: { ...saved, revision: 4, priceWarning: 'The price table could not be saved.' } });
                }
                assert.equal(body.revision, 2, 'Reapply must use the refreshed server revision.');
                saved = { ...saved, options: body.options, revision: 3, hasKey: true };
                return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(saved) });
            }
            if (url.pathname.endsWith('/v1/test') && request.method() === 'POST') {
                tests.push(request.postDataJSON());
                return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'passed', model: 'voyage-4', elapsedMs: 12, usage: { totalTokens: 8 } }) });
            }
            return route.continue();
        });
        await page.goto(pageUrl);
        await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: /Settings/ }).click();
        await page.getByLabel('Memory budget').fill('1536');
        await page.locator('input[type=password]').fill('synthetic-replacement-key-123');
        const [backup] = await Promise.all([
            page.waitForEvent('download'),
            page.getByRole('button', { name: 'Export saved preferences' }).click(),
        ]);
        const { readFile } = await import('node:fs/promises');
        const values = JSON.parse(await readFile(await backup.path(), 'utf8'));
        assert.equal(values.preferences.memoryBudget, 1024, 'Only previously saved values are exported.');
        assert.deepEqual(Object.keys(values).sort(), ['preferences', 'prices', 'schema']);
        assert.doesNotMatch(JSON.stringify(values), /synthetic-replacement-key|ownerKey|chatId|scenarioId|lastSeen|hasKey/i);
        await page.getByRole('button', { name: /Save settings/ }).click();
        await page.getByRole('region', { name: 'Settings conflict review' }).waitFor();
        await page.getByText('Your unsaved settings', { exact: true }).waitFor();
        await page.getByText('Current server settings', { exact: true }).waitFor();
        await page.getByText('768', { exact: true }).waitFor();
        assert.doesNotMatch(await page.locator('body').innerText(), /synthetic-replacement-key-123/);
        assert.equal(posts.length, 1, 'A revision conflict must not trigger an automatic retry.');
        await page.getByRole('button', { name: 'Reapply pending changes', exact: true }).click();
        await page.getByText('Settings saved on this server.', { exact: true }).waitFor();
        assert.equal(posts.length, 2);
        assert.equal(posts[1].revision, 2);
        assert.equal(posts[1].options.memoryBudget, 1536);
        assert.equal(posts[1].key, 'synthetic-replacement-key-123');
        assert.equal(providerAttempts, 0, 'Saving settings must not contact the provider.');
        const rejectedTest = page.waitForEvent('dialog').then(async dialog => {
            const message = dialog.message();
            await dialog.dismiss();
            return message;
        });
        await page.getByRole('button', { name: 'Test connection', exact: true }).click();
        assert.match(await rejectedTest, /one synthetic query/i);
        assert.equal(tests.length, 0, 'Dismissing the connection-test disclosure must send no request.');
        page.once('dialog', dialog => dialog.accept());
        const testResponse = page.waitForResponse(response => response.url().endsWith('/v1/test'));
        await page.getByRole('button', { name: 'Test connection', exact: true }).click();
        assert.equal((await testResponse).status(), 200);
        await page.getByText(/Provider request succeeded/).waitFor();
        assert.deepEqual(tests, [{ revision: 3, confirmed: true }], 'The explicit test request must include only revision and confirmation, with no save or user data.');
        assert.equal(providerAttempts, 0, 'The browser must not contact Voyage directly.');
        await page.locator('.advanced-prices summary').click();
        const rate = page.locator('.price-grid input').first();
        await rate.fill('1.25');
        await page.getByRole('button', { name: /Save settings/ }).click();
        await page.getByRole('alert').filter({ hasText: 'The price table could not be saved.' }).waitFor();
        assert.equal(await rate.inputValue(), '1.25');
        assert.equal(await page.locator('input[type=password]').inputValue(), '');
        console.log('Synthetic settings conflict preserved the draft and partial saves retained the unsaved rate.');
    } finally { await browser.close(); }
}
async function checkStaleSettingsSuccess(pageUrl, chatId) {
    const { chromium } = await import(pathToFileURL(process.env.VOYAGE_PLAYWRIGHT_ENTRY));
    const browser = await chromium.launch({ executablePath: process.env.VOYAGE_CHROMIUM_PATH, headless: true });
    const origin = new URL(pageUrl).origin;
    const settingsPath = new URL('./v1/settings', pageUrl).pathname;
    const binding = { chatId, ownerKey: 'Synthetic Player', scenarioId: '00000000-0000-4000-8000-000000000002' };
    const base = { revision: 10, hasKey: true, options: { preset: 'balanced', model: 'voyage-context-4', memoryBudget: 1024, rerankModel: 'rerank-3-lite' }, defaultRecall: false, recallPreference: false, disabledChatIds: [], saves: [], bindings: [binding], models: ['voyage-context-4'], rerankModels: ['rerank-3-lite'], prices: { byModel: {} } };
    const newer = { ...base, revision: 12, options: { ...base.options, preset: 'custom', memoryBudget: 768, rerankModel: null } };
    let gets = 0, accepted, releasePost, providerAttempts = 0;
    let signalPost;
    const postStarted = new Promise(resolve => { signalPost = resolve; });
    try {
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        await page.route('**/*', async route => {
            const request = route.request(), url = new URL(request.url());
            if (url.origin !== origin) { providerAttempts++; return route.abort(); }
            if (url.pathname === '/csrf-token') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ token: 'synthetic-csrf' }) });
            if (url.pathname === settingsPath && request.method() === 'GET') {
                gets++;
                const current = gets === 1 ? base : newer;
                return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(current) });
            }
            if (url.pathname === settingsPath && request.method() === 'POST') {
                const body = request.postDataJSON();
                accepted = { ...base, ...body, revision: 11, options: { ...base.options, ...body.options } };
                signalPost();
                await new Promise(resolve => { releasePost = () => void route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(accepted) }).then(resolve); });
                return;
            }
            return route.continue();
        });
        await page.goto(pageUrl);
        await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: /Settings/ }).click();
        await page.getByLabel('Memory budget').fill('1536');
        const saveClick = page.getByRole('button', { name: /Save settings/ }).click();
        await postStarted;
        const refreshed = page.waitForResponse(response => response.url().endsWith('/v1/settings') && response.request().method() === 'GET');
        await page.getByRole('button', { name: 'Refresh current settings', exact: true }).click();
        assert.equal((await refreshed).status(), 200);
        const review = page.getByRole('region', { name: 'Settings conflict review' });
        await review.waitFor();
        await page.getByText('768', { exact: true }).waitFor();
        await page.getByText('1536', { exact: true }).waitFor();
        releasePost();
        await saveClick;
        await page.getByText(/A newer settings version is already visible/).waitFor();
        await page.getByText('768', { exact: true }).waitFor();
        assert.equal(accepted.revision, 11);
        assert.equal(newer.revision, 12);
        assert.equal(providerAttempts, 0);
        console.log('Synthetic stale successful save response was retained for review and could not replace the newer settings revision.');
    } finally { await browser.close(); }
}
async function checkLoreAndLocalIndexActions(pageUrl, chatId) {
    const { chromium } = await import(pathToFileURL(process.env.VOYAGE_PLAYWRIGHT_ENTRY));
    const browser = await chromium.launch({ executablePath: process.env.VOYAGE_CHROMIUM_PATH, headless: true });
    const origin = new URL(pageUrl).origin;
    const settingsPath = new URL('./v1/settings', pageUrl).pathname;
    const workspacePath = new URL('./v1/workspace', pageUrl).pathname;
    const binding = { chatId, ownerKey: 'Synthetic Player', scenarioId: '00000000-0000-4000-8000-000000000003' };
    const settings = { revision: 7, hasKey: false, options: { preset: 'balanced', model: 'voyage-context-4', memoryBudget: 1024, rerankModel: 'rerank-3-lite' }, defaultRecall: false, recallPreference: false, disabledChatIds: [], saves: [], bindings: [binding], models: ['voyage-context-4'], rerankModels: ['rerank-3-lite'], prices: { byModel: {} } };
    let loreSelection = ['synthetic-book'], workspaceActions = [], externalRequests = 0;
    const library = { version: 'library-v1', documents: [], images: [], models: { text: [], visual: [] }, storage: { text: { fileBytes: 12, sourceBytes: 4, indexBytes: 8, sourceCount: 1, activeSources: 1, excludedSources: 0, indexedSources: 1 }, visual: { fileBytes: 0, sourceBytes: 0, indexBytes: 0, sourceCount: 0, activeSources: 0, excludedSources: 0, indexedSources: 0 } } };
    const lore = { available: true, message: 'Synthetic registry verified.', version: 'lore-v1', books: [{ id: 'synthetic-book', name: 'Synthetic active lore', count: 2, selected: true }], selected: loreSelection, indexed: 2, status: 'verified' };
    try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        page.setDefaultTimeout(5000);
        await page.route('**/*', async route => {
            const request = route.request(), url = new URL(request.url());
            if (url.origin !== origin) { externalRequests++;return route.abort(); }
            if (url.pathname === '/csrf-token') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ token: 'synthetic-csrf' }) });
            if (url.pathname === settingsPath && request.method() === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(settings) });
            if (url.pathname === workspacePath && request.method() === 'POST') {
                const body = request.postDataJSON();workspaceActions.push(body);
                if (body.action === 'view') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ library, batches: { jobs: [], files: [] }, history: { model: null, count: 0, version: 'history-v1' }, lore: { ...lore, selected: [...loreSelection] }, usage: { requests: null, embeddingTokens: null, rerankTokens: null, estimatedCost: null, latencyMs: null, cacheHitRate: null }, status: { connection: 'disconnected', eligibility: 'disabled', mode: 'inherit', effective: null, lastLookup: null }, tasks: [], result: null }) });
                if (body.action === 'lore.select') {
                    assert.deepEqual(body.bookIds, [], 'Disconnected removal should clear only the selected lore IDs.');
                    assert.equal(body.version, 'lore-v1');loreSelection = [];
                    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ lore: { ...lore, selected: [] } }) });
                }
                if (body.action === 'text.export') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ library, result: { filename: 'synthetic-text-index.json', mimeType: 'application/json', content: '{}' } }) });
                if (body.action === 'text.clear') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ library: { ...library, text: { ...library.text, model: null } } }) });
                throw new Error('Unexpected synthetic workspace action: ' + body.action);
            }
            return route.continue();
        });
        await page.goto(pageUrl);
        const nav = page.getByRole('navigation', { name: 'Main navigation' });
        await nav.getByRole('button', { name: /Settings/ }).click();
        await page.getByLabel('Host-identified save').selectOption({ index: 1 });
        await nav.getByRole('button', { name: /Overview/ }).click();
        await page.getByRole('button', { name: /Open selected save/ }).click();
        await nav.getByRole('button', { name: /Library/ }).click();
        await page.getByText('MultiHog already supplies active lore locally.', { exact: false }).waitFor();
        assert.match(await page.locator('.lore-panel').innerText(), /Leave this off for ordinary play/);
        assert.match(await page.locator('.lore-panel').innerText(), /Titles, eligible text and future changes go to Voyage and can incur charges/);
        assert.equal(await page.locator('.lore-panel').getByRole('checkbox').count(), 1);
        await page.locator('.lore-panel input[type="checkbox"]').uncheck();
        const completed = action => page.waitForResponse(res => {
            const req = res.request();
            if (!req.url().endsWith('/v1/workspace') || req.method() !== 'POST') return false;
            const data = req.postDataJSON();
            return data.action === action && data.binding?.chatId === chatId;
        }).then(res => {
            assert.equal(res.status(), 200);
            return res.request().postDataJSON();
        });
        const dialogText = accept => page.waitForEvent('dialog').then(async dialog => {
            const message = dialog.message();
            if (accept) await dialog.accept();
            else await dialog.dismiss();
            return message;
        });
        const [disclosure, removal] = await Promise.all([
            dialogText(true), completed('lore.select'),
            page.getByRole('button', { name: 'Review and save selection' }).click(),
        ]);
        assert.match(disclosure, /Remove lorebook search selection for this save/i);
        assert.match(disclosure, /Future Send requests will stop using those selected lorebooks/i);
        assert.match(disclosure, /native MultiHog lorebooks remain unchanged/i);
        assert.deepEqual(removal.bookIds, []);
        await page.getByText('Workspace action completed.', { exact: true }).waitFor();
        const textRow = page.locator('.index-storage article').filter({ hasText: 'Text index' });
        const [exportBody, download] = await Promise.all([
            completed('text.export'), page.waitForEvent('download'),
            textRow.getByRole('button', { name: 'Export selected index' }).click(),
        ]);
        assert.equal(exportBody.version, 'library-v1');
        assert.equal(exportBody.includeIndex, true);
        assert.equal(download.suggestedFilename(), 'synthetic-text-index.json');
        const clear = textRow.getByRole('button', { name: 'Clear derived index' });
        const [message] = await Promise.all([dialogText(false), clear.click()]);
        assert.match(message, /derived text index/i);
        assert.equal(workspaceActions.filter(action => action.action === 'text.clear').length, 0, 'Dismissing clear must keep the local index.');
        const [, clearBody] = await Promise.all([dialogText(true), completed('text.clear'), clear.click()]);
        assert.equal(clearBody.confirmed, true);
        assert.equal(clearBody.version, 'library-v1');
        assert.equal(workspaceActions.filter(action => action.action === 'text.clear').length, 1);
        // A refreshed account revision invalidates the lookup results, but the draft belongs to the save.
        await page.locator('#doc-title').fill('Still writing');
        await page.locator('textarea').first().fill('Unsubmitted reference');
        settings.revision++;
        await nav.getByRole('button', { name: /Settings/ }).click();
        await page.getByRole('button', { name: 'Refresh current settings' }).click();
        await page.getByText('Settings refreshed from the local connector.').waitFor();
        await nav.getByRole('button', { name: /Overview/ }).click();
        await page.getByRole('button', { name: /Open selected save/ }).click();
        await nav.getByRole('button', { name: /Library/ }).click();
        assert.equal(await page.locator('#doc-title').inputValue(), 'Still writing');
        assert.equal(await page.locator('textarea').first().inputValue(), 'Unsubmitted reference');
        assert.ok(!JSON.stringify(workspaceActions).includes('Unsubmitted reference'));
        // Settings can identify a stale grant before the workspace status request returns.
        settings.saves = [{ ...binding, mode: 'binding-mismatch' }];
        await page.reload();
        await nav.getByRole('button', { name: /Settings/ }).click();
        await page.getByLabel('Host-identified save').selectOption({ index: 1 });
        await page.getByRole('button', { name: 'Clear stale grant' }).waitFor();
        assert.equal(await page.getByRole('button', { name: /Save save override|No override changes/ }).count(), 0);
        assert.equal(externalRequests, 0, 'Disconnected lore clear, export and index clear must remain local.');
        console.log('Synthetic disconnected lore removal and local selected-index export/clear disclosures passed without provider traffic.');
    } finally { await browser.close(); }
}

// Exercise the installed shortcut bundle and a real management tab on one
// loopback origin. Native event and identity modules see synthetic chat data.
// Intercept the notification only. The database proof covers its server side.
async function shortcutFixture(settings, host, pageUrl, chatId) {
    const { join } = await import('node:path');
    const { readFile } = await import('node:fs/promises');
    const tab = await settings.context().newPage();
    const root = new URL(pageUrl).origin;
    const requests = [];
    const errors = [];
    tab.on('pageerror', error => errors.push(error.message));
    await tab.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== root) return route.abort();
        const js = body => route.fulfill({ contentType: 'text/javascript', body });
        if (url.pathname === '/test') return route.fulfill({ contentType: 'text/html', body: '<div id="extensions_settings"></div>' });
        if (url.pathname === '/shortcut.js') return js(await readFile(process.env.VOYAGE_SHORTCUT_PATH, 'utf8'));
        if (url.pathname === '/script.js') return js('export function getRequestHeaders(){return {\'X-CSRF-Token\':\'test-token\',\'Content-Type\':\'application/json\'}}');
        if (url.pathname.endsWith('/sqlite-state-store.js')) return js('export function flushStateSaves() {}');
        if (['/scripts/events.js', '/scripts/chat-state-client.js', '/lib/eventemitter.js', '/scripts/multihog/uuid.js'].includes(url.pathname)) {
            return js(await readFile(join(host, 'public', url.pathname), 'utf8'));
        }
        if (url.pathname === '/api/plugins/voyage-recall/v1/warm') {
            requests.push([req.method(), req.postDataJSON(), req.headers()['x-csrf-token']]);
            return route.fulfill({ json: { status: 'complete' } });
        }
        return route.abort();
    });
    await tab.goto(root + '/test');
    await tab.evaluate(async id => {
        const state = await import('/scripts/chat-state-client.js');
        state.setLoadedChatIdentity({ chatId: id, name: 'SYNTHETIC', loadToken: 'not-to-transmit', revision: 9 });
        window.shortcut = await import('/shortcut.js');
        window.shortcut.init();
    }, chatId);
    await tab.getByRole('link', { name: 'Voyage settings' }).waitFor({ timeout: 5000 });
    return { async verify() {
        await tab.evaluate(async () => {
            const { eventSource, event_types } = await import('/scripts/events.js');
            await eventSource.emit(event_types.GENERATION_ENDED);
        });
        await tab.waitForFunction(() => performance.getEntriesByType('resource')
            .filter(x => x.name.endsWith('/v1/warm')).length >= 4, null, { timeout: 5000 });
        assert.deepEqual(errors, []);
        assert.ok(requests.length >= 4);
        for (const row of requests) assert.deepEqual(row, ['POST', { chatId }, 'test-token']);
        await tab.evaluate(() => window.shortcut.dispose());
        await tab.getByRole('link', { name: 'Voyage settings' }).waitFor({ state: 'detached', timeout: 5000 });
        console.log('Packaged shortcut, settings tab, native event and chat identity modules sent ID-only warm notifications.');
    } };
}
