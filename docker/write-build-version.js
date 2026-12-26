import fs from 'node:fs';
import path from 'node:path';
import {
    BUILD_VERSION_FILENAME,
    buildVersionMetadata,
    formatDisplayVersion,
} from '../src/multihog/build-version.js';

const repoDir = process.cwd();
const metadata = buildVersionMetadata({ repoDir, env: process.env, now: new Date() });
const outputPath = path.join(repoDir, BUILD_VERSION_FILENAME);
fs.writeFileSync(outputPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');

const versionSource = metadata.pkgVersion
    ? 'build-tag'
    : metadata.gitRevision
        ? 'build-commit'
        : metadata.buildDate
            ? 'build-date'
            : 'unknown';
const display = formatDisplayVersion({ ...metadata, versionSource });
console.log(`Captured build version: ${display}`);
