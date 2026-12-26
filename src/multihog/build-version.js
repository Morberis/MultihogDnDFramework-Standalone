import fs from 'node:fs';
import path from 'node:path';

export const BUILD_VERSION_FILENAME = '.multihog-build-version.json';
export const MULTIHOG_VERSION_TAG_RE = /^multihog-v(\d{4})\.([1-9]|1[0-2])\.([1-9]\d*)$/;
export const MULTIHOG_VERSION_RE = /^\d{4}\.(?:[1-9]|1[0-2])\.(?:0|[1-9]\d*)$/;

const SHA_RE = /^[0-9a-f]{40}$/i;

function cleanString(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed || null;
}

export function normalizeVersionString(raw) {
    const cleaned = cleanString(raw);
    if (!cleaned) return null;
    const stripped = cleaned.replace(/^multihog-v/i, '').trim();
    return stripped || null;
}

export function compareMultihogVersions(a, b) {
    const parse = value => {
        const match = String(value || '').trim().match(/^(\d{4})\.(\d+)\.(\d+)$/);
        return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
    };
    const left = parse(a);
    const right = parse(b);
    if (!left && !right) return String(a || '').localeCompare(String(b || ''));
    if (!left) return -1;
    if (!right) return 1;
    for (let i = 0; i < 3; i++) {
        if (left[i] !== right[i]) return left[i] - right[i];
    }
    return 0;
}

function parsePackedRefs(filePath) {
    const refs = new Map();
    if (!fs.existsSync(filePath)) return refs;
    let lastRef = null;
    const content = fs.readFileSync(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.startsWith('^')) {
            const peeled = line.slice(1).trim().toLowerCase();
            if (lastRef && SHA_RE.test(peeled)) {
                refs.set(lastRef, peeled);
            }
            continue;
        }
        const parts = line.split(/\s+/);
        if (parts.length >= 2 && SHA_RE.test(parts[0])) {
            lastRef = parts[1];
            refs.set(lastRef, parts[0].toLowerCase());
        } else {
            lastRef = null;
        }
    }
    return refs;
}

function collectLooseTags(tagsDir, prefix = '', out = new Map()) {
    if (!fs.existsSync(tagsDir)) return out;
    let entries;
    try {
        entries = fs.readdirSync(tagsDir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        const relName = prefix ? `${prefix}/${entry.name}` : entry.name;
        const fullPath = path.join(tagsDir, entry.name);
        if (entry.isDirectory()) {
            collectLooseTags(fullPath, relName, out);
        } else if (entry.isFile()) {
            try {
                const value = fs.readFileSync(fullPath, 'utf8').trim().toLowerCase();
                if (SHA_RE.test(value)) {
                    out.set(`refs/tags/${relName}`, value);
                }
            } catch {
                // Skip unreadable loose tag files.
            }
        }
    }
    return out;
}

function readLooseRef(gitDir, refName) {
    const segments = refName.split('/').filter(Boolean);
    if (!segments.length || segments.some(seg => seg === '.' || seg === '..')) return null;
    const refPath = path.join(gitDir, ...segments);
    try {
        if (!fs.existsSync(refPath)) return null;
        const value = fs.readFileSync(refPath, 'utf8').trim().toLowerCase();
        return SHA_RE.test(value) ? value : null;
    } catch {
        return null;
    }
}

/**
 * Reads HEAD commit, branch, and exact multihog-v* tags directly from .git refs
 * without requiring .git/objects or the git CLI (safe for filtered Docker contexts).
 */
export function readGitMetadataWithoutObjects(repoDir) {
    const empty = { commit: null, gitRevision: null, gitBranch: null, pkgVersion: null };
    if (!repoDir) return empty;
    const gitDir = path.join(repoDir, '.git');
    try {
        if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) return empty;
        const headPath = path.join(gitDir, 'HEAD');
        if (!fs.existsSync(headPath)) return empty;
        const head = fs.readFileSync(headPath, 'utf8').trim();
        const packedRefs = parsePackedRefs(path.join(gitDir, 'packed-refs'));

        let commit = null;
        let gitBranch = null;
        if (head.startsWith('ref:')) {
            const refName = head.slice(4).trim();
            gitBranch = refName.startsWith('refs/heads/') ? refName.slice('refs/heads/'.length) : refName;
            commit = readLooseRef(gitDir, refName) || packedRefs.get(refName) || null;
        } else if (SHA_RE.test(head)) {
            commit = head.toLowerCase();
            gitBranch = 'HEAD';
        }

        if (!commit) return { commit: null, gitRevision: null, gitBranch, pkgVersion: null };

        const gitRevision = commit.slice(0, 9);
        const tagRefs = new Map(packedRefs);
        collectLooseTags(path.join(gitDir, 'refs', 'tags'), '', tagRefs);

        const matchingVersions = [];
        for (const [refName, targetSha] of tagRefs.entries()) {
            if (!refName.startsWith('refs/tags/') || targetSha !== commit) continue;
            const tagName = refName.slice('refs/tags/'.length);
            if (MULTIHOG_VERSION_TAG_RE.test(tagName)) {
                matchingVersions.push(tagName.slice('multihog-v'.length));
            }
        }
        matchingVersions.sort((a, b) => compareMultihogVersions(b, a));
        return {
            commit,
            gitRevision,
            gitBranch,
            pkgVersion: matchingVersions[0] || null,
        };
    } catch {
        return empty;
    }
}

export function buildVersionMetadata({ repoDir, env = process.env, now = new Date() } = {}) {
    const gitMeta = readGitMetadataWithoutObjects(repoDir);
    const buildDate = now instanceof Date && !Number.isNaN(now.getTime())
        ? now.toISOString()
        : new Date().toISOString();
    return {
        pkgVersion: normalizeVersionString(env.MULTIHOG_VERSION) || gitMeta.pkgVersion || null,
        gitRevision: cleanString(env.MULTIHOG_GIT_REV) || gitMeta.gitRevision || null,
        gitBranch: cleanString(env.MULTIHOG_GIT_BRANCH) || gitMeta.gitBranch || null,
        commitDate: cleanString(env.MULTIHOG_COMMIT_DATE) || null,
        buildDate,
    };
}

export function readBuildVersionFile(repoDir) {
    if (!repoDir) return null;
    const filePath = path.join(repoDir, BUILD_VERSION_FILENAME);
    try {
        if (!fs.existsSync(filePath)) return null;
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        return {
            pkgVersion: normalizeVersionString(parsed.pkgVersion),
            gitRevision: cleanString(parsed.gitRevision),
            gitBranch: cleanString(parsed.gitBranch),
            commitDate: cleanString(parsed.commitDate),
            buildDate: cleanString(parsed.buildDate),
        };
    } catch {
        return null;
    }
}

export function formatDisplayVersion({ pkgVersion, gitRevision, buildDate, versionSource } = {}) {
    if (typeof pkgVersion === 'string' && MULTIHOG_VERSION_RE.test(pkgVersion) && versionSource !== 'package') {
        if (versionSource === 'git-reachable' && gitRevision) {
            return `Multihog ${pkgVersion} (${gitRevision})`;
        }
        return `Multihog ${pkgVersion}`;
    }
    if (gitRevision) {
        return `Multihog (${gitRevision})`;
    }
    if (typeof buildDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(buildDate)) {
        return `Multihog (build ${buildDate.slice(0, 10)})`;
    }
    return 'Multihog (unversioned)';
}

export async function resolveMultihogVersion({ baseDir, readLiveGit } = {}) {
    let pkgVersion = null;
    let versionSource = 'unknown';
    let gitRevision = null;
    let gitBranch = null;
    let commitDate = null;
    let buildDate = null;

    if (typeof readLiveGit === 'function' && baseDir && fs.existsSync(path.join(baseDir, '.git'))) {
        try {
            const info = await readLiveGit();
            if (info?.gitRevision) {
                gitRevision = cleanString(info.gitRevision);
                gitBranch = cleanString(info.gitBranch);
                commitDate = cleanString(info.commitDate);
                if (typeof info.exactTag === 'string' && MULTIHOG_VERSION_TAG_RE.test(info.exactTag)) {
                    pkgVersion = info.exactTag.slice('multihog-v'.length);
                    versionSource = 'git-tag';
                } else if (typeof info.reachableTag === 'string' && MULTIHOG_VERSION_TAG_RE.test(info.reachableTag)) {
                    pkgVersion = info.reachableTag.slice('multihog-v'.length);
                    versionSource = 'git-reachable';
                } else {
                    pkgVersion = `git-${gitRevision}`;
                    versionSource = 'git-commit';
                }
            }
        } catch {
            // Fall through to build metadata / object-free ref inspection.
        }
    }

    if (!pkgVersion) {
        const buildInfo = readBuildVersionFile(baseDir);
        const fallbackInfo = buildInfo || readGitMetadataWithoutObjects(baseDir);
        gitRevision = cleanString(fallbackInfo?.gitRevision);
        gitBranch = cleanString(fallbackInfo?.gitBranch);
        commitDate = cleanString(fallbackInfo?.commitDate);
        buildDate = cleanString(fallbackInfo?.buildDate);

        if (fallbackInfo?.pkgVersion) {
            pkgVersion = fallbackInfo.pkgVersion;
            versionSource = 'build-tag';
        } else if (gitRevision) {
            pkgVersion = `git-${gitRevision}`;
            versionSource = 'build-commit';
        } else if (buildDate) {
            pkgVersion = `build-${buildDate.slice(0, 10)}`;
            versionSource = 'build-date';
        }
    }

    if (!pkgVersion) {
        pkgVersion = 'unversioned';
        versionSource = 'unknown';
    }

    const displayVersion = formatDisplayVersion({ pkgVersion, gitRevision, buildDate, versionSource });
    const agent = `Multihog:${pkgVersion}:MultihogAurelius`;
    return { agent, pkgVersion, displayVersion, versionSource, gitRevision, gitBranch, commitDate, buildDate };
}
