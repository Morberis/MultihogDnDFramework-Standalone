import { strict as assert } from 'node:assert';
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
const [host, build] = process.argv.slice(2).map(p => resolve(p));
const express = createRequire(join(host, 'package.json'))('express');
const load = file => import(pathToFileURL(join(build, file)));
const { register } = await load('plugins/codex-connect/index.mjs');
const { manager } = await load('plugins/codex-connect/controller.mjs');
const { chromium } = await import(pathToFileURL(process.env.CODEX_PLAYWRIGHT_ENTRY));
const base = await mkdtemp(join(tmpdir(), 'TEST-Codex-UI-'));
const rows = [], secrets = [], global = { revision: 0, value: {} }, calls = [];
const native = { repo: { getStoredComponent: () => global, listGenerationProfiles: () => rows,
    saveGenerationProfile(profile) { const row = { ...profile, id: profile.id, revision: 1 };rows.push(row);return row; },
    commitComponent({ operations }) { for (const op of operations) global.value[op.path] = op.value;global.revision++; } },
roles: [{ key: 'agent', label: 'Test role', settingsKeys: { connectionSource: 'source', connectionProfileId: 'profile' } }],
secrets: { getSecretState: () => ({ api_key_custom: secrets }), _readSecretsFile() { return { api_key_custom: secrets }; },
    _writeSecretsFile(all) { secrets.splice(0, secrets.length, ...all.api_key_custom); },
    readSecret(key, id) { return secrets.find(s => s.id === id)?.value; } } };
const service = await manager({ root: base, native: async () => native, makeRuntime: async () => ({
    async listAccounts() { return { accounts: [{ id: 'test', label: 'Synthetic account', status: 'connected' }] }; },
    async start() { return { accountId: 'test', baseUrl: 'http://127.0.0.1:1234/v1', bearerToken: 'not-for-browser', status: 'started' }; },
    async listModels() { return { accountId: 'test', models: [{ id: 'example', name: 'Example', supported_reasoning_efforts: ['low', 'high', 'ultra'], default_reasoning_effort: 'ultra' }] }; },
    async close() {},
}), request: async (url, req) => { calls.push(req.body);return Response.json({ status: 'completed' }); } });
const app = express();
app.use(express.json());
app.get('/csrf-token', (req, res) => res.json({ token: 'fixture' }));
app.use((req, res, next) => {
    if (req.method === 'POST' && req.get('X-CSRF-Token') !== 'fixture') return res.sendStatus(403);
    req.user = { profile: { handle: 'test', admin: true }, directories: { root: base } };next();
});
app.get('/', (req, res) => res.send('<div id="extensions_settings"></div><div id="extensionsMenu"></div><script type="module">import {init} from "/shortcut/index.js";init();</script>'));
app.use('/shortcut', express.static(join(build, 'extensions/codex-connect')));
const router = express.Router();
register(router, async () => service);
app.use('/api/plugins/codex-connect', router);
const server = app.listen(0, '127.0.0.1');
await new Promise(done => server.once('listening', done));
const url = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CODEX_CHROMIUM_PATH });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.route('**/*', r => new URL(r.request().url()).origin === url ? r.continue() : r.abort());
    const menu = await context.newPage();
    menu.setDefaultTimeout(5000);
    await menu.goto(url);
    await menu.locator('#extensionsMenu a').waitFor();
    assert.equal(await menu.getByRole('link', { name: 'Codex settings' }).count(), 2);
    const opened = context.waitForEvent('page', { timeout: 5000 });
    await menu.locator('#extensionsMenu a').click();
    const page = await opened;
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const button = name => page.getByRole('button', { name, exact: true });
    const choose = async (name, value) => page.getByRole('combobox', { name, exact: true }).selectOption(value);
    await button('Start connector').click();
    await choose('Model', 'example');
    const efforts = page.getByRole('combobox', { name: 'Reasoning effort', exact: true });
    assert.deepEqual(await efforts.locator('option').allTextContents(), ['Model default', 'low', 'high']);
    assert.doesNotMatch(await page.locator('body').innerText(), /ultra/i);
    await choose('Reasoning effort', 'high');
    await choose('Profile transport', 'http');
    await button('Save profile').click();
    await page.getByRole('checkbox', { name: /Test role/ }).check();
    await button('Apply role changes').click();
    await page.getByText(/Role assignments saved/).waitFor();
    assert.equal(global.value.profile, rows[0].id);
    assert.equal(rows[0].config.reasoning.effort, 'high');
    assert.equal(rows[0].config.headers['X-STCS-Transport'], 'http');
    assert.equal(calls.length, 0);
    await page.getByText('Test an OpenAI response').click();
    await button('Send test message').click();
    await page.getByText(/returned a completed response/).waitFor();
    assert.equal(calls.length, 1);
    for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    }
    await page.getByText('Import settings', { exact: true }).click();
    const file = page.locator('input[type=file]');
    const imported = { name: 'Imported', model: 'example', effort: 'low', override: 'http', defaultTransport: 'verified-only' };
    const sendFile = obj => file.setInputFiles({ name: 'settings.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(obj)) });
    await sendFile({ ...imported, apiKey: 'not-for-browser' });
    await page.getByText(/Select an exported settings file/).waitFor();
    await sendFile(imported);
    await button('Apply to new draft').waitFor();
    assert.notEqual(await page.getByLabel('Profile name').inputValue(), 'Imported');
    await button('Apply to new draft').click();
    assert.equal(await page.getByLabel('Profile name').inputValue(), 'Imported');
    assert.equal(rows.length, 1);
    assert.equal(global.value.profile, rows[0].id);
    await choose('Connector default', 'verified-only');
    await button('Save transport').click();
    await page.getByText('Transport saved.').waitFor();
    await page.reload();
    await page.getByRole('combobox', { name: 'Connector default', exact: true }).waitFor();
    assert.equal(await page.getByRole('combobox', { name: 'Connector default', exact: true }).inputValue(), 'verified-only');
    assert.doesNotMatch(await page.content(), /not-for-browser/);
    assert.deepEqual(errors, []);
    console.log('PASS • menu + settings, local profile, role, explicit synthetic test, transport reload, 320/390/1280');
} finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
    await service.close();
    await rm(base, { recursive: true, force: true });
}
