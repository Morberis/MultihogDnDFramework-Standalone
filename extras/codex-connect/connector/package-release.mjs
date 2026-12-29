import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, realpathSync, mkdirSync, readFileSync, readdirSync, writeFileSync, lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const here = import.meta.dirname;
const dir = resolve(process.argv[2]);
const id = 'codex-connect';
const version = '0.2.0';
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8', windowsHide: true }).trim();
const pending = execFileSync('git', ['status', '--porcelain', '--', '.'], { cwd: resolve(here, '..'), encoding: 'utf8', windowsHide: true }).trim();
if (pending && !process.argv.includes('--candidate')) throw new Error('Commit the connector before making a release.');
mkdirSync(dir);
const run = (...args) => execFileSync(process.execPath, args, { cwd: resolve(here, '..'), stdio: 'inherit', windowsHide: true });
run(join(here, 'management/build.mjs'), dir);
const adapter = join(dir, 'adapter');
mkdirSync(adapter);
// Include only the adapter's tracked source files, never local runtime artifacts.
const members = execFileSync('git', ['ls-files', '-z', '--', 'assemble.mjs', 'PROTOCOL.md', 'integration', 'tests'],
    { cwd: here, encoding: 'utf8', windowsHide: true }).split('\0').filter(Boolean);
for (const name of members) {
    const source = join(here, name);
    const expected = /^(?:assemble\.mjs|PROTOCOL\.md|integration\/(?:STCS-MIT-LICENSE\.txt|(?:multihog-subscription|subscription-host)\/[\w-]+\.mjs)|tests\/[\w-]+\.test\.mjs)$/;
    if (!expected.test(name) || !lstatSync(source).isFile() || realpathSync(source) !== join(realpathSync(here), name)) {
        throw new Error('Unexpected connector member ' + name);
    }
    const target = join(adapter, name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
}
mkdirSync(join(adapter, 'management'));
for (const name of ['controller.mjs', 'profiles.mjs', 'protected-store.mjs']) copyFileSync(join(here, 'management', name), join(adapter, 'management', name));
for (const name of ['README.md', 'install.mjs']) copyFileSync(join(here, name), join(dir, name));
copyFileSync(join(here, '../LICENSE'), join(dir, 'LICENSE'));
function inventory(folder, prefix = '') {
    const rows = [];
    for (const name of readdirSync(folder).sort()) {
        const file = join(folder, name);
        const stat = lstatSync(file);
        if (stat.isSymbolicLink() || /^(vendor|\.env|\.git|node_modules|settings\.json|secrets\.json)$/i.test(name)) throw Error('Unexpected release member ' + name);
        if (stat.isDirectory()) rows.push(...inventory(file, prefix + name + '/'));
        else rows.push([prefix + name, createHash('sha256').update(readFileSync(file)).digest('hex')]);
    }
    return rows;
}
const files = inventory(dir);
writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ id, version, revision, workingTree: !!pending, files }, null, 2) + '\n');
console.log(id, version, revision, files.length, 'members');
