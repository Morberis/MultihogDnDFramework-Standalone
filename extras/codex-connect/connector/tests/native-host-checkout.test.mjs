import assert from 'node:assert/strict';
import test from 'node:test';

import {
    isCleanHostSourceStatus,
    parseHostStatusEntries,
} from '../integration/multihog-subscription/host-checkout.mjs';

test('host gate allows only local extension/version/data artifacts outside the pinned host source', () => {
    const status = [
        '?? plugins/codex-connect/index.mjs',
        '?? plugins/voyage-recall/index.mjs',
        '?? .connector-versions/codex-connect/TEST-build/runtime/index.mjs',
        '?? .connector-versions/voyage-recall/TEST-build/runtime/index.mjs',
        '?? data/default-user/settings.json',
    ].join('\0') + '\0';
    assert.equal(isCleanHostSourceStatus(status), true);
    assert.deepEqual(parseHostStatusEntries(status).map(entry => entry.path), [
        'plugins/codex-connect/index.mjs',
        'plugins/voyage-recall/index.mjs',
        '.connector-versions/codex-connect/TEST-build/runtime/index.mjs',
        '.connector-versions/voyage-recall/TEST-build/runtime/index.mjs',
        'data/default-user/settings.json',
    ]);
});

test('host gate rejects modified, staged, and unknown untracked source paths', () => {
    for (const status of [
        ' M src/multihog/provider-dispatch.js\0',
        'A  src/multihog/provider-dispatch.js\0',
        '?? src/unreviewed-host-change.js\0',
        '?? release/TEST_untracked-output\0',
    ]) {
        assert.equal(isCleanHostSourceStatus(status), false);
    }
});
