import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { dismissPendingLevelUp, runLevelUpAgent } from './level-up-agent.js';
import {
    setLevelUpWorkingState,
    clearLevelUpWorkingState,
    getLevelUpWorkingState,
    isLevelUpWorking,
} from './level-up-working-state.js';

export {
    setLevelUpWorkingState,
    clearLevelUpWorkingState,
    getLevelUpWorkingState,
    isLevelUpWorking,
};

/**
 * Render or clear the Level-Up banner above the chat composer.
 * Displays immediately when the Level-Up trigger fires, while applying choices,
 * and while awaiting a player choice for a pending ASI/Feat milestone.
 */
export function syncPendingLevelUpBanner(root = globalThis.document, {
    read = readStateComponent,
    identity = getChatIdentity,
    dismiss = dismissPendingLevelUp,
    report = (error) => globalThis.toastr?.error(error.message || 'Could not dismiss pending level-up.', 'Level-Up Agent'),
} = {}) {
    if (!root) return null;
    const current = identity();
    const existing = root.querySelector('#rt-pending-levelup-banner');

    if (current.state !== 'loaded' || !current.chatId) {
        existing?.remove();
        return null;
    }

    const working = getLevelUpWorkingState(current.chatId);
    const tracker = working ? null : read('tracker', { chatId: current.chatId, fields: ['pendingLevelUp', 'progressionQueue'] });
    const pending = tracker?.value?.pendingLevelUp;
    const queued = tracker?.value?.progressionQueue?.[0];
    const hasPending = Boolean(pending && Number.isInteger(pending.targetLevel));

    if (!working && !hasPending && !queued) {
        existing?.remove();
        return null;
    }

    const doc = root.ownerDocument || root;
    let banner = existing;
    if (!banner) {
        banner = doc.createElement('div');
        banner.id = 'rt-pending-levelup-banner';
        banner.className = 'rt-pending-levelup-banner';
        banner.setAttribute('role', 'status');

        const spinner = doc.createElement('span');
        spinner.className = 'rt-pending-levelup-spinner';
        spinner.hidden = true;
        const icon = doc.createElement('i');
        icon.className = 'fa-solid fa-spinner fa-spin';
        icon.setAttribute('aria-hidden', 'true');
        spinner.appendChild(icon);

        const label = doc.createElement('span');
        label.className = 'rt-pending-levelup-text';

        const dismissBtn = doc.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'menu_button interactable rt-pending-levelup-dismiss';
        dismissBtn.textContent = 'Dismiss';
        dismissBtn.addEventListener('click', () => {
            dismissBtn.disabled = true;
            const chatId = identity().chatId;
            void dismiss({ chatId })
                .then(async () => {
                    syncPendingLevelUpBanner(root, { read, identity, dismiss, report });
                    if (identity().chatId !== chatId) return;
                    const trigger = read('tracker', { chatId, fields: ['progressionQueue'] }).value.progressionQueue?.[0];
                    if (trigger) await runLevelUpAgent({ chatId, trigger });
                })
                .catch(error => {
                    dismissBtn.disabled = false;
                    report(error);
                });
        });

        const manager = doc.createElement('button');
        manager.type = 'button';
        manager.className = 'menu_button';
        manager.textContent = 'Progression';
        manager.setAttribute('data-progression', 'current');
        const advance = doc.createElement('button');
        advance.type = 'button';
        advance.className = 'menu_button rt-advance';
        advance.textContent = 'Level up';
        advance.addEventListener('click', async () => {
            const chatId = identity().chatId;
            const currentTracker = read('tracker', { chatId, fields: ['progressionQueue'] });
            try {
                await runLevelUpAgent({ chatId, trigger: currentTracker.value.progressionQueue?.[0] });
            } catch (error) {
                report(error);
            }
        });
        banner.append(spinner, label, manager, advance, dismissBtn);
        const sendForm = root.querySelector('#send_form');
        if (sendForm?.parentElement) {
            sendForm.parentElement.insertBefore(banner, sendForm);
        } else {
            (root.body || root).appendChild(banner);
        }
    }

    const spinnerNode = banner.querySelector('.rt-pending-levelup-spinner');
    const textNode = banner.querySelector('.rt-pending-levelup-text');
    const btn = banner.querySelector('.rt-pending-levelup-dismiss');

    const advance = banner.querySelector('.rt-advance');
    advance.hidden = Boolean(working || pending || !queued);
    advance.textContent = queued?.reverse ? 'Reconcile' : 'Level up';
    if (working) {
        banner.classList.add('is-working');
        banner.setAttribute('aria-busy', 'true');
        if (spinnerNode) spinnerNode.hidden = false;
        if (textNode) {
            const from = Number.isInteger(working.previousLevel) ? `Level ${working.previousLevel} → ` : '';
            const to = Number.isInteger(working.targetLevel) ? `Level ${working.targetLevel}` : 'next level';
            textNode.textContent = working.phase === 'resolving'
                ? `⬆ Level Up (${from}${to}) — Applying your choice…`
                : `⬆ Level Up (${from}${to}) — Level-Up Agent is working…`;
        }
        if (btn) {
            btn.hidden = true;
            btn.disabled = true;
        }
        return banner;
    }

    banner.classList.remove('is-working');
    banner.removeAttribute('aria-busy');
    if (spinnerNode) spinnerNode.hidden = true;
    if (!pending) {
        textNode.textContent = queued.label + (queued.reverse ? ' · Review lost level ' : ' · Level ') + queued.newLevel;
        btn.hidden = true;
        return banner;
    }
    btn.textContent = pending.actor ? 'Regenerate' : 'Dismiss';
    if (textNode) {
        const from = Number.isInteger(pending.previousLevel) ? `Level ${pending.previousLevel} → ` : '';
        textNode.textContent = `⬆ Level Up Pending (${from}Level ${pending.targetLevel}) — Choose an option below or reply in chat to continue.`;
    }
    if (btn) {
        btn.hidden = false;
        btn.disabled = false;
    }

    return banner;
}
