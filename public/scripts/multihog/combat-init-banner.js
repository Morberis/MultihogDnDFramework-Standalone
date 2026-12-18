import { latestRunningActivity } from './generation-activity.js';
import { multihogFetchJson } from './api-fetch.js';
import { generateUuid } from './uuid.js';
import { COMBAT_BATCH_SIZE, MAX_COMBAT_BATCH_SIZE } from './combat-settings.js';
import { getActiveDatabaseCampaignId } from '../extensions/multihog/src/state/sqlite-state-store.js';

const BANNER_ID = 'rt-combat-init-banner';
const TERMINAL_RUN_STATUSES = new Set(['finalized', 'failed', 'aborted', 'barrier_failed']);

function sendControl(run, action) {
    return multihogFetchJson('/api/generation/' + encodeURIComponent(run.id) + '/combat-batch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, expectedRevision: run.chatRevision, mutationId: generateUuid(),
            count: run.draft.payload.combatProgress.count }),
    });
}

function syncControls(doc, banner, run, job, waiting, control) {
    let group = banner.querySelector('.rt-batch-controls');
    if (!group) {
        group = doc.createElement('div');
        group.className = 'rt-batch-controls';
        const label = doc.createElement('label');
        label.className = 'rt-batch-size-label';
        label.textContent = 'Next turn';
        const input = doc.createElement('input');
        input.className = 'text_pole rt-batch-size';
        input.type = 'number';
        input.min = '1';
        input.max = String(MAX_COMBAT_BATCH_SIZE);
        input.step = '1';
        input.title = 'NPCs per batch for future turns. Shared with Game Systems.';
        input.setAttribute('aria-label', 'Combat batch size for future turns');
        label.appendChild(input);
        group.appendChild(label);
        for (const name of ['mode', 'next']) {
            const button = doc.createElement('button');
            button.type = 'button';
            button.className = 'menu_button rt-batch-' + name;
            group.appendChild(button);
        }
        banner.appendChild(group);
    }
    const mode = group.querySelector('.rt-batch-mode');
    const size = group.querySelector('.rt-batch-size');
    const setting = doc.querySelector('#rpg_combat_batch_size');
    const activeSize = run.draft.payload.combatProgress.batchSize ?? COMBAT_BATCH_SIZE;
    if (doc.activeElement !== size && !size.disabled) size.value = setting?.value || String(activeSize);
    size.onchange = async () => {
        if (!size.reportValidity() || !size.value) {
            size.value = setting?.value || String(activeSize);
            return;
        }
        size.disabled = true;
        try {
            const { commitNativeConfigurationValues } = await import('./native-agent-configuration.js');
            await commitNativeConfigurationValues('global-config', { combatBatchSize: Number(size.value) }, { chatId: run.chatId });
        } catch (error) {
            size.value = setting?.value || String(activeSize);
            globalThis.toastr?.error(error.message || 'Could not save combat batch size.');
        } finally {
            size.disabled = false;
        }
    };
    const next = group.querySelector('.rt-batch-next');
    const manual = Boolean(job.payload?.combatManual);
    mode.textContent = manual ? 'Manual' : 'Auto';
    mode.setAttribute('aria-label', 'Automatically continue combat batches');
    mode.setAttribute('aria-pressed', String(!manual));
    mode.title = (manual ? 'Resume automatic batches' : 'Pause after the current batch') + '. Saved for this chat.';
    next.textContent = 'Next batch';
    next.hidden = !waiting;
    const submit = async action => {
        if (mode.disabled) return;
        mode.disabled = next.disabled = true;
        try {
            await control(run, action);
        } catch (error) {
            globalThis.toastr?.error(error.message || 'Could not change combat mode.');
        } finally {
            mode.disabled = next.disabled = false;
        }
    };
    mode.onclick = () => submit(manual ? 'auto' : 'manual');
    next.onclick = () => submit('next');
}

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
    control = sendControl,
} = {}) {
    if (!root || !run?.id || !run?.chatId) return null;

    const activeChatId = String(getActiveChatId() || '');
    if (activeChatId && run.chatId !== activeChatId) return null;

    if (TERMINAL_RUN_STATUSES.has(run.status)) {
        clearCombatInitBanner(root);
        return null;
    }

    const activity = latestRunningActivity(run);
    const job = run.jobs?.find(item => item.kind === 'narrator');
    const progress = run.draft?.payload?.combatProgress;
    const waiting = progress && job?.status === 'awaiting_client_tool' && job.payload?.combatWaiting;
    if (!waiting && (activity?.source !== 'combat-initializer' || activity.type !== 'progress')) {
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

    banner.setAttribute('aria-busy', String(!waiting));
    banner.querySelector('.rt-combat-init-spinner').hidden = Boolean(waiting);
    if (progress && !progress.done && job) syncControls(doc, banner, run, job, waiting, control);
    else banner.querySelector('.rt-batch-controls')?.remove();
    const textNode = banner.querySelector?.('.rt-combat-init-text');
    if (textNode) {
        textNode.textContent = waiting ? `⚔ Batch ${progress.count} complete`
            : run.activity?.at(-1)?.stage === 'combat-batch' ? `⚔ ${activity.content}` : `⚔ Combat Initializing — ${activity.content}`;
    }

    if (textNode && progress?.batchSize) textNode.textContent += ` · ${progress.batchSize} NPCs max this turn`;
    return banner;
}
