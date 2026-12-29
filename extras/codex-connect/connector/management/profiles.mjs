import { randomUUID } from 'node:crypto';

export const policies = ['prefer-websocket', 'verified-only', 'http'];
const authority = 'api_key_custom';
const globalSettings = repo => repo.getStoredComponent('global', 'current', 'global-config');
const stale = () => fault('Settings changed. Refresh, review your draft and try again.', 409);
export function fault(message, status = 400) {
    return Object.assign(new Error(message), { publicMessage: message, status });
}
function endpoint(connection) {
    const base = new URL(connection.baseUrl);
    if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || !base.port || base.username || base.password) {
        throw fault('Start a verified local connector first.');
    }
    return base.origin + '/v1/responses';
}

function storeLocalKey(secrets, bearer) {
    if (!bearer) throw fault('The local listener needs a key.');
    const keys = secrets.getSecretState()[authority] || [];
    const existing = keys.find(k => secrets.readSecret(authority, k.id) === bearer);
    if (existing) return existing.id;
    // Native writeSecret activates every new key, even for an unrelated connection.
    // Use the native atomic store. An explicitly referenced local key must stay inactive.
    if (typeof secrets._readSecretsFile !== 'function' || typeof secrets._writeSecretsFile !== 'function') {
        throw fault('This host cannot safely save a named credential. Check connector compatibility.', 503);
    }
    const before = secrets.readSecret(authority);
    const all = secrets._readSecretsFile();
    const current = all[authority] ?? [];
    if (!Array.isArray(current)) throw fault('Migrate the native secret store before saving.', 503);
    const id = randomUUID();
    // When an active key is deleted, the host selects the first remaining key.
    // Place an empty fallback before the first listener so deletion cannot select it.
    const fallback = 'Codex · empty Custom fallback (keep)';
    if (!current.some(item => item.label === fallback && item.value === '')) {
        current.push({ id: randomUUID(), label: fallback, value: '', active: false });
    }
    all[authority] = [...current, { id, value: bearer, label: 'Codex · local listener (profile only)', active: false }];
    secrets._writeSecretsFile(all);
    if (secrets.readSecret(authority, id) !== bearer || secrets.readSecret(authority) !== before) {
        throw fault('Check local credential storage. The profile was not written.', 503);
    }
    return id;
}

function matches(row, record, secrets, connection) {
    const ref = row?.secretRefs?.apiKey;
    return row?.provider === 'custom' && row.config.apiFormat === 'responses' && row.config.endpoint === endpoint(connection)
        && row.config.model === record.model && (row.config.reasoning?.effort || '') === record.effort
        && (row.config.headers?.['X-STCS-Transport'] || '') === record.override
        && row.revision === record.revision && ref?.key === authority && ref.id
        && secrets.readSecret(authority, ref.id) === connection.bearerToken;
}

export function inspectProfiles({ repo, secrets, roles }, connection, records) {
    const current = globalSettings(repo);
    const indexed = new Map(repo.listGenerationProfiles().map(row => [row.id, row]));
    const profiles = records.filter(p => p.accountId === connection.accountId).map(p => {
        const row = indexed.get(p.id);
        return { ...p, revision: row?.revision ?? 0, changed: !matches(row, p, secrets, connection), missing: !row };
    });
    return { profiles, globalRevision: current.revision, roles: roles.map(({ key, label, settingsKeys: fields }) => {
        const profileId = current.value[fields.connectionSource] === 'profile' ? current.value[fields.connectionProfileId] : null;
        return { key, label, profileId, current: indexed.get(profileId)?.name || (profileId ? 'Missing profile' : 'Default') };
    }) };
}

export function planProfile({ repo }, connection, models, input, records = []) {
    const name = String(input.name || '').trim();
    const { id, model, effort = '', override = '', revision } = input;
    const advertised = models.find(m => m.id === model);
    if (!name || name.length > 120 || !advertised || (effort && !advertised.supported_reasoning_efforts?.includes(effort))
        || (override && !policies.includes(override))) throw fault('Choose a name, available model, supported reasoning level and transport.');
    if (id && (!records.some(row => row.id === id && row.accountId === connection.accountId)
        || (repo.listGenerationProfiles().find(row => row.id === id)?.revision ?? 0) !== revision)) throw stale();
    if (!id && revision !== 0) throw stale();
    return { accountId: connection.accountId, id: id || randomUUID(), name, model, effort, override, revision: revision + 1 };
}

export function saveProfile(native, connection, models, input, records = []) {
    const intended = planProfile(native, connection, models, input, records);
    const { repo, secrets } = native;
    const { id, name, model, effort, override } = intended;
    const revision = input.revision;
    const config = { endpoint: endpoint(connection), apiFormat: 'responses', model };
    if (effort) config.reasoning = { effort };
    if (override) config.headers = { 'X-STCS-Transport': override };
    const secretRefs = { apiKey: { key: authority, id: storeLocalKey(secrets, connection.bearerToken) } };
    const saved = repo.saveGenerationProfile({ id, name, provider: 'custom', config, secretRefs,
        expectedRevision: revision, mutationId: randomUUID() });
    const record = { accountId: connection.accountId, id: saved.id, name, model, effort, override, revision: saved.revision };
    if (saved.id !== id || saved.revision !== intended.revision || !matches(repo.listGenerationProfiles().find(r => r.id === saved.id), record, secrets, connection)) throw stale();
    return record;
}

export function assignRoles(native, connection, records, input) {
    const view = inspectProfiles(native, connection, records);
    if (!view.profiles.some(p => p.id === input.id && !p.changed && p.revision === input.revision)
        || view.globalRevision !== input.globalRevision) throw stale();
    if (!Array.isArray(input.roles) || !input.roles.length || new Set(input.roles).size !== input.roles.length) {
        throw fault('Select the roles you want to change.');
    }
    const operations = input.roles.flatMap(key => {
        const fields = native.roles.find(r => r.key === key)?.settingsKeys;
        if (!fields) throw fault('This role is unavailable.');
        return [{ type: 'set', path: fields.connectionSource, value: 'profile' },
            { type: 'set', path: fields.connectionProfileId, value: input.id }];
    });
    native.repo.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: input.globalRevision,
        mutationId: randomUUID(), operations });
    const after = inspectProfiles(native, connection, records);
    if (!input.roles.every(key => after.roles.find(r => r.key === key)?.profileId === input.id)) throw stale();
}
