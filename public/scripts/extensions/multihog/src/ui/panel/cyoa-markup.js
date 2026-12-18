/**
 * Restores the CYOA tags when a chat formatter has rendered them as literal text.
 *
 * Only the two extension-owned tag names are restored, and only when there are at
 * least two complete choices. That keeps normal prose (including an incidental
 * mention of a single `<button>` tag) untouched.
 */
export function restoreEscapedCyoaChoiceMarkup(html) {
    if (typeof html !== 'string' || !html.includes('&lt;')) return html;

    const escapedButton = /&lt;\s*button\s*&gt;[\s\S]*?&lt;\s*\/\s*button\s*&gt;/gi;
    const completeButtons = html.match(escapedButton) || [];
    if (completeButtons.length < 2) return html;

    // Do not decode arbitrary HTML supplied by a model. These two harmless,
    // extension-owned wrapper tags are all we need to turn into DOM buttons.
    return html.replace(/&lt;\s*(\/?)\s*(choices|button)\s*&gt;/gi, '<$1$2>');
}

/** Flatten choice hosts even when the message is still detached during its first render. */
export function replaceCyoaChoiceHosts(hosts, buttons) {
    const first = hosts[0];
    if (!first?.parentNode) return;
    const wrap = first.ownerDocument.createElement('div');
    wrap.className = 'rt-cyoa-choices';
    first.before(wrap);
    wrap.append(...buttons);
    for (const host of hosts) {
        if (host.parentNode !== wrap) host.remove();
    }
}

function isEmptyGapNode(node) {
    if (node.nodeType === 3) return !String(node.textContent || '').trim();
    return node.nodeType === 1 && node.tagName === 'BR';
}

function trimEdgeGapNodes(nodes) {
    let start = 0;
    let end = nodes.length;
    while (start < end && isEmptyGapNode(nodes[start])) start++;
    while (end > start && isEmptyGapNode(nodes[end - 1])) end--;
    return nodes.slice(start, end);
}

/**
 * Extract a contiguous run of 2+ choice buttons from a `<p>`/`<div>` that also
 * contains surrounding prose or a trailing status footer (e.g. when Showdown
 * keeps `</choices>` and the footer in the same `<p>` after DOMPurify strips
 * the `<choices>` tag).
 */
export function splitMixedCyoaChoiceHost(host, isChromeButton = () => false) {
    if (!host?.parentNode) return false;
    const nodes = Array.from(host.childNodes);
    let runStart = -1;
    let runEnd = -1;
    let buttons = [];

    for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const isChoiceButton = node.nodeType === 1
            && node.tagName === 'BUTTON'
            && !isChromeButton(node);
        if (isChoiceButton) {
            if (runStart === -1) runStart = i;
            runEnd = i + 1;
            buttons.push(node);
            continue;
        }
        if (runStart !== -1 && isEmptyGapNode(node)) continue;
        if (buttons.length >= 2) break;
        runStart = -1;
        runEnd = -1;
        buttons = [];
    }

    if (buttons.length < 2) return false;

    const before = trimEdgeGapNodes(nodes.slice(0, runStart));
    const after = trimEdgeGapNodes(nodes.slice(runEnd));
    if (!before.length && !after.length) {
        replaceCyoaChoiceHosts([host], buttons);
        return true;
    }

    const doc = host.ownerDocument;
    const wrap = doc.createElement('div');
    wrap.className = 'rt-cyoa-choices';

    if (host.tagName === 'P') {
        wrap.append(...buttons);
        const parts = [];
        if (before.length) {
            const p = doc.createElement('p');
            p.append(...before);
            parts.push(p);
        }
        parts.push(wrap);
        if (after.length) {
            const p = doc.createElement('p');
            p.append(...after);
            parts.push(p);
        }
        host.before(...parts);
        host.remove();
        return true;
    }

    nodes[runStart].before(wrap);
    wrap.append(...buttons);
    for (let i = runStart; i < runEnd; i++) {
        if (nodes[i].parentNode !== wrap) nodes[i].remove();
    }
    return true;
}
