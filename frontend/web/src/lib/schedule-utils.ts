import { TIMEZONES } from './calendar-integration';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface TimeZoneOption {
    value: string;
    label: string;
}

export interface OccurrencePreview {
    index: number;
    startMs: number;
    endMs: number;
    startIso: string;
    endIso: string;
    dateLabel: string;
    timeLabel: string;
    endTimeLabel: string;
}

export interface ScheduleConflictTarget {
    id: string;
    title: string;
    start: string;
    end?: string | null;
    duration?: number;
    status?: string;
}

export interface ScheduleConflictMatch {
    occurrenceIndex: number;
    meeting: ScheduleConflictTarget;
}

export function detectLocalTimeZone(): string {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
        return 'UTC';
    }
}

export function buildTimeZoneOptions(localTz: string): TimeZoneOption[] {
    const clean = localTz && localTz.trim() ? localTz.trim() : 'UTC';
    const hasLocal = TIMEZONES.some(tz => tz.value === clean);
    const base = hasLocal ? TIMEZONES : [{ value: clean, label: `${clean.replace(/_/g, ' ')} (Local)` }, ...TIMEZONES];
    return base.some(tz => tz.value === 'UTC') ? base : [...base, { value: 'UTC', label: 'Coordinated Universal Time (UTC)' }];
}

export function formatTimeZoneOffset(timeZone: string, atMs = Date.now()): string {
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            timeZoneName: 'shortOffset',
        }).formatToParts(new Date(atMs));
        return parts.find(p => p.type === 'timeZoneName')?.value || timeZone;
    } catch {
        return timeZone;
    }
}

export function formatDateInZone(epochMs: number, timeZone: string): string {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).formatToParts(new Date(epochMs));
        const year = parts.find(p => p.type === 'year')?.value;
        const month = parts.find(p => p.type === 'month')?.value;
        const day = parts.find(p => p.type === 'day')?.value;
        if (year && month && day) return `${year}-${month}-${day}`;
    } catch { /* fallback below */ }
    const d = new Date(epochMs);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatTimeInZone(epochMs: number, timeZone: string): string {
    try {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone,
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        }).formatToParts(new Date(epochMs));
        const hour = parts.find(p => p.type === 'hour')?.value;
        const minute = parts.find(p => p.type === 'minute')?.value;
        if (hour && minute) return `${hour === '24' ? '00' : hour}:${minute}`;
    } catch { /* fallback below */ }
    const d = new Date(epochMs);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Convert a wall-clock YYYY-MM-DD + HH:mm in an explicit IANA timezone to UTC epoch ms.
 */
export function toZonedEpochMs(dateStr: string, timeStr: string, timeZone: string): number {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(timeStr)) return NaN;
    const [year, month, day] = dateStr.split('-').map(Number);
    const [hour, minute] = timeStr.split(':').map(Number);
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day) || !Number.isFinite(hour) || !Number.isFinite(minute)) {
        return NaN;
    }
    const desiredUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    let candidate = desiredUtc;
    try {
        const formatter = new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
        });
        for (let pass = 0; pass < 2; pass++) {
            const parts = formatter.formatToParts(new Date(candidate));
            const get = (type: string) => Number(parts.find(p => p.type === type)?.value || '0');
            const renderedHour = get('hour') === 24 ? 0 : get('hour');
            const renderedUtc = Date.UTC(get('year'), get('month') - 1, get('day'), renderedHour, get('minute'), get('second'), 0);
            const diff = desiredUtc - renderedUtc;
            candidate += diff;
            if (diff === 0) break;
        }
        return candidate;
    } catch {
        return new Date(`${dateStr}T${timeStr}`).getTime();
    }
}

export function defaultNextSlot(now = new Date(), timeZone = detectLocalTimeZone()): { date: string; time: string } {
    const minFutureMs = now.getTime() + 15 * 60_000;
    const step = 30 * 60_000;
    const rounded = Math.ceil(minFutureMs / step) * step;
    return {
        date: formatDateInZone(rounded, timeZone),
        time: formatTimeInZone(rounded, timeZone),
    };
}

export function resolveInitialDateTime(
    rawDate: string | null,
    rawTime: string | null,
    now = new Date(),
    timeZone = detectLocalTimeZone(),
): { date: string; time: string } {
    const validDate = rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;
    const validTime = rawTime && /^\d{2}:\d{2}$/.test(rawTime) ? rawTime : null;
    const todayStr = formatDateInZone(now.getTime(), timeZone);

    if (validDate) {
        const chosenTime = validTime || (validDate === todayStr ? defaultNextSlot(now, timeZone).time : '10:00');
        const chosenMs = toZonedEpochMs(validDate, chosenTime, timeZone);
        if (validDate === todayStr && Number.isFinite(chosenMs) && chosenMs <= now.getTime()) {
            return defaultNextSlot(now, timeZone);
        }
        return { date: validDate, time: chosenTime };
    }

    const tomorrowStr = formatDateInZone(now.getTime() + DAY_MS, timeZone);
    return { date: tomorrowStr, time: validTime || '10:00' };
}

export function nextMondayDate(now = new Date(), timeZone = detectLocalTimeZone()): string {
    const today = new Date(now.getTime());
    for (let offset = 1; offset <= 7; offset++) {
        const candidateMs = today.getTime() + offset * DAY_MS;
        const weekday = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date(candidateMs));
        if (weekday === 'Mon') return formatDateInZone(candidateMs, timeZone);
    }
    return formatDateInZone(today.getTime() + 7 * DAY_MS, timeZone);
}

export function generateOccurrencePreviews(
    date: string,
    time: string,
    durationMinutes: number,
    repeat: 'none' | 'daily' | 'weekly',
    repeatCount: number,
    timeZone: string,
): OccurrencePreview[] {
    const baseStartMs = toZonedEpochMs(date, time, timeZone);
    if (!Number.isFinite(baseStartMs) || !Number.isFinite(durationMinutes) || durationMinutes <= 0) return [];
    const safeCount = repeat === 'none' ? 1 : Math.min(12, Math.max(2, Math.floor(repeatCount) || 2));
    const stepMs = (repeat === 'weekly' ? 7 : 1) * DAY_MS;

    return Array.from({ length: safeCount }, (_, index) => {
        const startMs = baseStartMs + index * stepMs;
        const endMs = startMs + durationMinutes * 60_000;
        let dateLabel = formatDateInZone(startMs, timeZone);
        let timeLabel = formatTimeInZone(startMs, timeZone);
        let endTimeLabel = formatTimeInZone(endMs, timeZone);
        try {
            dateLabel = new Intl.DateTimeFormat(undefined, { timeZone, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(startMs));
            timeLabel = new Intl.DateTimeFormat(undefined, { timeZone, hour: '2-digit', minute: '2-digit' }).format(new Date(startMs));
            endTimeLabel = new Intl.DateTimeFormat(undefined, { timeZone, hour: '2-digit', minute: '2-digit' }).format(new Date(endMs));
        } catch { /* fallback already populated */ }
        return {
            index,
            startMs,
            endMs,
            startIso: new Date(startMs).toISOString(),
            endIso: new Date(endMs).toISOString(),
            dateLabel,
            timeLabel,
            endTimeLabel,
        };
    });
}

export function findScheduleConflicts(
    occurrences: Array<{ index: number; startMs: number; endMs: number }>,
    existingMeetings: ScheduleConflictTarget[],
): ScheduleConflictMatch[] {
    const matches: ScheduleConflictMatch[] = [];
    for (const occ of occurrences) {
        for (const meeting of existingMeetings) {
            if (meeting.status === 'cancelled' || meeting.status === 'ended' || meeting.status === 'expired') continue;
            const mStart = Date.parse(meeting.start);
            if (!Number.isFinite(mStart)) continue;
            const mEnd = meeting.end
                ? Date.parse(meeting.end)
                : mStart + (meeting.duration && meeting.duration > 0 ? meeting.duration : 60) * 60_000;
            if (!Number.isFinite(mEnd) || mEnd <= mStart) continue;
            if (occ.startMs < mEnd && occ.endMs > mStart) {
                matches.push({ occurrenceIndex: occ.index, meeting });
            }
        }
    }
    return matches;
}

export function suggestNextOpenSlot(
    durationMinutes: number,
    existingMeetings: ScheduleConflictTarget[],
    preferredStartMs: number,
    timeZone: string,
): { date: string; time: string } {
    const stepMs = 30 * 60_000;
    const minStart = Math.max(Date.now() + 15 * 60_000, preferredStartMs);
    let candidate = Math.ceil(minStart / stepMs) * stepMs;
    for (let attempt = 0; attempt < 96; attempt++) {
        const occ = [{ index: 0, startMs: candidate, endMs: candidate + durationMinutes * 60_000 }];
        if (findScheduleConflicts(occ, existingMeetings).length === 0) {
            return {
                date: formatDateInZone(candidate, timeZone),
                time: formatTimeInZone(candidate, timeZone),
            };
        }
        candidate += stepMs;
    }
    return defaultNextSlot(new Date(minStart), timeZone);
}

export function formatMeetingDateTime(iso: string, timeZone: string): string {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso;
    try {
        return new Intl.DateTimeFormat(undefined, {
            timeZone,
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
        }).format(new Date(ms));
    } catch {
        return new Date(ms).toLocaleString();
    }
}
