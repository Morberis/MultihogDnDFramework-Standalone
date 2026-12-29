import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
    createMultiHogLauncher,
    main,
    openAuthorizationUrlInDefaultBrowser,
    validateAuthorizationUrl,
} from '../integration/multihog-subscription/launch.mjs';

const ACCOUNT_ID = 'acct_1234567890abcdef1234567890abcdef';
const ACCOUNT_ID_TWO = 'acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const AUTH_URL = 'https://auth.openai.com/api/accounts/authorize?state=TEST_nonce';
const STORE_ENV = Object.freeze({
    STCS_MULTIHOG_DATA_ROOT: 'D:/TEST/isolated-data',
    STCS_MULTIHOG_USER: 'TEST_owner',
});
const SERVE_ENV = Object.freeze({
    ...STORE_ENV,
    STCS_MULTIHOG_PORT: '19877',
    STCS_MULTIHOG_ACCOUNT: ACCOUNT_ID,
    STCS_MULTIHOG_KEY: 'TEST_local_bearer_credential_0123456789',
    STCS_MULTIHOG_REPLAY_KEY: 'TEST_replay_hmac_secret_0123456789abcdef',
});

function createFixture({
    entries = [],
    signInResult = { attempt_id: 'TEST_attempt', authorization_url: AUTH_URL },
    attemptStatus = { status: 'pending' },
    startListener = async () => ({ async close() {} }),
    openAuthorizationUrl = async () => {},
    onTelemetry,
    transportPolicy,
} = {}) {
    const events = [];
    const output = [];
    const currentEntries = entries.map(entry => ({ ...entry }));
    const accounts = {
        async list() {
            events.push('accounts.list');
            return currentEntries.map(entry => ({ ...entry }));
        },
        async add(label) {
            events.push('accounts.add');
            assert.equal(label, 'STCS MultiHog adapter');
            const entry = { id: ACCOUNT_ID, label, status: 'disconnected' };
            currentEntries.push(entry);
            return { ...entry };
        },
        async signIn(accountId) {
            events.push('accounts.signIn');
            assert.equal(accountId, ACCOUNT_ID);
            return signInResult;
        },
        async attemptStatus(accountId, attemptId) {
            events.push('accounts.attemptStatus');
            assert.equal(accountId, ACCOUNT_ID);
            assert.equal(attemptId, 'TEST_attempt');
            return typeof attemptStatus === 'function'
                ? attemptStatus({ currentEntries, events })
                : attemptStatus;
        },
        async cancelSignIn(accountId, attemptId) {
            events.push('accounts.cancelSignIn');
            assert.equal(accountId, ACCOUNT_ID);
            assert.equal(attemptId, 'TEST_attempt');
            return { attempt_id: attemptId, status: 'denied' };
        },
        async close() {
            events.push('accounts.close');
        },
    };
    const context = {
        accounts,
        store: {
            async close() {
                events.push('store.close');
            },
        },
        provider: {},
        transport: {},
    };
    const launcher = createMultiHogLauncher({
        realpath: async value => {
            assert.equal(value, STORE_ENV.STCS_MULTIHOG_DATA_ROOT);
            events.push('realpath');
            return 'D:/TEST/isolated-data-canonical';
        },
        storeIdentity: (root, user) => {
            events.push('storeIdentity');
            return root + '|' + user;
        },
        createUserContext: async identity => {
            events.push('createUserContext');
            assert.equal(identity, 'D:/TEST/isolated-data-canonical|TEST_owner');
            return context;
        },
        startSubscriptionResponsesListener: startListener,
        openAuthorizationUrl,
        onTelemetry,
        transportPolicy,
    });
    return { launcher, context, accounts, events, output, currentEntries };
}

test('setup requires explicit browser confirmation and cancels an unopened sign-in', async () => {
    const opened = [];
    const fixture = createFixture({
        openAuthorizationUrl: async url => opened.push(url),
    });
    const answers = ['CREATE', 'ADD', 'NO'];
    const result = await fixture.launcher.setup({
        env: STORE_ENV,
        ask: async () => answers.shift(),
        write: message => fixture.output.push(message),
    });

    assert.deepEqual(result, { status: 'cancelled', accountId: ACCOUNT_ID });
    assert.deepEqual(opened, []);
    assert.equal(fixture.events.includes('accounts.cancelSignIn'), true);
    assert.deepEqual(fixture.events.slice(-2), ['accounts.close', 'store.close']);
    assert.equal(fixture.output.some(message => message.includes('auth.openai.com')), false);
});

test('setup uses manual Enter checks and cancels on Ctrl+C without polling', async () => {
    const controller = new AbortController();
    let statusChecks = 0;
    const fixture = createFixture({
        entries: [{ id: ACCOUNT_ID, status: 'disconnected' }],
        openAuthorizationUrl: async url => {
            assert.equal(url, AUTH_URL);
        },
        attemptStatus: ({ currentEntries }) => {
            statusChecks++;
            if (statusChecks === 2) {
                currentEntries[0].status = 'connected';
                return { status: 'connected' };
            }
            return { status: 'pending' };
        },
    });
    const answers = [ACCOUNT_ID, 'OPEN', '', ''];
    const result = await fixture.launcher.setup({
        env: STORE_ENV,
        ask: async () => {
            const answer = answers.shift();
            if (answer === undefined) throw new Error('Unexpected automatic poll.');
            if (statusChecks === 1 && answer === '') controller.abort();
            return answer;
        },
        write: message => fixture.output.push(message),
        signal: controller.signal,
    });

    assert.deepEqual(result, { status: 'cancelled', accountId: ACCOUNT_ID });
    assert.equal(statusChecks, 1);
    assert.equal(fixture.events.includes('accounts.cancelSignIn'), true);
    assert.deepEqual(fixture.events.slice(-2), ['accounts.close', 'store.close']);
});

test('setup reports connection only after an explicit status read confirms both records', async () => {
    let statusChecks = 0;
    const fixture = createFixture({
        entries: [{ id: ACCOUNT_ID, status: 'disconnected' }],
        attemptStatus: ({ currentEntries }) => {
            statusChecks++;
            if (statusChecks === 2) {
                currentEntries[0].status = 'connected';
                return { status: 'connected' };
            }
            return { status: 'pending' };
        },
    });
    const answers = [ACCOUNT_ID, 'OPEN', '', ''];
    const result = await fixture.launcher.setup({
        env: STORE_ENV,
        ask: async () => answers.shift(),
        write: message => fixture.output.push(message),
    });

    assert.deepEqual(result, { status: 'ready', accountId: ACCOUNT_ID });
    assert.equal(statusChecks, 2);
    assert.equal(fixture.events.includes('accounts.cancelSignIn'), false);
    assert.deepEqual(fixture.events.slice(-2), ['accounts.close', 'store.close']);
});

test('setup preserves denied and expired sign-in outcomes for the command entry point', async () => {
    for (const status of ['denied', 'expired']) {
        const fixture = createFixture({
            entries: [{ id: ACCOUNT_ID, status: 'disconnected' }],
            attemptStatus: { status },
        });
        const answers = [ACCOUNT_ID, 'OPEN', ''];
        const result = await fixture.launcher.setup({
            env: STORE_ENV,
            ask: async () => answers.shift(),
            write: message => fixture.output.push(message),
        });
        assert.equal(result.status, status);
        assert.equal(fixture.events.includes('accounts.cancelSignIn'), false);
        assert.deepEqual(fixture.events.slice(-2), ['accounts.close', 'store.close']);
    }
});

test('setup rejects a nonofficial authorization URL without opening it and cancels the attempt', async () => {
    let opened = false;
    const fixture = createFixture({
        entries: [{ id: ACCOUNT_ID, status: 'disconnected' }],
        signInResult: {
            attempt_id: 'TEST_attempt',
            authorization_url: 'https://auth.openai.com.attacker.invalid/api/accounts/authorize?token=TEST_secret',
        },
        openAuthorizationUrl: async () => { opened = true; },
    });
    const answers = [ACCOUNT_ID];

    await assert.rejects(fixture.launcher.setup({
        env: STORE_ENV,
        ask: async () => answers.shift(),
        write: message => fixture.output.push(message),
    }), /unsupported authorization URL/i);

    assert.equal(opened, false);
    assert.equal(fixture.events.includes('accounts.cancelSignIn'), true);
    assert.deepEqual(fixture.events.slice(-2), ['accounts.close', 'store.close']);
    assert.equal(fixture.output.some(message => message.includes('TEST_secret')), false);
});

test('authorization validation pins the installed HTTPS endpoint and preserves its query', () => {
    const value = AUTH_URL + '&code_challenge=TEST_challenge';
    assert.equal(validateAuthorizationUrl(value), value);
    for (const candidate of [
        'http://auth.openai.com/api/accounts/authorize',
        'https://auth.openai.com.attacker.invalid/api/accounts/authorize',
        'https://user@auth.openai.com/api/accounts/authorize',
        'https://auth.openai.com:444/api/accounts/authorize',
        'https://auth.openai.com/authorize',
        'https://auth.openai.com/api/accounts/authorize#TEST_fragment',
    ]) {
        assert.throws(() => validateAuthorizationUrl(candidate), /unsupported authorization URL/i);
    }
});

test('browser handoff sends the validated URL through private stdin, not child arguments or output', { skip: process.platform !== 'win32' }, async () => {
    const child = new EventEmitter();
    let stdinValue = '';
    child.stdin = {
        on() {},
        end(value) {
            stdinValue = value;
            queueMicrotask(() => child.emit('exit', 0));
        },
    };
    let captured;
    await openAuthorizationUrlInDefaultBrowser(AUTH_URL, {
        spawnProcess: (executable, args, options) => {
            captured = { executable, args, options };
            return child;
        },
    });
    assert.equal(captured.executable, 'powershell.exe');
    assert.equal(captured.args.includes(AUTH_URL), false);
    assert.equal(captured.args.join(' ').includes('TEST_nonce'), false);
    assert.deepEqual(captured.options.stdio, ['pipe', 'ignore', 'ignore']);
    assert.equal(captured.options.windowsHide, true);
    assert.equal(stdinValue, AUTH_URL + '\n');
});
test('serve uses the configured connected account and closes listener before its session and store', async () => {
    let openedBrowser = false;
    let receivedConfiguration;
    let receivedContext;
    let receivedOptions;
    const telemetry = () => {};
    const policy = () => 'http';
    const fixture = createFixture({
        entries: [{ id: ACCOUNT_ID, status: 'connected' }],
        onTelemetry: telemetry,
        transportPolicy: policy,
        openAuthorizationUrl: async () => { openedBrowser = true; },
        startListener: async (configuration, context, options) => {
            fixture.events.push('listener.start');
            receivedConfiguration = configuration;
            receivedContext = context;
            receivedOptions = options;
            return {
                async close() {
                    fixture.events.push('listener.close');
                },
            };
        },
    });

    const running = await fixture.launcher.serve({ env: SERVE_ENV });
    assert.deepEqual(receivedConfiguration, {
        port: 19877,
        user: 'TEST_owner',
        accountId: ACCOUNT_ID,
        key: SERVE_ENV.STCS_MULTIHOG_KEY,
        replayKey: SERVE_ENV.STCS_MULTIHOG_REPLAY_KEY,
    });
    assert.equal(receivedContext, fixture.context);
    assert.deepEqual(receivedOptions, { onTelemetry: telemetry, transportPolicy: policy });
    assert.equal(openedBrowser, false);
    assert.deepEqual(await Promise.all([running.close(), running.close()]), [undefined, undefined]);
    assert.deepEqual(fixture.events.slice(-3), ['listener.close', 'accounts.close', 'store.close']);
});

test('serve closes the protected context when listener startup fails', async () => {
    const fixture = createFixture({
        entries: [{ id: ACCOUNT_ID, status: 'connected' }],
        startListener: async () => {
            fixture.events.push('listener.start');
            throw new Error('TEST_bind_failure');
        },
    });

    await assert.rejects(fixture.launcher.serve({ env: SERVE_ENV }), /TEST_bind_failure/);
    assert.deepEqual(fixture.events.slice(-3), ['listener.start', 'accounts.close', 'store.close']);
});

test('serve refuses an account without connection and permission before starting a listener', async () => {
    let started = false;
    const fixture = createFixture({
        entries: [{ id: ACCOUNT_ID, status: 'permission_required' }],
        startListener: async () => {
            started = true;
            return { async close() {} };
        },
    });

    await assert.rejects(fixture.launcher.serve({ env: SERVE_ENV }), /must exist and be connected/i);
    assert.equal(started, false);
    assert.deepEqual(fixture.events.slice(-2), ['accounts.close', 'store.close']);
});

test('serve rejects an invalid port before opening the account store', async () => {
    const fixture = createFixture();
    await assert.rejects(fixture.launcher.serve({
        env: { ...SERVE_ENV, STCS_MULTIHOG_PORT: '70000' },
    }), /port is invalid/i);
    assert.equal(fixture.events.includes('createUserContext'), false);
});

test('pinned AccountSessions status and plan permission gate serve mode', { skip: !process.env.STCS_MULTIHOG_VENDOR_ROOT }, async () => {
    const vendorRoot = process.env.STCS_MULTIHOG_VENDOR_ROOT;
    const moduleUrl = pathToFileURL(join(vendorRoot, 'src', 'accounts.mjs')).href;
    const { AccountSessions } = await import(moduleUrl);
    const state = {
        accounts: [
            {
                id: ACCOUNT_ID,
                label: 'TEST granted scopes',
                status: 'ready',
                tokens: { scopes: ['chatgpt.tokens.use.direct', 'resource.invoke'] },
            },
            {
                id: ACCOUNT_ID_TWO,
                label: 'TEST insufficient scopes',
                status: 'ready',
                tokens: { scopes: ['openid'] },
            },
        ],
    };
    const makeContext = () => {
        const store = {
            snapshot: () => state,
            on() {},
            async close() {},
        };
        return {
            accounts: new AccountSessions(store, {}, async () => {}),
            store,
            provider: {},
            transport: {},
        };
    };
    const observed = makeContext();
    assert.deepEqual(observed.accounts.list().map(({ id, status }) => ({ id, status })), [
        { id: ACCOUNT_ID, status: 'connected' },
        { id: ACCOUNT_ID_TWO, status: 'permission_required' },
    ]);

    let starts = 0;
    const launcher = createMultiHogLauncher({
        realpath: async () => 'D:/TEST/isolated-data-canonical',
        storeIdentity: () => 'TEST_store_identity',
        createUserContext: async () => makeContext(),
        startSubscriptionResponsesListener: async () => {
            starts++;
            return { async close() {} };
        },
        openAuthorizationUrl: async () => {
            throw new Error('Serve must not open a browser.');
        },
    });
    const running = await launcher.serve({ env: SERVE_ENV });
    await running.close();
    await assert.rejects(launcher.serve({
        env: { ...SERVE_ENV, STCS_MULTIHOG_ACCOUNT: ACCOUNT_ID_TWO },
    }), /must exist and be connected/i);
    assert.equal(starts, 1);
});

test('sign-out selects one configured account and requires explicit confirmation', async () => {
    const fixture = createFixture({ entries: [{ id: ACCOUNT_ID, status: 'connected' }, { id: ACCOUNT_ID_TWO, status: 'connected' }] });
    const signedOut = [];
    fixture.accounts.signOut = async id => {
        signedOut.push(id);
        return { status: 'disconnected', remote_revocation: 'unknown' };
    };
    for (const [id, answer] of [[ACCOUNT_ID, 'no'], [ACCOUNT_ID_TWO, 'SIGN OUT']]) {
        const result = await fixture.launcher.signOut({
            env: { ...STORE_ENV, STCS_MULTIHOG_ACCOUNT: id }, ask: async () => answer,
        });
        assert.equal(result.status, answer === 'no' ? 'cancelled' : 'disconnected');
        if (result.status === 'disconnected') assert.equal(result.remote_revocation, 'unknown');
    }
    assert.deepEqual(signedOut, [ACCOUNT_ID_TWO]);
    assert.equal(fixture.events.filter(x => x === 'store.close').length, 2);
    await assert.rejects(fixture.launcher.signOut({ env: STORE_ENV, ask: async () => 'SIGN OUT' }));
    assert.deepEqual(signedOut, [ACCOUNT_ID_TWO]);
});

test('command entry maps setup outcomes and remote revocation uncertainty to distinct exits', async () => {
    async function run(mode, methods) {
        const output = [];
        const errors = [];
        const exits = [];
        const processApi = new EventEmitter();
        const code = await main([mode], STORE_ENV, {
            platform: 'win32',
            isInteractive: true,
            processApi,
            launcher: methods,
            ask: async () => 'SIGN OUT',
            writeOutput: value => output.push(value),
            writeError: value => errors.push(value),
            setExitCode: value => exits.push(value),
        });
        assert.equal(exits.at(-1), code);
        assert.equal(processApi.listenerCount('SIGINT'), 0);
        assert.equal(processApi.listenerCount('SIGTERM'), 0);
        return { code, output, errors };
    }

    assert.equal((await run('setup', { async setup() { return { status: 'ready', accountId: ACCOUNT_ID }; } })).code, 0);
    const cancelled = await run('setup', { async setup() { return { status: 'cancelled' }; } });
    assert.equal(cancelled.code, 2);
    assert.match(cancelled.output.join('\n'), /cancelled/i);
    const denied = await run('setup', { async setup() { return { status: 'denied' }; } });
    assert.equal(denied.code, 3);
    assert.match(denied.errors.join('\n'), /denied/i);
    assert.equal((await run('setup', { async setup() { throw new Error('TEST_setup_failure'); } })).code, 1);

    const unknown = await run('sign-out', { async signOut() {
        return { status: 'disconnected', remote_revocation: 'unknown' };
    } });
    assert.equal(unknown.code, 3);
    assert.match(unknown.errors.join('\n'), /account disconnected/i);
    assert.match(unknown.errors.join('\n'), /revocation is unknown/i);
    const revoked = await run('sign-out', { async signOut() {
        return { status: 'disconnected', remote_revocation: 'revoked' };
    } });
    assert.equal(revoked.code, 0);
    assert.match(revoked.output.join('\n'), /revocation revoked/i);

    const output = [];
    const processApi = new EventEmitter();
    const missingProvider = await main(['setup'], STORE_ENV, {
        platform: 'win32',
        isInteractive: true,
        processApi,
        loadDependencies: async () => {
            throw Object.assign(new Error('private detail'), { code: 'provider_unavailable' });
        },
        writeOutput: value => output.push(value),
        writeError: value => output.push(value),
        setExitCode() {},
    });
    assert.equal(missingProvider, 1);
    assert.ok(output.some(message => /Native MultiHog profile setup remains available/.test(message)));
});
