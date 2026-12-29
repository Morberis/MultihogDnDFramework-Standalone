import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import test from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
    createLocalSubscriptionRuntime,
    LOCAL_RUNTIME_PREREQUISITE_MESSAGE,
} from '../integration/multihog-subscription/local-runtime.mjs';

const ACCOUNT_A = 'acct_1234567890abcdef1234567890abcdef';
const ACCOUNT_B = 'acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const AUTH_URL = 'https://auth.openai.com/api/accounts/authorize?state=TEST_state';

async function createProviderPaths(t) {
    const root = await mkdtemp(join(tmpdir(), 'TEST__local-runtime-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const providerRoot = join(root, 'subscription-host', 'vendor', 'chatgpt-subscription');
    const peerRoot = join(root, 'subscription-host', 'vendor', 'ws');
    await mkdir(providerRoot, { recursive: true });
    await mkdir(peerRoot, { recursive: true });
    return { providerRoot, peerRoot };
}

function makeFixture() {
    const events = [];
    const contexts = new Map();
    const settings = new Map();
    const runtimeSettingsStore = {
        async load(ownerKey, accountId) {
            events.push(['settings.load', ownerKey, accountId]);
            return settings.get(ownerKey + ':' + accountId) ?? null;
        },
        async save(ownerKey, accountId, value) {
            events.push(['settings.save', ownerKey, accountId]);
            settings.set(ownerKey + ':' + accountId, structuredClone(value));
        },
    };
    const storeIdentity = (root, handle) => createHash('sha256').update(JSON.stringify([root.toLowerCase(), handle])).digest('hex');
    const accountEntries = [
        { id: ACCOUNT_A, label: 'TEST account A', status: 'connected' },
        { id: ACCOUNT_B, label: 'TEST account B', status: 'connected' },
    ];
    const loadRuntime = async () => {
        events.push(['runtime.load']);
        return {
            storeIdentity,
            async createUserContext(ownerKey) {
                events.push(['context.open', ownerKey]);
                let context = contexts.get(ownerKey);
                if (!context) {
                    context = {
                        accounts: {
                            async list() { return accountEntries.map(entry => ({ ...entry })); },
                            async add(label) { return { id: ACCOUNT_A, label, status: 'disconnected' }; },
                            async signIn(accountId) {
                                events.push(['signin', ownerKey, accountId]);
                                return { attempt_id: 'TEST_provider_attempt', authorization_url: AUTH_URL };
                            },
                            async attemptStatus(accountId, attemptId) {
                                events.push(['attempt.status', ownerKey, accountId, attemptId]);
                                return { status: 'connected' };
                            },
                            async cancelSignIn(accountId, attemptId) {
                                events.push(['attempt.cancel', ownerKey, accountId, attemptId]);
                            },
                            async models(accountId, _signal, options) {
                                events.push(['models', ownerKey, accountId, options]);
                                return [{ id: 'TEST_model' }];
                            },
                            async signOut(accountId) {
                                events.push(['signout', ownerKey, accountId]);
                                return { status: 'disconnected', remote_revocation: 'unknown' };
                            },
                            async close() { events.push(['accounts.close', ownerKey]); },
                        },
                        store: { async close() { events.push(['store.close', ownerKey]); } },
                    };
                    contexts.set(ownerKey, context);
                }
                return context;
            },
            async startSubscriptionResponsesListener(configuration, context, options) {
                events.push(['listener.start', configuration, context, options]);
                const listenerId = 'TEST_listener_' + events.filter(event => event[0] === 'listener.start').length;
                return { async close() { events.push(['listener.close', listenerId]); } };
            },
        };
    };
    let nextPort = 19000;
    let randomValue = 1;
    const dependencies = {
        platform: 'win32',
        realpath: async value => value,
        validateProviderDirectory: async root => { events.push(['provider.validate', root]); },
        validatePeerDirectory: async root => { events.push(['peer.validate', root]); },
        loadRuntime,
        chooseUnusedPort: async () => nextPort++,
        randomBytes: () => Buffer.alloc(32, randomValue++),
        randomUUID: () => 'TEST_attempt_id',
    };
    const telemetry = () => {};
    const transportPolicy = () => 'http';
    return { events, contexts, settings, runtimeSettingsStore, dependencies, telemetry, transportPolicy };
}

const request = (handle = 'TEST_owner', root = 'C:\\TEST\\MultiHog') => ({
    user: { profile: { handle }, directories: { root } },
    body: { user: 'TEST_attacker', root: 'C:\\TEST\\untrusted' },
});

test('provider inventory validation happens before dynamic module loading and reports the usable prerequisite', async t => {
    const { providerRoot, peerRoot } = await createProviderPaths(t);
    let loaded = false;
    await assert.rejects(createLocalSubscriptionRuntime({
        providerRoot,
        peerRoot,
        runtimeSettingsStore: { async load() {}, async save() {} },
        dependencies: { platform: 'win32', loadRuntime: async () => { loaded = true; } },
    }), error => error.code === 'provider_unavailable' && error.message === LOCAL_RUNTIME_PREREQUISITE_MESSAGE);
    assert.equal(loaded, false);
});

test('runtime validates before loading, binds operations to authenticated owner, and preserves account-specific endpoints across switching and restart', async t => {
    const { providerRoot, peerRoot } = await createProviderPaths(t);
    const fixture = makeFixture();
    const runtime = await createLocalSubscriptionRuntime({
        providerRoot,
        peerRoot,
        runtimeSettingsStore: fixture.runtimeSettingsStore,
        onTelemetry: fixture.telemetry,
        transportPolicy: fixture.transportPolicy,
        dependencies: fixture.dependencies,
    });

    const accounts = await runtime.listAccounts(request());
    assert.deepEqual(accounts, {
        status: 'ready',
        accounts: [
            { id: ACCOUNT_A, label: 'TEST account A', status: 'connected' },
            { id: ACCOUNT_B, label: 'TEST account B', status: 'connected' },
        ],
    });
    assert.deepEqual(fixture.events.slice(0, 3).map(event => event[0]), ['provider.validate', 'peer.validate', 'runtime.load']);
    assert.deepEqual(fixture.events[0].slice(1), [providerRoot]);
    assert.deepEqual(fixture.events[1].slice(1), [peerRoot]);

    const firstA = await runtime.start(request(), ACCOUNT_A);
    assert.equal(firstA.status, 'started');
    assert.equal(await runtime.activeAccountId(request()), ACCOUNT_A);
    await assert.rejects(runtime.activeAccountId(request('TEST_other_owner')), error => error.code === 'owner_mismatch');
    assert.equal(firstA.baseUrl, 'http://127.0.0.1:19000/v1');
    assert.match(firstA.bearerToken, /^[A-Za-z0-9_-]{43}$/);
    const startA = fixture.events.find(event => event[0] === 'listener.start');
    assert.equal(startA[1].accountId, ACCOUNT_A);
    assert.equal(startA[1].key, firstA.bearerToken);
    assert.equal([...fixture.contexts.values()].includes(startA[2]), true);
    assert.deepEqual(startA[3], { onTelemetry: fixture.telemetry, transportPolicy: fixture.transportPolicy });

    const firstB = await runtime.switchAccount(request(), ACCOUNT_B);
    assert.equal(firstB.baseUrl, 'http://127.0.0.1:19001/v1');
    assert.notEqual(firstB.bearerToken, firstA.bearerToken);
    const starts = fixture.events.filter(event => event[0] === 'listener.start');
    assert.deepEqual(starts.map(event => event[1].accountId), [ACCOUNT_A, ACCOUNT_B]);
    assert.equal(fixture.events.findIndex(event => event[0] === 'listener.close')
        < fixture.events.findIndex(event => event[0] === 'listener.start' && event[1].accountId === ACCOUNT_B), true);
    assert.notEqual(starts[1][1].key, starts[0][1].key);

    const settingsLoads = fixture.events.filter(event => event[0] === 'settings.load');
    assert.deepEqual(settingsLoads.map(event => event[2]), [ACCOUNT_A, ACCOUNT_B]);
    assert.equal(fixture.settings.size, 2);
    await assert.rejects(runtime.stop(request('TEST_other_owner')), error => error.code === 'owner_mismatch');
    assert.equal(fixture.events.filter(event => event[0] === 'listener.close').length, 1,
        'a different authenticated owner cannot stop the active user listener');
    await runtime.stop(request());
    await runtime.close();

    const restarted = await createLocalSubscriptionRuntime({
        providerRoot,
        peerRoot,
        runtimeSettingsStore: fixture.runtimeSettingsStore,
        onTelemetry: fixture.telemetry,
        transportPolicy: fixture.transportPolicy,
        dependencies: fixture.dependencies,
    });
    const resumedA = await restarted.start(request(), ACCOUNT_A);
    assert.equal(resumedA.baseUrl, firstA.baseUrl);
    assert.equal(resumedA.bearerToken, firstA.bearerToken);
    await restarted.listModels(request(), ACCOUNT_A);
    assert.equal(fixture.events.some(event => event[0] === 'models' && event[2] === ACCOUNT_A
        && event[3]?.fresh === true), true);
    const disconnected = await restarted.disconnect(request(), ACCOUNT_A);
    assert.deepEqual(disconnected, { status: 'disconnected', accountId: ACCOUNT_A, remoteRevocation: 'unknown' });
    assert.equal(fixture.events.at(-1)[0], 'signout');
    await restarted.close();
});

test('sign-in status and cancellation stay scoped to the authenticated owner and account', async t => {
    const { providerRoot, peerRoot } = await createProviderPaths(t);
    const fixture = makeFixture();
    const runtime = await createLocalSubscriptionRuntime({
        providerRoot,
        peerRoot,
        runtimeSettingsStore: fixture.runtimeSettingsStore,
        dependencies: fixture.dependencies,
    });
    const started = await runtime.beginSignIn(request(), ACCOUNT_A);
    assert.deepEqual(started, {
        status: 'pending', accountId: ACCOUNT_A, attemptId: 'TEST_attempt_id', authorizationUrl: AUTH_URL,
    });
    await assert.rejects(runtime.readSignInStatus(request('TEST_other_owner'), ACCOUNT_A, started.attemptId), error => error.code === 'owner_mismatch');
    await assert.rejects(runtime.cancelSignIn(request(), ACCOUNT_B, started.attemptId), /unavailable for this account/i);
    assert.deepEqual(await runtime.readSignInStatus(request(), ACCOUNT_A, started.attemptId), { status: 'connected', accountId: ACCOUNT_A });
    await assert.rejects(runtime.cancelSignIn(request(), ACCOUNT_A, started.attemptId), /unavailable for this account/i);
    assert.equal(fixture.events.some(event => event[0] === 'attempt.cancel'), false);
    await runtime.close();
});
