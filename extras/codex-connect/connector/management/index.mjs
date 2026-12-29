import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { manager, loadState } from './controller.mjs';
import { fault } from './profiles.mjs';
import { protectedStore } from './protected-store.mjs';

export const info = { id: 'codex-connect', name: 'Codex', description: 'Account, model and role setup for a local Codex connector.' };
const instances = new Map();
const localAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const host = file => import(new URL('../../' + file, import.meta.url));

function directOwner(req) {
    const { headers = {}, hostname, socket, user } = req;
    return user?.profile?.admin === true && localAddresses.has(socket?.remoteAddress)
        && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)
        && !Object.keys(headers).some(name => name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-'));
}

async function native(req) {
    const [registry, { SecretManager }, { AGENT_CONNECTION_SETUPS }] = await Promise.all([
        host('src/multihog/registry.js'), host('src/endpoints/secrets.js'),
        host('public/scripts/extensions/multihog/src/state/connection-setups.js')]);
    const dirs = req.user.directories;
    if (!registry.getMultihogStatus(dirs.root).healthy) throw fault('MultiHog profile storage is unavailable.', 503);
    return { repo: registry.getMultihogRepository(dirs.root), secrets: new SecretManager(dirs), roles: AGENT_CONNECTION_SETUPS };
}
async function create(req) {
    const root = req.user.directories.root;
    const service = await manager({ root, native, makeRuntime: async options => {
        const { createLocalSubscriptionRuntime } = await import('./runtime/multihog-subscription/local-runtime.mjs');
        return createLocalSubscriptionRuntime({ ...options, providerRoot: join(import.meta.dirname, 'runtime', 'subscription-host', 'vendor', 'chatgpt-subscription'),
            runtimeSettingsStore: protectedStore(root) });
    } });
    await service.resume(req);
    return service;
}
function instance(req) {
    const key = req.user.directories.root;
    if (!instances.has(key)) instances.set(key, create(req).catch(error => { instances.delete(key);throw error; }));
    return instances.get(key);
}
export function register(router, resolve = instance) {
    for (const [route, file, type] of [['manage', 'manage.html', 'html'], ['workspace.js', 'workspace.js', 'js'], ['workspace.css', 'workspace.css', 'css']]) {
        router.get('/' + route, async (req, res) => {
            res.set('Cache-Control', 'no-store');
            res.set('Content-Security-Policy', 'default-src \'none\'; script-src \'self\'; style-src \'self\'; connect-src \'self\'; frame-ancestors \'self\'; base-uri \'none\'');
            try { res.type(type).send(await readFile(join(import.meta.dirname, file))); } catch { res.sendStatus(503); }
        });
    }
    router.post('/v1/control', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const { profile, directories } = req.user || {};
        if (!profile?.handle || (req.session?.handle && req.session.handle !== profile.handle) || !isAbsolute(directories?.root || '') || profile.enabled === false ||
            (!req.session?.handle && !directOwner(req))) {
            return res.status(403).json({ message: 'Sign in to MultiHog, or open this page locally as the server owner.' });
        }
        if (!req.is('application/json') || req.get('Sec-Fetch-Site') === 'cross-site') return res.sendStatus(403);
        try {
            const service = await resolve(req);
            res.json(await service.handle(req, req.body));
        } catch (error) {
            const status = [400, 401, 403, 409, 429, 502, 503].includes(error.status) ? error.status : 503;
            const messages = { 409: 'Settings changed. Refresh before continuing. Your draft is still here.',
                401: 'Reconnect the selected account.', 429: 'The provider is at capacity. Check usage before trying again.' };
            const hints = {
                account_not_connected: 'Connect this account with ChatGPT before starting it.',
                account_missing: 'Refresh and choose an account listed for this user.',
                model_catalog_unavailable: 'The account model list is unavailable. Check sign-in and refresh models.',
                sign_in_attempt_missing: 'The sign-in link expired or belongs to another account. Start sign-in again.',
                port_unavailable: 'A loopback port could not be reserved. Check the local listener.',
                invalid_transport: 'Choose one of the three supported transport settings.',
                subscription_sharing_usage_limit_exceeded: 'The account reached its ChatGPT plan limit.',
            };
            const detail = error.code === 'EADDRINUSE' ? 'The saved loopback port is occupied. Stop the conflicting listener and retry.' :
                'Check the Windows account store, provider package and local listener. Check the result before resending.';
            res.status(status).json({ message: error.publicMessage || hints[error.code] || messages[status] || detail });
        }
    });
}
export async function init(router) {
    register(router);
    try {
        const users = await host('src/users.js');
        for (const profile of await users.getAllEnabledUsers()) {
            const directories = users.getUserDirectories(profile.handle);
            try {
                if ((await loadState(directories.root)).startAccount) await instance({ user: { profile, directories } });
            } catch { /* One unavailable account must never block host startup. */ }
        }
    } catch { /* The settings page remains available for manual startup. */ }
}
export async function exit() {
    await Promise.allSettled([...instances.values()].map(async current => (await current).close()));
    instances.clear();
}
