import { latestRunningActivity } from './generation-activity.js';
import { getActiveDatabaseCampaignId } from '../extensions/multihog/src/state/sqlite-state-store.js';

const BANNER_ID = 'rt-combat-init-banner';
const TERMINAL_RUN_STATUSES = new Set(['finalized', 'failed', 'aborted', 'barrier_failed']);

/** Remove the Combat Initialization progress banner above the chat composer if present. */
export function clearCombatInitBanner(root = globalThis.document) {
    root?.querySelector?.(`#${BANNER_ID}`)?.remove?.();
}

/**
 * Render or clear the Combat Initialization banner above `#send_form` based on
 * the live server generation run snapshot. Styled to match `#rt-pending-levelup-banner`.
 */
export function syncCombatInitBannerFromRun(run, root = globalThis.document, {
    getActiveChatId = getActiveDatabaseCampaignId,
} = {}) {
    if (!root || !run?.id || !run?.chatId) return null;

    const activeChatId = String(getActiveChatId() || '');
    if (activeChatId && run.chatId !== activeChatId) return null;

    if (TERMINAL_RUN_STATUSES.has(run.status)) {
        clearCombatInitBanner(root);
        return null;
    }

    const activity = latestRunningActivity(run);
    if (activity?.source !== 'combat-initializer' || activity.type !== 'progress') {
        clearCombatInitBanner(root);
        return null;
    }

    const doc = root.ownerDocument || root;
    let banner = root.querySelector?.(`#${BANNER_ID}`) || null;
    if (!banner) {
        banner = doc.createElement('div');
        banner.id = BANNER_ID;
        banner.className = 'rt-combat-init-banner';
        banner.setAttribute('role', 'status');
        banner.setAttribute('aria-busy', 'true');

        const spinner = doc.createElement('span');
        spinner.className = 'rt-combat-init-spinner';
        const icon = doc.createElement('i');
        icon.className = 'fa-solid fa-spinner fa-spin';
        icon.setAttribute('aria-hidden', 'true');
        spinner.appendChild(icon);

        const label = doc.createElement('span');
        label.className = 'rt-combat-init-text';

        banner.append(spinner, label);
        const sendForm = root.querySelector?.('#send_form');
        if (sendForm?.parentElement) {
            sendForm.parentElement.insertBefore(banner, sendForm);
        } else {
            (root.body || root).appendChild(banner);
        }
    }

    const textNode = banner.querySelector?.('.rt-combat-init-text');
    if (textNode) {
        textNode.textContent = `⚔ Combat Initializing — ${activity.content}`;
    }

    return banner;
}
