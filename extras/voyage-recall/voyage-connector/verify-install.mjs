import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const packageRoot = resolve(process.argv[2]);
const { id, files } = JSON.parse(await readFile(join(packageRoot, 'manifest.json'), 'utf8'));
assert(!files.some(([p]) => p.includes('/vendor/') || p.includes('accounts.dpapi') || p.includes('secrets.json')));
const testRoot = await mkdtemp(join(tmpdir(), 'TEST-connector-install-'));
const user = join(testRoot, 'data', 'test');
const plugin = join(testRoot, 'plugins', id);
const shortcut = join(user, 'extensions', id);
const install = action => execFileSync(process.execPath, [join(packageRoot, 'install.mjs'), action, testRoot, user],
    { windowsHide: true, encoding: 'utf8', stdio: 'pipe' });
try {
    for (const dir of ['src/multihog', 'src/lorebooks', 'public/scripts/multihog', 'data/test/extensions']) await mkdir(join(testRoot, dir), { recursive: true });
    for (const file of ['src/plugin-loader.js', 'src/multihog/repository.js']) await writeFile(join(testRoot, file), '');
    await writeFile(join(user, 'settings.json'), 'synthetic user preference');
    assert.throws(() => install('check'), /narrator recall interface/);
    await writeFile(join(testRoot, 'src/plugin-loader.js'), 'plugin.provideNarratorRecall');
    for (const name of ['multihog', 'lorebooks']) await writeFile(join(testRoot, 'src', name, 'registry.js'), '');
    await writeFile(join(testRoot, 'public/scripts/multihog/bench-contract.js'), '');
    install('check');
    install('install');
    const original = await readFile(join(plugin, '.connector-install.json'), 'utf8');
    install('install');
    assert.notEqual(await readFile(join(plugin, '.connector-install.json'), 'utf8'), original);
    install('rollback');
    assert.equal(await readFile(join(plugin, '.connector-install.json'), 'utf8'), original);
    assert.equal(await readFile(join(user, 'settings.json'), 'utf8'), 'synthetic user preference');
    await writeFile(join(shortcut, 'custom-local-file.txt'), 'keep me');
    assert.throws(() => install('install'));
    assert.equal(await readFile(join(shortcut, 'custom-local-file.txt'), 'utf8'), 'keep me');
    assert.equal(await readFile(join(plugin, '.connector-install.json'), 'utf8'), original);
    await rename(shortcut, join(testRoot, 'shortcut-away'));
    assert.match(await readFile(join(plugin, 'manage.html'), 'utf8'), /workspace.js/);
    console.log(id, 'install, upgrade, rollback, local change refusal, independent shortcut removal and preserved data passed');
} finally { await rm(testRoot, { recursive: true, force: true }); }
