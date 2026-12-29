import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';

const here = import.meta.dirname;
const dir = resolve(process.argv[2]);
const id = 'voyage-recall';
const version = '0.3.0';
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8', windowsHide: true }).trim();
const pending = execFileSync('git', ['status', '--porcelain', '--', '.'], { cwd: resolve(here, '..'), encoding: 'utf8', windowsHide: true }).trim();
if (pending && !process.argv.includes('--candidate')) throw new Error('Commit the connector before making a release.');
mkdirSync(dir);
const run = (...args) => execFileSync(process.execPath, args, { cwd: resolve(here, '..'), stdio: 'inherit', windowsHide: true });
run(join(here, 'build.mjs'), join(dir, 'plugins', id));
run(join(here, 'shortcut-build.mjs'), dir);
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
