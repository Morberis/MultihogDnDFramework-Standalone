import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';

// Only Windows DPAPI ciphertext reaches disk. No secret is passed as a command argument.
function protect(mode, input, entropy) {
    const script = [
        '$ErrorActionPreference=\'Stop\'',
        'Add-Type -AssemblyName System.Security',
        '$inputBytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
        '$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser',
        '$entropy=[Convert]::FromBase64String(\'' + entropy + '\')',
        '$outputBytes=[Security.Cryptography.ProtectedData]::' + mode + '($inputBytes,$entropy,$scope)',
        '[Console]::Out.Write([Convert]::ToBase64String($outputBytes))',
    ].join(';');
    return new Promise((resolve, reject) => {
        const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const processHandle = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
            { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 15000 });
        const fail = () => reject(new Error('Windows protected storage is unavailable.'));
        let reply = '';
        processHandle.once('error', fail);
        processHandle.stdin.once('error', fail);
        processHandle.stdout.on('data', bytes => { reply += bytes.toString('ascii'); });
        processHandle.once('close', code => code === 0 && reply ? resolve(Buffer.from(reply, 'base64')) : fail());
        processHandle.stdin.end(input.toString('base64'));
    });
}

export function protectedStore(root) {
    const dir = join(root, 'codex-connect', 'accounts');
    function location(owner, id) {
        const digest = createHash('sha256').update(JSON.stringify([owner, id])).digest();
        return { path: join(dir, digest.toString('hex') + '.dpapi'), entropy: digest.toString('base64') };
    }
    return {
        async load(owner, id) {
            const target = location(owner, id);
            let bytes;
            try { bytes = await readFile(target.path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
            return JSON.parse((await protect('Unprotect', bytes, target.entropy)).toString());
        },
        async save(owner, id, settings) {
            const target = location(owner, id);
            const bytes = await protect('Protect', Buffer.from(JSON.stringify(settings)), target.entropy);
            await mkdir(dir, { recursive: true });
            const temp = join(dir, randomUUID() + '.tmp');
            await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
            await rename(temp, target.path);
        },
    };
}
