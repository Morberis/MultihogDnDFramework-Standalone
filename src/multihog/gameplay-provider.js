import { MultihogStateError } from './errors.js';

// Resolve per repository. A browser request can neither select nor supply a plugin.
const readers = new WeakMap();
const contract = Object.freeze({
    prompt: ['project'],
    ruling: ['prepare'],
    npcScene: ['plan', 'open'],
    lore: ['describe', 'prepare'],
    map: ['prepare'],
});

/** Clone just the caller's allowlisted data. Never pass a live repository or profile. */
export function publicFacts(value) {
    const seen = new WeakSet();
    function freeze(item) {
        if (item && typeof item === 'object' && !seen.has(item)) {
            seen.add(item);
            for (const child of Object.values(item)) freeze(child);
            Object.freeze(item);
        }
        return item;
    }
    return freeze(structuredClone(value));
}

export function gameplayProvider(pluginId, api, packageDigest) {
    if (!api || api.version !== 1 || typeof api.revision !== 'string' || !api.revision.trim()
        || api.revision.length > 128 || !/^[a-f0-9]{64}$/.test(packageDigest || '')) return null;
    const groups = Object.keys(api.groups || {}).sort();
    if (!groups.length || groups.some(group => !Object.hasOwn(contract, group)
        || contract[group].some(name => typeof api.groups[group]?.[name] !== 'function'))) return null;
    const pin = publicFacts({ pluginId, apiMajor: 1, implementationRevision: api.revision, packageDigest, groups });
    const hooks = Object.fromEntries(groups.map(group => [group, Object.freeze(Object.fromEntries(
        contract[group].map(name => [name, api.groups[group][name]])))]));
    return Object.freeze({ pin, hooks: Object.freeze(hooks) });
}

export function attachGameplay(repository, chats, resolver) {
    for (const instance of [repository, chats]) {
        if (!instance) continue;
        if (typeof resolver === 'function') readers.set(instance, resolver);
        else readers.delete(instance);
    }
}

export function captureGameplay(chats) {
    const provider = readers.get(chats)?.();
    return provider ? { gameplay: provider.pin } : {};
}

export function gameplayGroup(repository, run, group) {
    const pin = run?.promptSnapshot?.gameplay;
    if (!pin?.groups?.includes(group)) return null;
    const provider = readers.get(repository)?.(pin);
    const current = provider?.pin;
    if (!current || current.pluginId !== pin.pluginId || current.apiMajor !== pin.apiMajor
        || current.implementationRevision !== pin.implementationRevision || current.packageDigest !== pin.packageDigest
        || JSON.stringify(current.groups) !== JSON.stringify(pin.groups)) {
        throw new MultihogStateError('This turn requires its original gameplay plugin. Restore the matching version and retry the affected job.',
            'GAMEPLAY_PROVIDER_UNAVAILABLE', 409);
    }
    return provider.hooks[group];
}

/** Check the queued implementation before any dependent model request. */
export function assertGameplayAvailable(repository, run, groups) {
    const relevant = run?.promptSnapshot?.gameplay?.groups?.find(group => groups.includes(group));
    if (relevant) gameplayGroup(repository, run, relevant);
}
