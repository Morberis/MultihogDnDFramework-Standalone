import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

import {
    installValidatedProvider,
    validatePeerDirectory,
    validateProviderDirectory,
} from './integration/multihog-subscription/provider-install.mjs';
import { isCleanHostSourceStatus } from './integration/multihog-subscription/host-checkout.mjs';

const [provider, stock, output] = process.argv.slice(2);
assert.ok(provider && stock && output,
    'Pass the separately obtained approved provider package root, compatible host checkout and a new local runtime output directory.');

const providerRoot = path.resolve(provider);
const stockRoot = path.resolve(stock);
const outputRoot = path.resolve(output);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', ['-C', stockRoot, ...args], { encoding: 'utf8' }).trim();

const pin = git('rev-parse', 'HEAD');
const tree = git('rev-parse', 'HEAD^{tree}');
const hostStatus = execFileSync('git', ['-C', stockRoot, 'status', '--porcelain=v1', '--untracked-files=all', '-z']);
assert.ok(isCleanHostSourceStatus(hostStatus.toString('utf8')),
    'Use a clean tracked host source checkout. Only installed extensions, local version assemblies and ignored-style data may be untracked.');
const hostPackage = JSON.parse(fs.readFileSync(path.join(stockRoot, 'package.json'), 'utf8'));
const knownTestedHosts = new Set([
    'a3369a2276bad2c71cda9e86589590d3ec9cf130',
    'c508c07a49a81b9360d39b289b5750834d68da38',
]);
const knownHost = knownTestedHosts.has(pin);

assert.ok(!fs.existsSync(outputRoot), 'Choose a new output directory. Existing runtime output is never overwritten.');
const providerRows = validateProviderDirectory(providerRoot).rows;
const peerRoot = path.join(stockRoot, 'node_modules', 'ws');
const peerRows = validatePeerDirectory(peerRoot).rows;
fs.mkdirSync(path.dirname(outputRoot), { recursive: true });
fs.mkdirSync(outputRoot);

function inventory(root) {
    const rows = [];
    const absoluteRoot = path.resolve(root);
    function visit(current, relative = '') {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const absolute = path.join(current, entry.name);
            const name = relative ? relative + '/' + entry.name : entry.name;
            assert.ok(!entry.isSymbolicLink(), 'The assembled runtime cannot contain linked files.');
            if (entry.isDirectory()) visit(absolute, name);
            else if (entry.isFile()) rows.push([name, hash(fs.readFileSync(absolute))]);
            else assert.fail('The assembled runtime contains an unsupported file type.');
        }
    }
    visit(absoluteRoot);
    rows.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return rows;
}

function copy(source, target) {
    const destination = path.join(outputRoot, target);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
}

const integrationFiles = [
    ['STCS-MIT-LICENSE.txt', 'STCS-MIT-LICENSE.txt'],
    ['multihog-subscription/launch.mjs', 'multihog-subscription/launch.mjs'],
    ['multihog-subscription/local-runtime.mjs', 'multihog-subscription/local-runtime.mjs'],
    ['multihog-subscription/provider-install.mjs', 'multihog-subscription/provider-install.mjs'],
    ['multihog-subscription/host-checkout.mjs', 'multihog-subscription/host-checkout.mjs'],
    ['subscription-host/host.mjs', 'subscription-host/host.mjs'],
    ['subscription-host/index.mjs', 'subscription-host/index.mjs'],
    ['subscription-host/subscription-transport.mjs', 'subscription-host/subscription-transport.mjs'],
    ['subscription-host/responses-session.mjs', 'subscription-host/responses-session.mjs'],
    ['subscription-host/full-input-socket.mjs', 'subscription-host/full-input-socket.mjs'],
    ['subscription-host/responses-listener.mjs', 'subscription-host/responses-listener.mjs'],
    ['subscription-host/responses-protocol.mjs', 'subscription-host/responses-protocol.mjs'],
];
for (const [source, target] of integrationFiles) {
    copy(path.join(import.meta.dirname, 'integration', source), target);
}

const installedDependencies = installValidatedProvider({
    providerRoot,
    peerRoot,
    runtimeRoot: outputRoot,
});
assert.equal(installedDependencies.providerFiles, providerRows.length);
assert.equal(installedDependencies.peerFiles, peerRows.length);
assert.deepEqual(inventory(path.join(outputRoot, 'subscription-host', 'vendor', 'chatgpt-subscription')), providerRows);
assert.deepEqual(inventory(path.join(outputRoot, 'subscription-host', 'vendor', 'ws')), peerRows);

const entry = await import(pathToFileURL(path.join(outputRoot, 'subscription-host', 'index.mjs')).href);
assert.equal(typeof entry.startSubscriptionResponsesListener, 'function');
assert.equal(typeof entry.createSubscriptionUserContext, 'function');

const tests = fs.readdirSync(path.join(import.meta.dirname, 'tests'))
    .filter(file => file.endsWith('.test.mjs')).sort().map(file => path.join('tests', file));
assert.ok(tests.length >= 7);
const providerDestination = path.join(outputRoot, 'subscription-host', 'vendor', 'chatgpt-subscription');
const peerDestination = path.join(outputRoot, 'subscription-host', 'vendor', 'ws');
const runner = execFileSync(process.execPath, ['--test', '--test-reporter=spec', ...tests], {
    cwd: import.meta.dirname,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
    env: {
        ...process.env,
        STCS_MULTIHOG_INSTALLED_ROOT: outputRoot,
        STCS_MULTIHOG_VENDOR_ROOT: providerDestination,
        STCS_MULTIHOG_WS_ROOT: peerDestination,
        STCS_MULTIHOG_STOCK_ROOT: stockRoot,
    },
});
const passed = Number(runner.match(/\bpass (\d+)\b/)?.[1]);
assert.ok(passed >= 32, 'Run the source and native host compatibility checks.');
for (const name of ['skipped', 'fail', 'cancelled', 'todo']) {
    assert.match(runner, new RegExp('\\b' + name + ' 0\\b'));
}

const files = inventory(outputRoot);
const receipt = {
    host: { commit: pin, tree, version: hostPackage.version, qualification: knownHost ? 'known-tested' : 'locally-qualified' },
    providerPin: installedDependencies.providerPin,
    providerFiles: installedDependencies.providerFiles,
    peerPin: installedDependencies.peerPin,
    peerFiles: installedDependencies.peerFiles,
    passed,
    tests: tests.map(file => path.basename(file)),
    files,
    inventorySha256: hash(JSON.stringify(files)),
};
fs.writeFileSync(path.join(outputRoot, 'connector-receipt.json'), JSON.stringify(receipt, null, 2), { flag: 'wx' });
console.log('Verified', files.length, 'locally assembled files.', passed,
    'offline checks passed. Host compatibility:', receipt.host.qualification + '.',
    'Runtime inventory SHA-256:', receipt.inventorySha256);
