import assert from 'node:assert/strict';
import { createServer as createNetServer } from 'node:net';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const hostRoot = process.env.STCS_MULTIHOG_STOCK_ROOT;
const installedRoot = process.env.STCS_MULTIHOG_INSTALLED_ROOT;
const compatibleHost = Boolean(hostRoot && installedRoot);
const load = (root, relative) => import(pathToFileURL(join(root, relative)).href);

test('unknown host revisions qualify through native profile HTTP save, database reopen, and native dispatch', {
    skip: !compatibleHost,
    timeout: 30000,
}, async t => {
    const hostPackage = JSON.parse(await readFile(join(hostRoot, 'package.json'), 'utf8'));
    assert.equal(typeof hostPackage.version, 'string');
    const { default: express } = await import(pathToFileURL(join(hostRoot, 'node_modules', 'express', 'index.js')).href);
    const { setConfigFilePath } = await load(hostRoot, 'src/util.js');
    setConfigFilePath(join(hostRoot, 'default', 'config.yaml'));
    const [appStateModule, chatStateModule,
        multihogRegistry, lorebookRegistry, endpoints, dispatcherModule, runtime, transportModule] = await Promise.all([
        load(hostRoot, 'src/app-state/registry.js'),
        load(hostRoot, 'src/chat-state/registry.js'),
        load(hostRoot, 'src/multihog/registry.js'),
        load(hostRoot, 'src/lorebooks/registry.js'),
        load(hostRoot, 'src/endpoints/multihog.js'),
        load(hostRoot, 'src/multihog/provider-dispatch.js'),
        load(installedRoot, 'subscription-host/index.mjs'),
        load(installedRoot, 'subscription-host/subscription-transport.mjs'),
    ]);

    const root = await mkdtemp(join(tmpdir(), 'TEST__native-host-profile-'));
    const directories = {
        root,
        chats: join(root, 'chats'),
        groupChats: join(root, 'group chats'),
        groups: join(root, 'groups'),
        worlds: join(root, 'worlds'),
        openAI_Settings: join(root, 'OpenAI Settings'),
    };
    let server;
    let listener;
    let repositoriesOpen = false;
    const listeners = [];
    const key = 'TEST_local_profile_key_with_more_than_32_bytes';
    const providerToken = 'TEST_provider_only';
    let endpoint;
    let providerCalls = 0;
    const sse = [
        { type: 'response.output_text.delta', item_id: 'msg_TEST', content_index: 0, output_index: 0, delta: 'The profile survived.' },
        { type: 'response.output_item.done', output_index: 0,
            item: { type: 'message', id: 'msg_TEST', status: 'completed', role: 'assistant',
                content: [{ type: 'output_text', text: 'The profile survived.' }] } },
        { type: 'response.completed', response: { id: 'resp_TEST', object: 'response', model: 'TEST_model',
            created_at: 1, status: 'completed', output: [{ type: 'message', id: 'msg_TEST', status: 'completed',
                role: 'assistant', content: [{ type: 'output_text', text: 'The profile survived.' }] }],
            usage: { input_tokens: 2, output_tokens: 4, total_tokens: 6 } } },
    ];
    const transport = new transportModule.SubscriptionTransport(async (url, init) => {
        providerCalls++;
        assert.equal(url, 'https://api.openai.com/v1/responses');
        assert.equal(init.headers.authorization, 'Bearer ' + providerToken);
        return new Response(sse.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
            headers: { 'content-type': 'text/event-stream' },
        });
    }, { policy: 'http' });
    const context = {
        accounts: {
            async models() { return [{ id: 'TEST_model', supported_reasoning_efforts: ['medium'] }]; },
            async accessToken() { return providerToken; },
        },
        transport,
    };

    async function openRepositories() {
        const appState = appStateModule.initializeAppStateRoot(root);
        const chats = chatStateModule.initializeChatStateRoot(directories);
        multihogRegistry.initializeMultihogRoot(root, { directories, chats });
        repositoriesOpen = true;
        return { appState, chats };
    }
    function closeRepositories() {
        if (!repositoriesOpen) return;
        multihogRegistry.closeMultihogRepository(root);
        chatStateModule.closeChatStateRepository(root);
        lorebookRegistry.closeLorebookRepository(root);
        appStateModule.closeAppStateRepository(root);
        repositoriesOpen = false;
    }
    t.after(async () => {
        if (listener) await listener.close();
        for (const value of listeners) await new Promise(resolve => value.close(resolve));
        closeRepositories();
        await rm(root, { recursive: true, force: true });
    });

    for (const directory of Object.values(directories)) await mkdir(directory, { recursive: true });
    await openRepositories();
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = { directories, profile: { handle: 'TEST_native_host' } };
        next();
    });
    app.use('/api/multihog', endpoints.router);
    server = await new Promise(resolve => {
        const active = app.listen(0, '127.0.0.1', () => resolve(active));
    });
    listeners.push(server);

    const portSocket = createNetServer();
    await new Promise((resolve, reject) => portSocket.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = portSocket.address().port;
    await new Promise(resolve => portSocket.close(resolve));
    endpoint = 'http://127.0.0.1:' + port + '/v1';
    listener = await runtime.startSubscriptionResponsesListener({
        port, user: 'TEST_native_host', accountId: 'acct_1234567890abcdef1234567890abcdef',
        key, replayKey: 'TEST_replay_hmac_key_that_is_distinct_and_long',
    }, context, { transportPolicy: 'http' });

    const mutationId = 'TEST_native_profile_save';
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/multihog/profiles/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            id: 'TEST_subscription_profile',
            name: 'Subscription test profile',
            provider: 'custom',
            config: { endpoint, apiFormat: 'responses', model: 'TEST_model', headers: {}, max_tokens: 384,
                reasoning: { effort: 'medium' } },
            secretRefs: {},
            expectedRevision: 0,
            mutationId,
        }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const saved = await response.json();
    assert.equal(saved.id, 'TEST_subscription_profile');
    assert.equal(saved.revision, 1);

    closeRepositories();
    const reopened = await openRepositories();
    const repository = multihogRegistry.getMultihogRepository(root);
    const profile = repository.listGenerationProfiles().find(row => row.id === saved.id);
    assert.equal(profile.revision, 1);
    assert.equal(profile.config.endpoint, endpoint);
    assert.deepEqual(profile.config.reasoning, { effort: 'medium' });

    const { createProviderDispatcher } = dispatcherModule;
    const dispatcher = createProviderDispatcher({
        logProviderTraffic: false,
        fetchImpl: async (url, init) => {
            assert.equal(String(url), endpoint + '/responses');
            assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + key);
            return fetch(url, { ...init, redirect: 'error' });
        },
    });
    const output = await Array.fromAsync(dispatcher.dispatch({
        profile,
        secrets: { apiKey: key },
        stream: false,
        tools: [],
        messages: [{ role: 'user', content: 'TEST synthetic prompt' }],
    }));
    assert.equal(output.filter(row => row.type === 'delta').map(row => row.text).join(''), 'The profile survived.');
    assert.equal(output.filter(row => row.type === 'done').length, 1);
    assert.equal(providerCalls, 1);
    assert.ok(reopened.appState);
    assert.ok(reopened.chats);
});
