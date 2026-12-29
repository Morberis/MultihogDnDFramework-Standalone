import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';

const [action, hostInput, userInput, providerInput] = process.argv.slice(2);
assert(['install', 'check', 'rollback'].includes(action) && hostInput,
    'Usage: node install.mjs check|install|rollback <MultiHog root> [absolute user directory or -] [Codex provider directory]');
const base = import.meta.dirname;
const manifest = JSON.parse(readFileSync(join(base, 'manifest.json'), 'utf8'));
const { id, version } = manifest;
assert(['codex-connect', 'voyage-recall'].includes(id));
const host = realpathSync(hostInput);
assert(existsSync(join(host, 'src', 'plugin-loader.js')) && existsSync(join(host, 'src', 'multihog', 'repository.js')),
    'Choose the MultiHog server directory.');
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
function inventory(dir, prefix = '') {
    const result = [];
    for (const name of readdirSync(dir).sort()) {
        const file = join(dir, name);
        const stat = lstatSync(file);
        assert(!stat.isSymbolicLink(), 'Do not install linked files.');
        if (stat.isDirectory()) result.push(...inventory(file, prefix + name + '/'));
        else { assert(stat.isFile());result.push([prefix + name, hash(file)]); }
    }
    return result;
}
const files = inventory(base).filter(([name]) => name !== 'manifest.json');
assert.deepEqual(files, manifest.files, 'The package is incomplete or changed. Extract a fresh copy.');
const targets = [{ type: 'plugins', dir: join(host, 'plugins'), parent: host }];
if (userInput && userInput !== '-') {
    const root = realpathSync(userInput);
    assert(root !== host && existsSync(join(root, 'extensions')), 'Select an existing MultiHog user directory with an extensions folder.');
    targets.push({ type: 'extensions', dir: join(root, 'extensions'), parent: root });
}
const marker = '.connector-install.json';
function inspect(dir) {
    assert(lstatSync(dir).isDirectory() && !lstatSync(dir).isSymbolicLink(), 'A managed directory cannot be a link.');
    assert(existsSync(join(dir, marker)), 'Existing installation is not managed here. Preserve it outside the loader before installing.');
    const receipt = JSON.parse(readFileSync(join(dir, marker), 'utf8'));
    assert.equal(receipt.id, id);
    assert.deepEqual(inventory(dir).filter(([name]) => name !== marker), receipt.files, 'Installed files changed. Preserve and review them before updating.');
    return receipt;
}
for (const target of targets) {
    const { dir, parent, type } = target;
    if (existsSync(dir)) assert.equal(realpathSync(dir), dir, 'Choose the physical installation root.');
    target.path = join(dir, id);
    target.backups = join(parent, '.connector-versions', id);
    for (const checked of [dirname(target.backups), target.backups]) if (existsSync(checked)) assert.equal(realpathSync(checked), checked);
    if (existsSync(target.path)) target.existing = inspect(target.path);
    if (action === 'rollback') {
        assert(target.existing?.previous && /^[0-9a-f-]{36}$/.test(target.existing.previous), 'No earlier managed installation was recorded.');
        target.staged = join(target.backups, target.existing.previous);
        inspect(target.staged);
    }
    console.log(type, target.existing?.version || 'new installation', '→', action === 'rollback' ? 'previous' : version);
}
if (action === 'check') {
    console.log('Package verified. Stop the server before installation. Account and save data are not included.');
    process.exit(0);
}
for (const target of targets) {
    const { dir, type, backups, existing } = target;
    mkdirSync(dir, { recursive: true });
    mkdirSync(backups, { recursive: true });
    target.previous = existing ? randomUUID() : null;
    if (action === 'rollback') continue;
    target.staged = join(backups, randomUUID());
    cpSync(join(base, type, id), target.staged, { recursive: true, force: false, errorOnExist: true });
    if (id === 'codex-connect' && type === 'plugins') {
        if (providerInput && providerInput !== '-') {
            execFileSync(process.execPath, [join(base, 'adapter', 'assemble.mjs'), resolve(providerInput), host, join(target.staged, 'runtime')],
                { stdio: 'inherit', windowsHide: true });
        } else {
            assert(!existing || !existsSync(join(target.path, 'runtime')), 'Include the approved provider to upgrade a working listener.');
            console.log('No provider supplied. Only account setup guidance and the management workspace will be available.');
        }
    }
    const receipt = { id, version, previous: target.previous, files: inventory(target.staged) };
    writeFileSync(join(target.staged, marker), JSON.stringify(receipt), { flag: 'wx' });
    inspect(target.staged);
}
const changes = [];
try {
    for (const target of targets) {
        const { path, previous, backups, staged } = target;
        if (previous) {
            const saved = join(backups, previous);
            inspect(path);
            renameSync(path, saved);
            changes.unshift(() => renameSync(saved, path));
        }
        renameSync(staged, path);
        changes.unshift(() => renameSync(path, staged));
        inspect(path);
    }
} catch (error) {
    for (const restore of changes) restore();
    throw error;
}
console.log('Verified', id, 'files. Restart MultiHog, then open /api/plugins/' + id + '/manage.');
