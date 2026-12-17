import { parseExtraRequestParams } from './extra-request-params.js';

/**
 * Validate the Extra Request Parameters textarea and update its inline feedback element.
 * @param {HTMLTextAreaElement | null | undefined} textarea
 * @param {HTMLElement | null | undefined} feedbackEl
 * @param {object} [options]
 * @returns {{ valid: boolean, value: Record<string, unknown>, strippedKeys: string[], error: string | null }}
 */
export function validateExtraRequestParamsControl(textarea, feedbackEl, options = {}) {
    if (!textarea) {
        return parseExtraRequestParams('', options);
    }

    const result = parseExtraRequestParams(textarea.value ?? '', options);
    if (!result.valid) {
        textarea.setAttribute('aria-invalid', 'true');
        textarea.classList?.add('extra-request-params-invalid');
        textarea.classList?.remove('extra-request-params-warning');
        if (feedbackEl) {
            feedbackEl.textContent = result.error;
            if (feedbackEl.dataset) feedbackEl.dataset.state = 'error';
            feedbackEl.hidden = false;
        }
    } else if (result.strippedKeys.length > 0) {
        textarea.removeAttribute('aria-invalid');
        textarea.classList?.remove('extra-request-params-invalid');
        textarea.classList?.add('extra-request-params-warning');
        if (feedbackEl) {
            const noun = result.strippedKeys.length === 1 ? 'key' : 'keys';
            feedbackEl.textContent = `Ignored reserved ${noun}: ${result.strippedKeys.join(', ')}`;
            if (feedbackEl.dataset) feedbackEl.dataset.state = 'warning';
            feedbackEl.hidden = false;
        }
    } else {
        textarea.removeAttribute('aria-invalid');
        textarea.classList?.remove('extra-request-params-invalid');
        textarea.classList?.remove('extra-request-params-warning');
        if (feedbackEl) {
            feedbackEl.textContent = '';
            if (feedbackEl.dataset) feedbackEl.dataset.state = '';
            feedbackEl.hidden = true;
        }
    }

    return result;
}

/**
 * Bind input/blur inline validation and change propagation onto the Extra Request Parameters textarea.
 * @param {object} [params]
 * @param {HTMLTextAreaElement | null} [params.textarea]
 * @param {HTMLElement | null} [params.feedback]
 * @param {(value: string, result: ReturnType<typeof parseExtraRequestParams>) => void} [params.onChange]
 * @param {object} [params.options]
 */
export function bindExtraRequestParamsControl({ textarea, feedback, onChange, options } = {}) {
    const validate = () => validateExtraRequestParamsControl(textarea, feedback, options);
    const onInput = () => {
        const result = validate();
        onChange?.(String(textarea?.value ?? ''), result);
    };
    const onBlur = () => {
        validate();
    };

    textarea?.addEventListener?.('input', onInput);
    textarea?.addEventListener?.('blur', onBlur);
    validate();

    return {
        validate,
        sync(value) {
            if (textarea) {
                textarea.value = typeof value === 'string' ? value : '';
            }
            return validate();
        },
        dispose() {
            textarea?.removeEventListener?.('input', onInput);
            textarea?.removeEventListener?.('blur', onBlur);
        },
    };
}
