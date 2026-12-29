import { describe, expect, it } from 'vitest';
import {
    buildTimeZoneOptions,
    defaultNextSlot,
    findScheduleConflicts,
    formatTimeZoneOffset,
    generateOccurrencePreviews,
    resolveInitialDateTime,
    suggestNextOpenSlot,
    toZonedEpochMs,
} from '../lib/schedule-utils';
import { generateICS } from '../lib/calendar-integration';

describe('schedule-utils', () => {
    it('advances today slots into the future instead of defaulting to a past time', () => {
        const now = new Date('2026-12-29T10:12:00.000Z');
        const next = defaultNextSlot(now, 'UTC');
        expect(next).toEqual({ date: '2026-12-29', time: '10:30' });

        const resolvedPast = resolveInitialDateTime('2026-12-29', '09:00', now, 'UTC');
        expect(resolvedPast).toEqual({ date: '2026-12-29', time: '10:30' });

        const resolvedFuture = resolveInitialDateTime('2026-12-29', '14:00', now, 'UTC');
        expect(resolvedFuture).toEqual({ date: '2026-12-29', time: '14:00' });

        const resolvedNoDate = resolveInitialDateTime(null, null, now, 'UTC');
        expect(resolvedNoDate).toEqual({ date: '2026-12-30', time: '10:00' });
    });

    it('converts wall-clock date/time in an explicit IANA timezone to exact UTC epoch ms', () => {
        const kolkataMs = toZonedEpochMs('2026-12-30', '15:30', 'Asia/Kolkata');
        expect(new Date(kolkataMs).toISOString()).toBe('2026-12-30T10:00:00.000Z');

        const nyMs = toZonedEpochMs('2026-12-30', '10:00', 'America/New_York');
        expect(new Date(nyMs).toISOString()).toBe('2026-12-30T15:00:00.000Z');

        expect(formatTimeZoneOffset('Asia/Kolkata', kolkataMs)).toContain('GMT+5:30');
        expect(buildTimeZoneOptions('Asia/Kolkata').some(t => t.value === 'UTC')).toBe(true);
    });

    it('generates recurring occurrences and detects overlaps accurately while ignoring cancelled meetings', () => {
        const occs = generateOccurrencePreviews('2026-12-30', '10:00', 60, 'weekly', 3, 'UTC');
        expect(occs).toHaveLength(3);
        expect(occs.map(o => o.startIso)).toEqual([
            '2026-12-30T10:00:00.000Z',
            '2027-01-06T10:00:00.000Z',
            '2027-01-13T10:00:00.000Z',
        ]);

        const existing = [
            { id: 'c1', title: 'Cancelled Call', start: '2026-12-30T10:00:00.000Z', end: '2026-12-30T11:00:00.000Z', status: 'cancelled' },
            { id: 'm1', title: 'Weekly Sync', start: '2027-01-06T10:30:00.000Z', end: '2027-01-06T11:30:00.000Z', status: 'waiting' },
        ];
        const conflicts = findScheduleConflicts(occs, existing);
        expect(conflicts).toHaveLength(1);
        expect(conflicts[0]).toMatchObject({ occurrenceIndex: 1, meeting: { id: 'm1' } });

        const suggested = suggestNextOpenSlot(
            60,
            existing,
            Date.parse('2027-01-06T10:00:00.000Z'),
            'UTC',
        );
        expect(toZonedEpochMs(suggested.date, suggested.time, 'UTC')).toBeGreaterThanOrEqual(Date.parse('2027-01-06T11:30:00.000Z'));
    });

    it('escapes VALARM title/description and supports CANCEL status in generateICS', () => {
        const ics = generateICS({
            meetingCode: 'QS-TEST-01',
            title: 'Plan, Review; Sync',
            description: 'Agenda line 1\nAgenda line 2',
            attendees: [],
            startTime: new Date('2026-12-30T10:00:00.000Z'),
            endTime: new Date('2026-12-30T11:00:00.000Z'),
            timezone: 'UTC',
            meetingUrl: 'https://qsvcmeet.com/meeting/QS-TEST-01/preview',
            reminders: [{ minutes: 10, method: 'email' }],
            isPrivate: true,
            status: 'CANCELLED',
            sequence: 2,
        });
        expect(ics).toContain('METHOD:CANCEL');
        expect(ics).toContain('STATUS:CANCELLED');
        expect(ics).toContain('SEQUENCE:2');
        expect(ics).toContain('SUMMARY:Reminder: Plan\\, Review\\; Sync');
    });
});
