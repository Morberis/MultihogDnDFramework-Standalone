import { CALENDAR_EPOCH, MILLISECONDS_PER_DAY, formatCalendarDate } from './calendar-date.js';
/** Pure in-world time formatting; callers supply the owning scheduler policy. */
export function formatInWorldTime(totalMins, { use24hTime: use24h = false, useDdMmYyFormat: useDdMmYy = false, allowDayZero = false } = {}) {
    if (!Number.isFinite(totalMins) || (!allowDayZero && totalMins < 0)) return 'Never';

    const dayIndex = Math.floor(totalMins / 1440) + 1;
    const remMinutes = ((totalMins % 1440) + 1440) % 1440;
    const h24 = Math.floor(remMinutes / 60);
    const m = remMinutes % 60;

    let dateStr = '';
    if (useDdMmYy) {
        dateStr = formatCalendarDate(new Date(CALENDAR_EPOCH + (dayIndex - 1) * MILLISECONDS_PER_DAY));
    } else {
        dateStr = `Day ${dayIndex}`;
    }

    let timeStr = '';
    if (use24h) {
        timeStr = `${String(h24).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    } else {
        const suffix = h24 >= 12 ? 'PM' : 'AM';
        let h12 = h24 % 12;
        if (h12 === 0) h12 = 12;
        timeStr = `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${suffix}`;
    }

    return `${dateStr}, ${timeStr}`;
}
