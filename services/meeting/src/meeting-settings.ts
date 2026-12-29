export type MeetingKind = 'instant' | 'conference' | 'team' | 'town_hall' | 'webinar';

function safeTimeZone(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64 || !/^[A-Za-z0-9_/+.-]+$/.test(trimmed)) return undefined;
    try {
        Intl.DateTimeFormat(undefined, { timeZone: trimmed });
        return trimmed;
    } catch {
        return undefined;
    }
}

export function normalizeMeetingSettings(settings?: object) {
    const value = (settings || {}) as Record<string, unknown>;
    const { description: rawDescription, timezone: rawTimezone, ...rest } = value;
    const meetingKind: MeetingKind = value.meetingKind === 'instant' || value.meetingKind === 'team' || value.meetingKind === 'town_hall' || value.meetingKind === 'webinar'
        ? value.meetingKind
        : value.meetingKind === 'conference' ? 'conference' : value.webinar === true ? 'town_hall' : 'conference';
    const description = typeof rawDescription === 'string'
        ? rawDescription.replace(/<[^>]*>/g, '').trim().slice(0, 2000) || undefined
        : undefined;
    const timezone = safeTimeZone(rawTimezone);

    return {
        ...rest,
        meetingKind,
        webinar: meetingKind === 'town_hall' || meetingKind === 'webinar',
        waitingRoom: true,
        ...(description !== undefined ? { description } : {}),
        ...(timezone !== undefined ? { timezone } : {}),
    };
}
