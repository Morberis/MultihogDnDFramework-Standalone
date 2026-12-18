import {
    restoreEscapedCyoaChoiceMarkup,
    replaceCyoaChoiceHosts,
} from '../extensions/multihog/src/ui/panel/cyoa-markup.js';

function defaultChromeButtonCheck(btn) {
    if (!btn || btn.tagName !== 'BUTTON') return false;
    return btn.classList?.contains('drawer-opener')
        || btn.classList?.contains('menu_button')
        || btn.hasAttribute?.('data-target')
        || Boolean(btn.closest?.('.welcomePanel, .welcomeShortcuts'));
}

function isChoicesContainer(el) {
    return Boolean(el && (
        el.tagName === 'CHOICES'
        || (el.tagName === 'DIV' && el.classList?.contains('rt-cyoa-choices'))
    ));
}

function replaceWithLevelUpWrap(hosts, buttons) {
    replaceCyoaChoiceHosts(hosts, buttons);
    const wrap = buttons[0]?.closest?.('.rt-cyoa-choices');
    wrap?.classList?.add('rt-levelup-choices');
    return wrap || null;
}

/**
 * Flatten `<choices>` or loose multi-button groups inside a Level-Up message into
 * `.rt-cyoa-choices.rt-levelup-choices` containers styled like CYOA buttons.
 */
export function flattenLevelUpChoiceBlocks(block, isChromeButton = defaultChromeButtonCheck) {
    if (!block) return [];

    if (typeof block.innerHTML === 'string') {
        const restoredHtml = restoreEscapedCyoaChoiceMarkup(block.innerHTML);
        if (restoredHtml !== block.innerHTML) block.innerHTML = restoredHtml;
    }

    const wraps = [];

    // 1) Convert explicit <choices>...</choices> blocks.
    block.querySelectorAll('choices').forEach((choicesEl) => {
        const buttons = Array.from(choicesEl.querySelectorAll('button')).filter(b => !isChromeButton(b));
        if (!buttons.length) {
            choicesEl.remove();
            return;
        }
        const wrap = replaceWithLevelUpWrap([choicesEl], buttons);
        if (wrap) wraps.push(wrap);
    });

    // 2) Convert standalone <p> or <div> hosts containing >= 2 non-chrome buttons.
    block.querySelectorAll('p, div').forEach((host) => {
        if (host.closest?.('.rt-cyoa-choices, choices') || host.classList?.contains('rt-cyoa-choices')) return;
        const buttons = Array.from(host.querySelectorAll(':scope > button')).filter(b => !isChromeButton(b));
        if (buttons.length < 2) return;
        const isChoiceHost = Array.from(host.childNodes).every((node) => {
            if (node.nodeType === 3) return !String(node.textContent || '').trim();
            if (node.nodeType !== 1) return false;
            const tag = node.tagName;
            return tag === 'BUTTON' || tag === 'BR';
        });
        if (!isChoiceHost) return;
        const wrap = replaceWithLevelUpWrap([host], buttons);
        if (wrap) wraps.push(wrap);
    });

    // 3) Re-flatten any already-normalized wraps whose buttons got re-wrapped in <p>.
    block.querySelectorAll('div.rt-cyoa-choices').forEach((choicesEl) => {
        const buttons = Array.from(choicesEl.querySelectorAll('button')).filter(b => !isChromeButton(b));
        if (!buttons.length) return;
        choicesEl.classList.add('rt-levelup-choices');
        const alreadyFlat = buttons.every(btn => btn.parentElement === choicesEl)
            && Array.from(choicesEl.childNodes).every(node => node.nodeType === 1 && node.tagName === 'BUTTON');
        if (!alreadyFlat) {
            while (choicesEl.firstChild) choicesEl.removeChild(choicesEl.firstChild);
            buttons.forEach(btn => choicesEl.appendChild(btn));
        }
        if (!wraps.includes(choicesEl)) wraps.push(choicesEl);
    });

    // 4) Gather consecutive <button> or <p><button></p> sibling runs if <choices> was stripped.
    const kids = Array.from(block.childNodes || []);
    let run = [];
    const flush = () => {
        if (run.length < 2) {
            run = [];
            return;
        }
        const buttons = [];
        for (const el of run) {
            if (el.tagName === 'BUTTON') buttons.push(el);
            else buttons.push(...el.querySelectorAll('button'));
        }
        const filtered = buttons.filter(b => !isChromeButton(b));
        if (filtered.length >= 2 && !filtered.every(b => b.closest?.('.rt-cyoa-choices, choices'))) {
            const wrap = replaceWithLevelUpWrap(run, filtered);
            if (wrap && !wraps.includes(wrap)) wraps.push(wrap);
        }
        run = [];
    };

    const isButtonHost = (node) => {
        if (!node || node.nodeType !== 1) return false;
        if (isChoicesContainer(node)) return false;
        if (node.tagName === 'BUTTON') return !isChromeButton(node);
        if (node.tagName === 'P' || node.tagName === 'DIV') {
            const buttons = node.querySelectorAll(':scope > button');
            return buttons.length === 1 && node.childElementCount === 1 && !isChromeButton(buttons[0]);
        }
        return false;
    };

    const isGapJunk = (node) => {
        if (!node) return false;
        if (node.nodeType === 3) return !String(node.textContent || '').trim();
        if (node.nodeType !== 1) return false;
        if (node.tagName === 'BR') return true;
        return (node.tagName === 'P' || node.tagName === 'DIV')
            && !String(node.textContent || '').trim()
            && !node.querySelector('button');
    };

    for (const node of kids) {
        if (isButtonHost(node)) {
            run.push(node);
            continue;
        }
        if (run.length && isGapJunk(node)) {
            node.parentNode?.removeChild(node);
            continue;
        }
        flush();
    }
    flush();

    return wraps;
}

/**
 * Bind CYOA-styled clickable Level-Up choice buttons independent of whether CYOA_mode is enabled.
 */
export function bindLevelUpChoiceButtons({
    root = globalThis.document,
    message = null,
    isLevelUpMessage = (mesEl) => mesEl?.getAttribute?.('type') === 'level_up',
    isPending = () => true,
    submit,
    onInactive,
    onError,
    decorate,
    isChromeButton = defaultChromeButtonCheck,
} = {}) {
    if (!root) return [];
    if (message && !message?.extra?.multihogLevelUp) return [];

    const doc = root.ownerDocument || root;
    const rawBlocks = root.matches?.('.mes_text')
        ? [root]
        : Array.from(root.querySelectorAll?.(root === doc ? '#chat .mes_text' : '.mes_text') || []);

    const blocks = message
        ? rawBlocks
        : rawBlocks.filter((block) => {
            const mesEl = block.closest?.('.mes');
            return Boolean(isLevelUpMessage?.(mesEl));
        });

    const boundButtons = [];

    for (const block of blocks) {
        const mesEl = block.closest?.('.mes') || null;
        flattenLevelUpChoiceBlocks(block, isChromeButton);
        const wraps = Array.from(block.querySelectorAll('.rt-levelup-choices'));
        // Both chat history and new replies are bound before insertion. The latest
        // prompt can only be identified after the whole batch has joined #chat.
        if (wraps.length && mesEl && !mesEl.closest('#chat') && typeof isPending === 'function') {
            queueMicrotask(() => {
                if (mesEl.closest('#chat')) syncLevelUpChoiceButtonStates(mesEl, true, isPending);
            });
        }
        const pending = typeof isPending === 'function' ? Boolean(isPending(mesEl)) : true;

        for (const wrap of wraps) {
            wrap.classList.toggle('is-resolved', !pending);
            const buttons = Array.from(wrap.querySelectorAll('button')).filter(b => !isChromeButton(b));
            for (const btn of buttons) {
                const raw = (btn.dataset.cyoaRaw || btn.textContent || '').trim();
                if (!raw) continue;
                if (!btn.dataset.cyoaRaw) btn.dataset.cyoaRaw = raw;
                decorate?.(btn);
                btn.setAttribute('data-cyoa-bound', 'true');
                btn.setAttribute('data-levelup-choice', 'true');
                btn.disabled = !pending;
                boundButtons.push(btn);

                if (btn.getAttribute('data-levelup-bound') === 'true') continue;
                btn.setAttribute('data-levelup-bound', 'true');
                btn.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const clickText = (btn.dataset.cyoaRaw || btn.textContent || '').trim();
                    if (!clickText) return;
                    if (typeof isPending === 'function' && !isPending(mesEl)) {
                        onInactive?.(btn);
                        return;
                    }
                    buttons.forEach(item => { item.disabled = true; });
                    void Promise.resolve(submit?.(clickText))
                        .catch((error) => {
                            if (typeof isPending !== 'function' || isPending(mesEl)) {
                                buttons.forEach(item => { item.disabled = false; });
                            }
                            onError?.(error);
                        });
                });
            }
        }
    }

    return boundButtons;
}

/**
 * Sync resolved/active state on rendered Level-Up choice button groups across `#chat`.
 */
export function syncLevelUpChoiceButtonStates(root = globalThis.document, hasPending = false, isPendingMes = null) {
    if (!root) return;
    const wraps = Array.from(root.querySelectorAll?.('.rt-levelup-choices') || []);
    const activeWrap = hasPending && wraps.length && !isPendingMes ? wraps[wraps.length - 1] : null;
    for (const wrap of wraps) {
        const mesEl = wrap.closest?.('.mes') || null;
        const active = Boolean(hasPending) && (isPendingMes ? Boolean(isPendingMes(mesEl)) : wrap === activeWrap);
        wrap.classList.toggle('is-resolved', !active);
        wrap.querySelectorAll('button[data-levelup-choice="true"]').forEach((btn) => {
            btn.disabled = !active;
        });
    }
}
