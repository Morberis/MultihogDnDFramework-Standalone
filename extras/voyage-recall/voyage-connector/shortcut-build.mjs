import { build } from 'esbuild';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const directory = resolve(process.argv[2]);
const name = 'Voyage', id = 'voyage-recall';
const shortcut = join(directory, 'extensions', id);
await mkdir(shortcut, { recursive: true });

const dependencies = new Set();
async function bundle(entry, outfile, format) {
    const result = await build({ entryPoints: [join(import.meta.dirname, entry)], platform: 'browser', target: 'es2022',
        external: ['/script.js', '/scripts/chat-state-client.js', '/scripts/events.js'],
        jsx: 'automatic', format, bundle: true, metafile: true, minify: true, outfile, define: {
            'process.env.NODE_ENV': '"production"', CONNECTOR_NAME: JSON.stringify(name),
            MANAGE_PATH: JSON.stringify('/api/plugins/' + id + '/manage') } });
    for (const key of Object.keys(result.metafile.inputs)) {
        const dep = key.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//)?.[1];
        if (dep) dependencies.add(dep);
    }
}
await bundle('shortcut.jsx', join(shortcut, 'index.js'), 'esm');
await copyFile(join(import.meta.dirname, 'shortcut.css'), join(shortcut, 'style.css'));
await writeFile(join(shortcut, 'manifest.json'), JSON.stringify({ display_name: name + ' settings', loading_order: 91, js: 'index.js',
    css: 'style.css', author: 'STCS', version: '0.3.0', hooks: { activate: 'init', enable: 'init', disable: 'dispose' } }, null, 2));
const notices = [];
for (const dep of [...dependencies].sort()) {
    const root = join(import.meta.dirname, '../node_modules', dep);
    const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const license = await readFile(join(root, dep.startsWith('redux') ? 'LICENSE.md' : 'LICENSE'), 'utf8');
    notices.push(dep + ' ' + version + '\n' + license);
}
for (const target of [shortcut]) {
    await writeFile(join(target, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n\n'));
    await copyFile(join(import.meta.dirname, '../LICENSE'), join(target, 'LICENSE'));
}
