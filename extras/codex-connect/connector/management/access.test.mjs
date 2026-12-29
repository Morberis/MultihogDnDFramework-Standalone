import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from './index.mjs';

test('a forwarded control request needs a signed-in MultiHog session', async t => {
    const root = await mkdtemp(join(tmpdir(), 'codex-access-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    let control, calls = 0;
    register({ get() {}, post(route, handler) { control = handler; } },
        async () => ({ async handle() { calls++; return {}; } }));
    const req = { user: { directories: { root }, profile: { handle: 'owner', admin: true, enabled: true } },
        socket: { remoteAddress: '127.0.0.1' }, hostname: 'localhost', headers: {}, body: {},
        is: () => true, get: () => undefined };
    const res = { set() {}, status(code) { this.code = code; return this; }, sendStatus(code) { this.code = code; },
        json() { this.code ??= 200; } };
    const forwarded = { ...req, headers: { 'x-forwarded-for': '192.0.2.25' } };
    for (const denied of [forwarded, { ...req, hostname: 'example.org' },
        { ...req, socket: { remoteAddress: '192.0.2.25' } }, { ...req, session: { handle: 'someone-else' } }]) {
        res.code = undefined;
        await control(denied, res);
        assert.equal(res.code, 403);
    }
    assert.equal(calls, 0);
    for (const allowed of [req, { ...forwarded, session: { handle: 'owner' } }]) {
        res.code = undefined;
        await control(allowed, res);
        assert.equal(res.code, 200);
    }
    assert.equal(calls, 2);
});
