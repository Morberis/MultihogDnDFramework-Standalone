const LOCAL_ARTIFACT_ROOTS = Object.freeze([
    'plugins/',
    '.connector-versions/',
    'data/',
]);

export function parseHostStatusEntries(porcelain) {
    if (typeof porcelain !== 'string') throw new TypeError('Git status output must be a string.');
    return porcelain.split('\0').filter(Boolean).map(row => {
        const code = row.slice(0, 2);
        const name = row.slice(3).replaceAll('\\', '/');
        return Object.freeze({ code, path: name });
    });
}

function isAllowedLocalArtifact(entry) {
    return entry.code === '??' && LOCAL_ARTIFACT_ROOTS.some(root => entry.path.startsWith(root));
}

/** Tracked host source must be clean. Untracked runtime installs and data are local artifacts. */
export function isCleanHostSourceStatus(porcelain) {
    return parseHostStatusEntries(porcelain).every(isAllowedLocalArtifact);
}
