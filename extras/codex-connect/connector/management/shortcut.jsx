/* global MANAGE_PATH, CONNECTOR_NAME */

import { createRoot } from 'react-dom/client';

const mounts = [];
export function init() {
    dispose();
    for (const id of ['extensions_settings', 'extensionsMenu']) {
        const surface = document.getElementById(id);
        if (!surface) continue;
        const slot = document.createElement('div');
        slot.className = 'connector-action';
        surface.append(slot);
        const root = createRoot(slot);
        root.render(<a href={MANAGE_PATH} target="_blank" rel="noopener noreferrer" className={id === 'extensionsMenu' ? 'list-group-item flex-container flexGap5' : 'menu_button'}>
            {CONNECTOR_NAME} settings
        </a>);
        mounts.push({ slot, root });
    }
}
export function dispose() {
    for (const { slot, root } of mounts.splice(0)) { root.unmount();slot.remove(); }
}
