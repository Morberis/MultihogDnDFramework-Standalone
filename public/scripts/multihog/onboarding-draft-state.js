const STORAGE_KEY = 'multihog_onboarding_drafts_v1';
const VALID_SECTIONS = Object.freeze(['adventureWizard', 'quickStart', 'otherWays', 'characterCreator']);
const MAX_STRING_LENGTH = 8000;

function sanitizeValue(value) {
    if (typeof value === 'string') return value.length > MAX_STRING_LENGTH ? value.slice(0, MAX_STRING_LENGTH) : value;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    return undefined;
}

function sanitizeSection(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const out = {};
    for (const [key, value] of Object.entries(input)) {
        const clean = sanitizeValue(value);
        if (clean !== undefined) out[key] = clean;
    }
    return Object.keys(out).length ? out : null;
}

/**
 * Browser-local UI draft store for unsaved onboarding inputs across page reloads (F5).
 * Stores only temporary form draft values, never acknowledged campaign snapshots.
 */
export function createOnboardingDraftState({ storage = () => globalThis.localStorage } = {}) {
    let memory = {};

    function assertSection(section) {
        if (!VALID_SECTIONS.includes(section)) {
            throw new TypeError(`Unknown onboarding draft section: ${section}`);
        }
    }

    function readAll() {
        try {
            const target = storage();
            if (target) {
                const raw = target.getItem(STORAGE_KEY);
                if (!raw) return {};
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    const clean = {};
                    for (const section of VALID_SECTIONS) {
                        const sec = sanitizeSection(parsed[section]);
                        if (sec) clean[section] = sec;
                    }
                    return clean;
                }
            }
        } catch { /* Private/embedded browsers or corrupt draft JSON fall back to memory. */ }
        return { ...memory };
    }

    function writeAll(next) {
        memory = next;
        try {
            const target = storage();
            if (target) {
                if (Object.keys(next).length) target.setItem(STORAGE_KEY, JSON.stringify(next));
                else target.removeItem(STORAGE_KEY);
            }
        } catch { /* Retain draft in memory for this page if storage is denied or full. */ }
    }

    return {
        read(section) {
            assertSection(section);
            const all = readAll();
            return all[section] ? { ...all[section] } : null;
        },
        patch(section, values) {
            assertSection(section);
            const clean = sanitizeSection(values);
            if (!clean) return null;
            const all = readAll();
            const merged = { ...(all[section] || {}), ...clean };
            all[section] = merged;
            writeAll(all);
            return { ...merged };
        },
        clear(section) {
            if (section == null) {
                writeAll({});
                return;
            }
            assertSection(section);
            const all = readAll();
            delete all[section];
            writeAll(all);
        },
    };
}

const owner = createOnboardingDraftState();
export const readOnboardingDraft = section => owner.read(section);
export const patchOnboardingDraft = (section, values) => owner.patch(section, values);
export const clearOnboardingDraft = section => owner.clear(section);
