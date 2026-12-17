import { DEFAULT_CALENDAR_DATE, normalizeCalendarDate } from './calendar-date.js';
import { parseInWorldTime } from '../extensions/multihog/memo-processor.js';
import { formatTimeOfDay } from '../extensions/multihog/constants.js';

export const CALENDAR_FIELDS = Object.freeze(['use24hTime', 'useDdMmYyFormat', 'initialDate', 'initialTime']);
export function validCalendarValue(key, value) {
    return CALENDAR_FIELDS.includes(key) && (key.startsWith('use') ? typeof value === 'boolean'
        : typeof value === 'string' && value.length <= 256);
}
export function invalidCalendarConfiguration(value, changed) {
    return changed.some(key => CALENDAR_FIELDS.includes(key) && value[key] !== undefined && !validCalendarValue(key, value[key]))
        ? 'Invalid calendar configuration.' : null;
}
/** Derive only the selected format and its start anchor; prompt text is never a write target. */
export function calendarFormatChange(values, key, enabled) {
    if (!['use24hTime', 'useDdMmYyFormat'].includes(key) || typeof enabled !== 'boolean') throw new TypeError('An explicit calendar format is required.');
    if (key === 'use24hTime') {
        const minutes = parseInWorldTime(values.initialTime || '08:00 AM');
        return { use24hTime: enabled, ...(minutes === null ? {} : { initialTime: formatTimeOfDay(minutes, enabled) }) };
    }
    const date = values.initialDate;
    const canonical = normalizeCalendarDate(date);
    const anchor = enabled ? (canonical ?? (date && date !== 'Day 1' ? date : DEFAULT_CALENDAR_DATE))
        : (!date || canonical === DEFAULT_CALENDAR_DATE ? 'Day 1' : date);
    return { useDdMmYyFormat: enabled, ...(anchor !== date ? { initialDate: anchor } : {}) };
}
