import WebSocket from './vendor/ws/wrapper.mjs';
import { realpath } from 'node:fs/promises';
import { WindowsAccountStore, storeIdentity } from './vendor/chatgpt-subscription/src/store.mjs';
import { AccountSessions } from './vendor/chatgpt-subscription/src/accounts.mjs';
import { SubscriptionTransport } from './subscription-transport.mjs';
import { createIdentityVerifier } from './vendor/chatgpt-subscription/src/oauth.mjs';
import { SubscriptionProvider } from './vendor/chatgpt-subscription/src/provider.mjs';
import { installRoutes } from './vendor/chatgpt-subscription/src/http-routes.mjs';
import { requireCondition } from './vendor/chatgpt-subscription/src/errors.mjs';
import { createCustomSubscriptionHost, startLocalResponsesListener } from './host.mjs';

export { openResponsesSession } from './responses-session.mjs';

export const info = {
    id: 'chatgpt-subscription',
    name: 'ChatGPT Subscription Adapter',
    description: 'Explicit-account ChatGPT helpers for the protected SillyTavern development host.',
};

const transport = new SubscriptionTransport(undefined, {
    WebSocket, policy: process.env.STCS_MULTIHOG_TRANSPORT,
});
const verifyIdentity = createIdentityVerifier();

export async function createSubscriptionUserContext(storeKey, {
    createStore = key => new WindowsAccountStore(key),
    createAccounts = store => new AccountSessions(store, transport, verifyIdentity),
    createProvider = accounts => new SubscriptionProvider(accounts, transport),
} = {}) {
    let store;
    let accounts;
    try {
        store = createStore(storeKey);
        await store.open();
        accounts = createAccounts(store);
        const provider = createProvider(accounts);
        return { store, accounts, provider, transport };
    } catch (error) {
        try { await accounts?.close(); } catch { /* Preserve the initialization error. */ }
        try { await store?.close(); } catch { /* Preserve the initialization error. */ }
        throw error;
    }
}

const host = createCustomSubscriptionHost({
    getHostArgs: () => globalThis.COMMAND_LINE_ARGS,
    getDataRoot: () => globalThis.DATA_ROOT,
    realpath,
    platform: process.platform,
    installRoutes,
    requireCondition,
    storeIdentity,
    openUserContext: storeKey => createSubscriptionUserContext(storeKey),
    localResponsesBridge: {
        getConfiguration: () => {
            const keys = ['STCS_MULTIHOG_PORT', 'STCS_MULTIHOG_USER', 'STCS_MULTIHOG_ACCOUNT', 'STCS_MULTIHOG_KEY', 'STCS_MULTIHOG_REPLAY_KEY'];
            if (!keys.some(key => typeof process.env[key] === 'string' && process.env[key].length > 0)) return null;
            const portText = process.env.STCS_MULTIHOG_PORT;
            return {
                port: /^\d{1,5}$/.test(portText || '') ? Number(portText) : NaN,
                user: process.env.STCS_MULTIHOG_USER,
                accountId: process.env.STCS_MULTIHOG_ACCOUNT,
                key: process.env.STCS_MULTIHOG_KEY,
                replayKey: process.env.STCS_MULTIHOG_REPLAY_KEY,
            };
        },
        async loadDependencies() {
            const [{ LIMITS }, { parseSse }, { safeError }] = await Promise.all([
                import('./vendor/chatgpt-subscription/src/contract.mjs'),
                import('./vendor/chatgpt-subscription/src/stream.mjs'),
                import('./vendor/chatgpt-subscription/src/errors.mjs'),
            ]);
            return { limits: LIMITS, parseSse, safeError };
        },
        generate: ({ token, body, signal, policy, onTransport, deadlineManaged }) => transport.generate(token, body, signal, { policy, onTransport, deadlineManaged }),
    },
});

/** Shared starter for a dedicated account-owning process using the same host policy. */
export async function startSubscriptionResponsesListener(configuration, context, { onTelemetry, transportPolicy } = {}) {
    if (!context || !context.accounts || !context.transport) {
        throw new TypeError('The local Responses listener requires an initialized subscription account context.');
    }
    const [{ LIMITS }, { parseSse }, { safeError }] = await Promise.all([
        import('./vendor/chatgpt-subscription/src/contract.mjs'),
        import('./vendor/chatgpt-subscription/src/stream.mjs'),
        import('./vendor/chatgpt-subscription/src/errors.mjs'),
    ]);
    return startLocalResponsesListener({
        configuration,
        getContext: async user => {
            if (user !== configuration?.user) throw Object.assign(new Error('host_not_supported'), { status: 403 });
            return context;
        },
        transport: context.transport, onTelemetry, transportPolicy,
        parseSse,
        limits: LIMITS,
        safeError,
    });
}

export async function init(router) {
    return host.init(router);
}

export async function exit() {
    return host.exit();
}
