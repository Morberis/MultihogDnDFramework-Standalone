import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from '@jest/globals';
import {
    BUILD_VERSION_FILENAME,
    buildVersionMetadata,
    compareMultihogVersions,
    formatDisplayVersion,
    readBuildVersionFile,
    readGitMetadataWithoutObjects,
    resolveMultihogVersion,
} from '../src/multihog/build-version.js';
import { getVersion } from '../src/util.js';

const tempDirs = [];

function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-build-version-'));
    tempDirs.push(dir);
    return dir;
}

function writeFile(root, relPath, content) {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
}

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('compareMultihogVersions', () => {
    test('compares YYYY.M.N versions numerically', () => {
        expect(compareMultihogVersions('2026.12.260', '2026.12.30')).toBeGreaterThan(0);
        expect(compareMultihogVersions('2026.12.30', '2026.12.260')).toBeLessThan(0);
        expect(compareMultihogVersions('2026.12.260', '2026.12.260')).toBe(0);
        expect(compareMultihogVersions('2027.1.1', '2026.12.999')).toBeGreaterThan(0);
    });
});

describe('readGitMetadataWithoutObjects', () => {
    test('resolves loose branch ref and highest matching exact loose tag without .git/objects', () => {
        const repo = makeTempDir();
        const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
        writeFile(repo, '.git/HEAD', 'ref: refs/heads/main\n');
        writeFile(repo, '.git/refs/heads/main', `${sha}\n`);
        writeFile(repo, '.git/refs/tags/multihog-v2026.12.30', `${sha}\n`);
        writeFile(repo, '.git/refs/tags/multihog-v2026.12.260', `${sha}\n`);
        writeFile(repo, '.git/refs/tags/unrelated-tag', `${sha}\n`);

        expect(readGitMetadataWithoutObjects(repo)).toEqual({
            commit: sha,
            gitRevision: 'a1b2c3d4e',
            gitBranch: 'main',
            pkgVersion: '2026.12.260',
        });
    });

    test('resolves packed branch ref and peeled annotated tag', () => {
        const repo = makeTempDir();
        const tagObj = '1111111111111111111111111111111111111111';
        const commitSha = '2222222222222222222222222222222222222222';
        writeFile(repo, '.git/HEAD', 'ref: refs/heads/release\n');
        writeFile(repo, '.git/packed-refs', [
            '# pack-refs with: peeled fully-peeled sorted',
            `${commitSha} refs/heads/release`,
            `${tagObj} refs/tags/multihog-v2026.12.255`,
            `^${commitSha}`,
            '',
        ].join('\n'));

        expect(readGitMetadataWithoutObjects(repo)).toEqual({
            commit: commitSha,
            gitRevision: '222222222',
            gitBranch: 'release',
            pkgVersion: '2026.12.255',
        });
    });

    test('handles detached HEAD without matching tags', () => {
        const repo = makeTempDir();
        const commitSha = '3333333333333333333333333333333333333333';
        writeFile(repo, '.git/HEAD', `${commitSha}\n`);

        expect(readGitMetadataWithoutObjects(repo)).toEqual({
            commit: commitSha,
            gitRevision: '333333333',
            gitBranch: 'HEAD',
            pkgVersion: null,
        });
    });

    test('returns empty metadata when .git is missing or is a worktree file', () => {
        const missing = makeTempDir();
        expect(readGitMetadataWithoutObjects(missing)).toEqual({
            commit: null,
            gitRevision: null,
            gitBranch: null,
            pkgVersion: null,
        });

        const worktree = makeTempDir();
        writeFile(worktree, '.git', 'gitdir: ../some-repo/.git/worktrees/wt\n');
        expect(readGitMetadataWithoutObjects(worktree)).toEqual({
            commit: null,
            gitRevision: null,
            gitBranch: null,
            pkgVersion: null,
        });
    });
});

describe('buildVersionMetadata and readBuildVersionFile', () => {
    test('env overrides take precedence, strip multihog-v, and round-trip through JSON', () => {
        const repo = makeTempDir();
        const sha = '4444444444444444444444444444444444444444';
        writeFile(repo, '.git/HEAD', 'ref: refs/heads/main\n');
        writeFile(repo, '.git/refs/heads/main', `${sha}\n`);
        writeFile(repo, '.git/refs/tags/multihog-v2026.12.100', `${sha}\n`);

        const now = new Date('2026-12-26T15:00:00.000Z');
        const meta = buildVersionMetadata({
            repoDir: repo,
            env: {
                MULTIHOG_VERSION: 'multihog-v2026.12.261',
                MULTIHOG_GIT_REV: 'deadbeef0',
                MULTIHOG_GIT_BRANCH: 'custom',
                MULTIHOG_COMMIT_DATE: '2026-12-26 17:00:00 +0200',
            },
            now,
        });

        expect(meta).toEqual({
            pkgVersion: '2026.12.261',
            gitRevision: 'deadbeef0',
            gitBranch: 'custom',
            commitDate: '2026-12-26 17:00:00 +0200',
            buildDate: '2026-12-26T15:00:00.000Z',
        });

        writeFile(repo, BUILD_VERSION_FILENAME, JSON.stringify(meta));
        expect(readBuildVersionFile(repo)).toEqual(meta);
    });
});

describe('resolveMultihogVersion', () => {
    test('resolves live git exact tag', async () => {
        const repo = makeTempDir();
        writeFile(repo, '.git/HEAD', 'ref: refs/heads/main\n');
        const result = await resolveMultihogVersion({
            baseDir: repo,
            readLiveGit: async () => ({
                commit: '5555555555555555555555555555555555555555',
                gitRevision: '555555555',
                gitBranch: 'main',
                commitDate: '2026-12-26 17:00:00 +0200',
                exactTag: 'multihog-v2026.12.260',
                reachableTag: 'multihog-v2026.12.259',
            }),
        });
        expect(result).toMatchObject({
            pkgVersion: '2026.12.260',
            displayVersion: 'Multihog 2026.12.260',
            versionSource: 'git-tag',
            gitRevision: '555555555',
            agent: 'Multihog:2026.12.260:MultihogAurelius',
        });
    });

    test('includes short commit when live git is ahead of nearest reachable tag', async () => {
        const repo = makeTempDir();
        writeFile(repo, '.git/HEAD', 'ref: refs/heads/main\n');
        const result = await resolveMultihogVersion({
            baseDir: repo,
            readLiveGit: async () => ({
                commit: '6666666666666666666666666666666666666666',
                gitRevision: 'abc123456',
                gitBranch: 'main',
                commitDate: '2026-12-26 17:00:00 +0200',
                exactTag: null,
                reachableTag: 'multihog-v2026.12.260',
            }),
        });
        expect(result).toMatchObject({
            pkgVersion: '2026.12.260',
            displayVersion: 'Multihog 2026.12.260 (abc123456)',
            versionSource: 'git-reachable',
            gitRevision: 'abc123456',
        });
    });

    test('reports commit hash for untagged shallow clone instead of frozen package.json version', async () => {
        const repo = makeTempDir();
        writeFile(repo, '.git/HEAD', 'ref: refs/heads/main\n');
        const result = await resolveMultihogVersion({
            baseDir: repo,
            readLiveGit: async () => ({
                commit: '7777777777777777777777777777777777777777',
                gitRevision: 'abc123456',
                gitBranch: 'main',
                commitDate: '2026-12-26 17:00:00 +0200',
                exactTag: null,
                reachableTag: null,
            }),
        });
        expect(result).toMatchObject({
            pkgVersion: 'git-abc123456',
            displayVersion: 'Multihog (abc123456)',
            versionSource: 'git-commit',
            gitRevision: 'abc123456',
        });
        expect(result.pkgVersion).not.toBe('2026.12.18');
    });

    test('reads baked .multihog-build-version.json in Docker (exact tag, untagged commit, and tarball build date)', async () => {
        const tagged = makeTempDir();
        writeFile(tagged, BUILD_VERSION_FILENAME, JSON.stringify({
            pkgVersion: '2026.12.260',
            gitRevision: 'abc123456',
            gitBranch: 'main',
            commitDate: null,
            buildDate: '2026-12-26T15:00:00.000Z',
        }));
        expect(await resolveMultihogVersion({ baseDir: tagged })).toMatchObject({
            pkgVersion: '2026.12.260',
            displayVersion: 'Multihog 2026.12.260',
            versionSource: 'build-tag',
            gitRevision: 'abc123456',
        });

        const untagged = makeTempDir();
        writeFile(untagged, BUILD_VERSION_FILENAME, JSON.stringify({
            pkgVersion: null,
            gitRevision: 'abc123456',
            gitBranch: 'main',
            commitDate: null,
            buildDate: '2026-12-26T15:00:00.000Z',
        }));
        expect(await resolveMultihogVersion({ baseDir: untagged })).toMatchObject({
            pkgVersion: 'git-abc123456',
            displayVersion: 'Multihog (abc123456)',
            versionSource: 'build-commit',
        });

        const tarball = makeTempDir();
        writeFile(tarball, BUILD_VERSION_FILENAME, JSON.stringify({
            pkgVersion: null,
            gitRevision: null,
            gitBranch: null,
            commitDate: null,
            buildDate: '2026-12-26T15:00:00.000Z',
        }));
        expect(await resolveMultihogVersion({ baseDir: tarball })).toMatchObject({
            pkgVersion: 'build-2026-12-26',
            displayVersion: 'Multihog (build 2026-12-26)',
            versionSource: 'build-date',
        });
    });

    test('reports unversioned for ZIP download with no .git and no build version file', async () => {
        const zipDir = makeTempDir();
        const result = await resolveMultihogVersion({ baseDir: zipDir });
        expect(result).toMatchObject({
            pkgVersion: 'unversioned',
            displayVersion: 'Multihog (unversioned)',
            versionSource: 'unknown',
            gitRevision: null,
        });
        expect(result.pkgVersion).not.toBe('2026.12.18');
        expect(formatDisplayVersion({ pkgVersion: '2026.12.18', versionSource: 'package' })).toBe('Multihog (unversioned)');
    });
});

describe('getVersion smoke test', () => {
    test('resolves a real version/revision from the live repository', async () => {
        const version = await getVersion();
        expect(version.pkgVersion).not.toBe('2026.12.18');
        expect(version.pkgVersion).not.toBe('unversioned');
        expect(version.gitRevision).toBeTruthy();
        expect(version.displayVersion).toMatch(/^Multihog /);
        expect(version.agent).toBe(`Multihog:${version.pkgVersion}:MultihogAurelius`);
    });
});
