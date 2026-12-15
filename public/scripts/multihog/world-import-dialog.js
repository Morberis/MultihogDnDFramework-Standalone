import { POPUP_RESULT, POPUP_TYPE, Popup } from '../popup.js';
import { refreshAgentManifestNow } from './agent-view-refresh.js';
import { readCampaignLoreContext } from './lore-catalog.js';
import { captureLorebookTask } from './lorebook-actions.js';
import { attachCardArtwork, createWorldImportControls, executeWorldImport } from './world-import-client.js';

const TITLE = 'Expand World';

async function chooseWorldSource() {
    const root = document.createElement('div');
    const controls = createWorldImportControls(root);
    const result = await new Popup(root, POPUP_TYPE.CONFIRM, '', {
        wide: true, okButton: TITLE, cancelButton: 'Cancel',
        onClosing: popup => {
            if (popup.result !== POPUP_RESULT.AFFIRMATIVE) return true;
            return controls.validate({ allowEmpty: false }).ok;
        },
    }).show();
    return result === POPUP_RESULT.AFFIRMATIVE ? controls.getValue() : null;
}

export async function showWorldImport() {
    const task = captureLorebookTask({ label: TITLE });
    const owner = readCampaignLoreContext();
    const isCurrent = () => task.isCurrent() && readCampaignLoreContext()?.scopeId === owner?.scopeId;
    try {
        if (!owner) return;
        const input = await chooseWorldSource();
        if (!input || !isCurrent()) return;
        toastr.info('Importing world lore. Follow progress in the Lorebook Agent terminal.', TITLE);
        const outcome = await executeWorldImport(input, { task });
        if (!isCurrent() || outcome.detached) return;
        const { affectedIds, result } = outcome;
        if (!outcome.ok) {
            if (affectedIds.size) {
                toastr.info(`Kept lore from completed chunks in ${affectedIds.size} campaign ${affectedIds.size === 1 ? 'entry' : 'entries'}.`, TITLE);
                void refreshAgentManifestNow().catch(console.error);
            }
            if (result.status !== 'failed' || !result.message) {
                toastr.warning(outcome.message || 'The world import did not finish.', TITLE);
            }
            return;
        }
        if (!affectedIds.size) {
            toastr.info('The Lorebook Agent found no new world lore to import.', TITLE);
            return;
        }
        toastr.success(`Imported world lore into ${affectedIds.size} campaign ${affectedIds.size === 1 ? 'entry' : 'entries'}.`, TITLE);
        if (input.artwork) await attachCardArtwork(input.artwork, affectedIds, isCurrent);
    } catch (error) {
        if (isCurrent()) toastr.error(error.message || 'The world import could not be completed.', TITLE);
    }
}
