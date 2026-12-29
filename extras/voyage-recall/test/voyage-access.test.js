import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlugin } from '../voyage-connector/plugin.mjs';

test('only a matching session or a direct local owner may manage recall', async t => {
    const root = await mkdtemp(join(tmpdir(), 'voyage-access-'));
    const plugin = createPlugin({ request: () => assert.fail('No provider calls expected') });
    t.after(async () => {
        await plugin.exit();
        await rm(root, { recursive: true, force: true });
    });
    const routes = {};
    plugin.init({
        get(route, handler) { routes['GET ' + route] = handler; },
        post(route, handler) { routes['POST ' + route] = handler; },
    });
    const req = { user: { directories: { root }, profile: { handle: 'owner', admin: true, enabled: true } },
        socket: { remoteAddress: '127.0.0.1' }, hostname: 'localhost', headers: {}, body: {},
        is: () => true, get: () => undefined };
    const res = { set() {}, status(code) { this.code = code; return this; }, sendStatus(code) { this.code = code; },
        json() { this.code ??= 200; } };
    const remote = { ...req, socket: { remoteAddress: '192.0.2.25' } };
    for (const denied of [remote, { ...req, headers: { forwarded: 'for=192.0.2.25' } },
        { ...req, hostname: 'example.org' }, { ...req, session: { handle: 'someone-else' } },
        { ...req, user: { directories: { root } } }]) {
        for (const [name, handler] of Object.entries(routes)) {
            res.code = undefined;
            await handler(denied, res);
            assert.equal(res.code, 403, name);
        }
    }
    for (const allowed of [req, { ...remote, session: { handle: 'owner' } }]) {
        res.code = undefined;
        await routes['GET /v1/settings'](allowed, res);
        assert.equal(res.code, 200);
    }
});
