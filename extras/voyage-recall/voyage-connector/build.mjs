import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const here = import.meta.dirname;
const destination = resolve(process.argv[2] ?? join(here, '../release/voyage-recall'));
const server = await build({
    absWorkingDir: resolve(here, '..'),
    entryPoints: [join(here, 'plugin.mjs')], bundle: true, platform: 'node', target: 'node24',
    format: 'esm', write: false, metafile: true,
});
const unexpected = Object.keys(server.metafile.inputs).filter(file =>
    !/(^|\/)voyage-connector\/(plugin|history|library|batches|search|lorebooks)\.mjs$|(^|\/)src\/service\/voyage(-recall\.js|\/[\w-]+\.mjs)$/.test(file));
if (unexpected.length || server.outputFiles.length !== 1) throw new Error('Unexpected plugin dependencies: ' + unexpected);
const browser = await build({
    absWorkingDir: resolve(here, '..'),
    entryPoints: [join(here, 'ui.jsx')], platform: 'browser', target: 'es2022', jsx: 'automatic', format: 'iife',
    bundle: true, minify: true, write: false, metafile: true, define: { 'process.env.NODE_ENV': '"production"' },
});
const licenses = { react: 'LICENSE', 'react-dom': 'LICENSE', scheduler: 'LICENSE', '@reduxjs/toolkit': 'LICENSE',
    redux: 'LICENSE.md', 'redux-thunk': 'LICENSE.md', immer: 'LICENSE', reselect: 'LICENSE' };
const vendors = new Set();
for (const file of Object.keys(browser.metafile.inputs)) {
    if (file === 'voyage-connector/ui.jsx') continue;
    const name = Object.keys(licenses).find(dep => file.startsWith('node_modules/' + dep + '/'));
    if (!name) throw new Error('Unexpected UI dependency: ' + file);
    vendors.add(name);
}
if (browser.outputFiles.length !== 1) throw new Error('Unexpected workspace build.');
const notices = [];
for (const name of [...vendors].sort()) {
    const vendor = join(here, '../node_modules', name);
    const { version } = JSON.parse(await readFile(join(vendor, 'package.json'), 'utf8'));
    notices.push(name + ' ' + version + '\n' + await readFile(join(vendor, licenses[name]), 'utf8'));
}
const files = {
    'index.mjs': server.outputFiles[0].contents, 'workspace.js': browser.outputFiles[0].contents,
    'manage.html': await readFile(join(here, 'manage.html')), 'workspace.css': await readFile(join(here, 'ui.css')),
    'THIRD-PARTY-NOTICES.txt': notices.join('\n\n'), LICENSE: await readFile(join(here, '../LICENSE')),
    'README.md': await readFile(join(here, 'README.md')), 'API.md': await readFile(join(here, 'API.md')),
};
await mkdir(resolve(destination, '..'), { recursive: true });
await mkdir(destination);
for (const [name, bytes] of Object.entries(files)) {
    await writeFile(join(destination, name), bytes, { flag: 'wx' });
    console.log(createHash('sha256').update(bytes).digest('hex'), name);
}
