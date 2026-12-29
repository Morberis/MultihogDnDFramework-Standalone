import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const host = process.env.STCS_MULTIHOG_STOCK_ROOT;
const load = file => import(pathToFileURL(resolve(host, file)));
const settings = () => import('../management/profiles.mjs');

test('native profile and role assignment preserve unrelated connections, reject stale edits and diagnose replacement', { skip: !host }, async t => {
    (await load('src/util.js')).setConfigFilePath(resolve(host, 'default/config.yaml'));
    const { AppStateRepository } = await load('src/app-state/repository.js');
    const { LorebookRepository } = await load('src/lorebooks/repository.js');
    const { ChatStateRepository } = await load('src/chat-state/repository.js');
    const { MultihogRepository } = await load('src/multihog/repository.js');
    const { SecretManager } = await load('src/endpoints/secrets.js');
    const { AGENT_CONNECTION_SETUPS: roles } = await load('public/scripts/extensions/multihog/src/state/connection-setups.js');
    const root = await mkdtemp(join(tmpdir(), 'TEST-codex-settings-'));
    const dirs = { root, chats: join(root, 'chats'), groupChats: join(root, 'group chats'), groups: join(root, 'groups'), worlds: join(root, 'worlds') };
    for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
    const app = new AppStateRepository(root);
    const lore = new LorebookRepository(root, { worldsDirectory: dirs.worlds });
    const chats = new ChatStateRepository(dirs, { importExisting: false, reconcileProjections: false });
    const repo = new MultihogRepository(root);
    t.after(async () => { for (const r of [repo, chats, app, lore])r.close(); await rm(root, { recursive: true, force: true }); });
    const secrets = new SecretManager(dirs);

    const { saveProfile, inspectProfiles, assignRoles } = await settings();
    const native = { repo, secrets, roles };
    const connection = { accountId: 'a', baseUrl: 'http://127.0.0.1:15432/v1', bearerToken: 'synthetic-bearer' };
    const models = [{ id: 'fixture', supported_reasoning_efforts: ['low', 'high'] }];
    const input = { name: 'Research', model: 'fixture', effort: 'high', override: 'http', revision: 0 };
    assert.throws(() => saveProfile(native, connection, models, { ...input, effort: 'max' }));
    const first = saveProfile(native, connection, models, { ...input, name: 'First setup' });
    const firstRow = repo.listGenerationProfiles().find(r => r.id === first.id);
    assert.equal(secrets.readSecret('api_key_custom'), '');
    assert.equal(secrets.readSecret('api_key_custom', firstRow.secretRefs.apiKey.id), connection.bearerToken);
    const temporary = secrets.writeSecret('api_key_custom', 'temporary');
    assert.equal(secrets.readSecret('api_key_custom'), 'temporary');
    secrets.deleteSecret('api_key_custom', temporary);
    assert.equal(secrets.readSecret('api_key_custom'), '');
    assert.equal(secrets.readSecret('api_key_custom', firstRow.secretRefs.apiKey.id), connection.bearerToken);
    secrets.writeSecret('api_key_custom', 'synthetic-unrelated');
    const saved = saveProfile(native, connection, models, input);
    const row = repo.listGenerationProfiles().find(r => r.id === saved.id);
    assert.equal(row.config.headers['X-STCS-Transport'], 'http');
    assert.equal(row.config.endpoint, 'http://127.0.0.1:15432/v1/responses');
    assert.equal(row.config.reasoning.effort, 'high');
    assert.equal(secrets.readSecret('api_key_custom'), 'synthetic-unrelated');
    assert.equal(secrets.readSecret('api_key_custom', row.secretRefs.apiKey.id), connection.bearerToken);
    assert.throws(() => saveProfile(native, connection, models, { ...input, id: row.id }));
    const view = inspectProfiles(native, connection, [saved]);
    assert.doesNotMatch(JSON.stringify(view), /synthetic-/);
    assert.equal(view.profiles[0].changed, false);
    const assignment = { id: saved.id, revision: saved.revision, globalRevision: view.globalRevision, roles: ['state_tracker'] };
    assignRoles(native, connection, [saved], assignment);
    assert.throws(() => assignRoles(native, connection, [saved], assignment));
    const rolesAfter = inspectProfiles(native, connection, [saved]).roles;
    assert.equal(rolesAfter.find(r => r.key === 'state_tracker').profileId, saved.id);
    assert.equal(rolesAfter.find(r => r.key === 'lorebook_agent').profileId, null);
    const secondary = saveProfile(native, connection, models, { ...input, name: 'Archive', effort: 'low', override: '' }, [saved]);
    const records = [saved, secondary];
    const secondView = inspectProfiles(native, connection, records);
    assignRoles(native, connection, records, { id: secondary.id, revision: secondary.revision, globalRevision: secondView.globalRevision, roles: ['lorebook_agent'] });
    const after = inspectProfiles(native, connection, records);
    const roleRow = key => repo.listGenerationProfiles().find(r => r.id === after.roles.find(role => role.key === key).profileId);
    assert.equal(roleRow('state_tracker').config.reasoning.effort, 'high');
    assert.equal(roleRow('lorebook_agent').config.reasoning.effort, 'low');
    assert.equal(roleRow('lorebook_agent').secretRefs.apiKey.id, row.secretRefs.apiKey.id);
    assert.equal(roleRow('lorebook_agent').config.endpoint, row.config.endpoint);
    assert.equal(roleRow('lorebook_agent').config.headers, undefined);
    repo.deleteGenerationProfile({ id: secondary.id, expectedRevision: secondary.revision, mutationId: crypto.randomUUID() });
    const missing = inspectProfiles(native, connection, records).profiles.find(p => p.id === secondary.id);
    assert.equal(missing.missing, true);
    assert.throws(() => saveProfile(native, connection, models, missing, []));
    const restored = saveProfile(native, connection, models, missing, records);
    assert.equal(restored.id, secondary.id);
    assert.equal(restored.effort, 'low');
    repo.saveGenerationProfile({ ...row, config: { ...row.config, headers: {} }, expectedRevision: row.revision, mutationId: crypto.randomUUID() });
    assert.equal(inspectProfiles(native, connection, [saved]).profiles[0].changed, true);
});

test('management never exports credentials, never auto-tests and restores only opted-in accounts', async t => {
    const root = await mkdtemp(join(tmpdir(), 'TEST-codex-manager-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { manager } = await import('../management/controller.mjs');
    const starts = [], calls = [];
    const req = { user: { profile: { handle: 'test' }, directories: { root } } };
    const options = { root, makeRuntime: async ({ onTelemetry }) => ({
        listAccounts: async () => ({ accounts: [{ id: 'one', status: 'connected', token: 'private-value' }] }),
        start: async (_, id) => { starts.push(id);return { status: 'started', accountId: id, baseUrl: 'http://127.0.0.1:1234/v1', bearerToken: 'private-value' }; },
        listModels: async (_, id) => ({ accountId: id, models: [{ id: 'test-model', supported_reasoning_efforts: ['high', 'ultra'], context_window: 272000, private: 'private-value' }] }),
        stop: async () => {}, close: async () => {},
    }), native: async () => { throw Error('no host'); }, request: async (url, init) => { calls.push(JSON.parse(init.body));return Response.json({ status: 'completed' }); } };
    let service = await manager(options);
    await service.resume(req);
    assert.deepEqual(starts, []);
    const view = await service.handle(req, { action: 'start', revision: 0, accountId: 'one', autoStart: true });
    assert.equal(view.policy, 'prefer-websocket');
    assert.deepEqual(view.models[0].supported_reasoning_efforts, ['high']);
    assert.doesNotMatch(JSON.stringify(view.models), /ultra/);
    assert.equal(view.models[0].context_window, 272000);
    assert.doesNotMatch(JSON.stringify(view), /private-value/);
    await assert.rejects(service.handle(req, { revision: 0, action: 'policy', policy: 'http' }), e => e.status === 409);
    assert.equal(calls.length, 0);
    await service.handle(req, { revision: 1, action: 'test', accountId: 'one', model: 'test-model', confirm: true });
    assert.deepEqual(calls[0].input, [{ role: 'user', content: 'Reply with OK.' }]);
    await service.close();
    service = await manager(options);
    await service.resume(req);
    assert.deepEqual(starts, ['one', 'one']);
    await service.handle(req, { revision: 1, action: 'stop', accountId: 'one' });
    await service.close();
    service = await manager(options);
    await service.resume(req);
    assert.equal(starts.length, 2);
    await service.close();
});

test('Windows protects stable listener secrets and keeps account settings separate', { skip: process.platform !== 'win32' }, async t => {
    const { protectedStore } = await import('../management/protected-store.mjs');
    const { readFile, readdir } = await import('node:fs/promises');
    const root = await mkdtemp(join(tmpdir(), 'TEST-codex-vault-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = protectedStore(root);
    const settings = { port: 8911, bearerToken: 'synthetic-bearer', replayKey: 'synthetic-replay' };
    await store.save('owner', 'a', settings);
    const dir = join(root, 'codex-connect', 'accounts');
    const [file] = await readdir(dir);
    assert(!((await readFile(join(dir, file))).includes('synthetic')));
    assert.deepEqual(await protectedStore(root).load('owner', 'a'), settings);
    assert.equal(await store.load('owner', 'b'), null);
    assert.equal(await store.load('another', 'a'), null);
});

test('failed account switches reconcile the surviving listener, then restart safely', async t => {
    const { manager } = await import('../management/controller.mjs');
    const root = await mkdtemp(join(tmpdir(), 'TEST-codex-switch-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    let running = null;
    const makeRuntime = async () => ({
        listAccounts: async () => ({ accounts: [] }),
        start: async (req, id) => { running = id;return { status: 'started', accountId: id, baseUrl: 'http://127.0.0.1:1234/v1', bearerToken: 'local' }; },
        switchAccount: async (req, id) => { if (id === 'late') running = null;throw Error('switch failed'); },
        activeAccountId: async () => running, listModels: async (req, id) => ({ accountId: id, models: [] }),
        stop: async () => { running = null; }, close: async () => { running = null; },
    });
    const make = () => manager({ root, makeRuntime, native: async () => { throw Error('no profiles'); } });
    let m = await make();
    const view = () => m.handle({}, { action: 'view' });
    const act = async (action, accountId) => m.handle({}, { action, accountId, revision: (await view()).revision, autoStart: true });
    await act('start', 'one');
    await assert.rejects(act('start', 'early'));
    assert.equal((await view()).accountId, 'one');
    await act('stop', 'one');
    assert.equal(running, null);
    await act('start', 'one');
    await assert.rejects(act('start', 'late'));
    assert.equal((await view()).accountId, null);
    assert.equal(running, null);
    await m.close();
    m = await make();
    await m.resume({});
    assert.equal((await view()).accountId, 'one');
    await m.close();
});

test('interruption immediately after native creation recovers the same managed identity once', async t => {
    const { manager } = await import('../management/controller.mjs');
    const root = await mkdtemp(join(tmpdir(), 'TEST-codex-recovery-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const rows = [];
    const native = { repo: { getStoredComponent: () => ({ value: {}, revision: 5 }), listGenerationProfiles: () => rows,
        saveGenerationProfile(p) { rows.push({ ...p, id: p.id || crypto.randomUUID(), revision: 1 });throw Error('interrupted after commit'); } },
    roles: [], secrets: { getSecretState: () => ({ api_key_custom: [{ id: 'existing' }] }), readSecret: () => 'local' } };
    const make = () => manager({ root, native: async () => native, makeRuntime: async () => ({
        listAccounts: async () => ({ accounts: [] }),
        start: async () => ({ accountId: 'one', status: 'started', baseUrl: 'http://127.0.0.1:1234/v1', bearerToken: 'local' }),
        listModels: async () => ({ accountId: 'one', models: [{ id: 'test-model' }] }), close: async () => {},
    }) });
    let m = await make();
    const v = await m.handle({}, { action: 'start', accountId: 'one', revision: 0, autoStart: true });
    const creation = { action: 'profile', accountId: 'one', revision: v.revision, profile: { name: 'Agent', model: 'test-model', revision: 0 } };
    await assert.rejects(m.handle({}, creation), /interrupted after commit/);
    assert.equal(rows.length, 1);
    await m.close();
    m = await make();
    await m.resume({});
    const after = await m.handle({}, { action: 'view' });
    assert.equal(after.profiles.length, 1);
    assert.equal(after.profiles[0].id, rows[0].id);
    assert.equal(after.profiles[0].changed, false);
    await assert.rejects(m.handle({}, creation), e => e.status === 409);
    assert.equal(rows.length, 1);
    await m.close();
});
