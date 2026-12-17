const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS = MONTH_NAMES.map(name => name.slice(0, 3));
const monthPattern = [...new Set([...MONTH_NAMES, ...MONTHS])].join('|');

const NAMED_DATE = '(\\d{1,2})[ \\t]+(' + monthPattern + ')[ \\t]+(\\d{4})';
const LEGACY_DATE = '(\\d{1,2})/(\\d{1,2})/(\\d{4}|\\d{2})';
const ISO_DATE = '(\\d{4})-(\\d{2})-(\\d{2})';
export const CALENDAR_DATE_PATTERN = '\\b(?:\\d{1,2}[ \\t]+(?:' + monthPattern + ')[ \\t]+\\d{4}|\\d{1,2}/\\d{1,2}/(?:\\d{4}|\\d{2})|\\d{4}-\\d{2}-\\d{2})\\b';
export const CAMPAIGN_DATE_PATTERN = '(?:Day\\s*\\d+|' + CALENDAR_DATE_PATTERN + ')';
export const DEFAULT_CALENDAR_DATE = '01 Jan 2026';
export const CALENDAR_EPOCH = -62135596800000; // 0001-01-01 UTC
export const MILLISECONDS_PER_DAY = 86_400_000;

const namedDate = new RegExp('^' + NAMED_DATE + '$', 'i');
const legacyDate = new RegExp('^' + LEGACY_DATE + '$');
const isoDate = new RegExp('^' + ISO_DATE + '$');

export function parseCalendarDate(value) {
    if (typeof value !== 'string') return null;
    const input = value.trim();
    const named = input.match(namedDate);
    const legacy = input.match(legacyDate);
    const iso = input.match(isoDate);
    if (!named && !legacy && !iso) return null;

    const day = Number(named?.[1] ?? legacy?.[1] ?? iso[3]);
    const month = named ? MONTHS.findIndex(name => name.toLowerCase() === named[2].slice(0, 3).toLowerCase())
        : Number(legacy?.[2] ?? iso[2]) - 1;
    const year = legacy?.[3].length === 2 ? 2000 + Number(legacy[3]) : Number(named?.[3] ?? legacy?.[3] ?? iso[1]);
    if (year < 1) return null;
    const date = new Date(0);
    date.setUTCFullYear(year, month, day);
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) return null;
    return date;
}

export function formatCalendarDate(date) {
    return String(date.getUTCDate()).padStart(2, '0') + ' ' + MONTHS[date.getUTCMonth()] + ' ' + String(date.getUTCFullYear()).padStart(4, '0');
}

export function normalizeCalendarDate(value) {
    const date = parseCalendarDate(value);
    return date ? formatCalendarDate(date) : null;
}

export function normalizeCalendarDates(text) {
    if (typeof text !== 'string') return text;
    return text.replace(new RegExp(CALENDAR_DATE_PATTERN, 'gi'), value => normalizeCalendarDate(value) ?? value);
}
