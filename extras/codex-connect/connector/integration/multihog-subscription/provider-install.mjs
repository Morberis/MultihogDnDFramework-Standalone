import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const PROVIDER_INVENTORY_SHA256 = '6dfabc14d6b6b7c913512f7dd33c07d251a6c252ee1fad21ddc222903a0cc45a';
export const WS_INVENTORY_SHA256 = '8603e49bbc56554912d544bc637d17edf14e8198bc6e057fcfa5b722909c2728';
export const LOCAL_RUNTIME_PREREQUISITE_MESSAGE = 'Local subscription sign-in and serving are unavailable. Obtain the approved ChatGPT subscription provider package and install it into the local runtime. Native MultiHog profile setup remains available.';

const sha256 = value => createHash('sha256').update(value).digest('hex');

function directoryInventory(directory) {
    const root = path.resolve(directory);
    const rootStat = fs.lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        throw new Error('The authorized provider directory must be a real directory.');
    }
    const rows = [];
    function visit(current, relative = '') {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const entryPath = path.join(current, entry.name);
            const name = relative ? relative + '/' + entry.name : entry.name;
            if (entry.isSymbolicLink()) throw new Error('The authorized provider directory cannot contain symbolic links.');
            if (entry.isDirectory()) visit(entryPath, name);
            else if (entry.isFile()) rows.push([name, sha256(fs.readFileSync(entryPath))]);
            else throw new Error('The authorized provider directory contains an unsupported file type.');
        }
    }
    visit(root);
    rows.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    if (!rows.length) throw new Error('The authorized provider directory is empty.');
    return rows;
}

function verifyDirectory(directory, expectedDigest, description, expectedFiles) {
    let rows;
    try {
        rows = directoryInventory(directory);
    } catch {
        throw new Error(description + ' is unavailable or invalid. Select the separately obtained approved package directory.');
    }
    const digest = sha256(JSON.stringify(rows));
    if (rows.length !== expectedFiles || digest !== expectedDigest) {
        throw new Error(description + ' does not match the approved file inventory. Nothing was loaded or installed.');
    }
    return Object.freeze({ rows: Object.freeze(rows), digest });
}

export function validateProviderDirectory(providerRoot) {
    return verifyDirectory(providerRoot, PROVIDER_INVENTORY_SHA256,
        'The separately obtained ChatGPT subscription provider', 104);
}

export function validatePeerDirectory(peerRoot) {
    return verifyDirectory(peerRoot, WS_INVENTORY_SHA256,
        'The WebSocket dependency', 19);
}

function copyInventory(sourceRoot, rows, destinationRoot) {
    for (const [name] of rows) {
        const source = path.join(sourceRoot, ...name.split('/'));
        const target = path.join(destinationRoot, ...name.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    }
}

/** Copy only previously verified inputs into a fresh, local-only assembly. */
export function installValidatedProvider({ providerRoot, peerRoot, runtimeRoot }) {
    if (typeof runtimeRoot !== 'string' || runtimeRoot.length === 0) {
        throw new TypeError('A new local runtime directory is required.');
    }
    const provider = validateProviderDirectory(providerRoot);
    const peer = validatePeerDirectory(peerRoot);
    const providerDestination = path.join(runtimeRoot, 'subscription-host', 'vendor', 'chatgpt-subscription');
    const peerDestination = path.join(runtimeRoot, 'subscription-host', 'vendor', 'ws');
    fs.mkdirSync(providerDestination, { recursive: true });
    fs.mkdirSync(peerDestination, { recursive: true });
    copyInventory(providerRoot, provider.rows, providerDestination);
    copyInventory(peerRoot, peer.rows, peerDestination);
    const installedProvider = validateProviderDirectory(providerDestination);
    const installedPeer = validatePeerDirectory(peerDestination);
    return Object.freeze({
        providerPin: installedProvider.digest,
        providerFiles: installedProvider.rows.length,
        peerPin: installedPeer.digest,
        peerFiles: installedPeer.rows.length,
    });
}
