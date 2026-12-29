import { describe, expect, it, vi } from 'vitest';
import { editScheduleSchema, evaluateScheduleUpdate } from './schedule-helpers.js';
import { getScheduleQuota, WEEKLY_SCHEDULE_LIMIT } from './schedule-quota.js';
import { normalizeMeetingSettings } from './meeting-settings.js';
import { buildMeetingIcs } from '../../../shared/invitation-mail.cjs';

describe('schedule helpers, quota read, and ICS description', () => {
    it('computes remaining weekly schedule quota and next freed slot timestamp', async () => {
        const oldest = '2026-12-23T08:00:00.000Z';
        const fullPool = {
            query: vi.fn().mockResolvedValueOnce({ rows: [{ used: 7, oldest }] }),
        };
        const full = await getScheduleQuota(fullPool, { sub: 'u1', tenantId: 't1' });
        expect(full).toEqual({
            limit: WEEKLY_SCHEDULE_LIMIT,
            used: 7,
            remaining: 0,
            windowHours: 168,
            nextSlotAt: '2026-12-30T08:00:00.000Z',
        });

        const emptyPool = {
            query: vi.fn().mockResolvedValueOnce({ rows: [{ used: 0, oldest: null }] }),
        };
        expect(await getScheduleQuota(emptyPool, { sub: 'u1', tenantId: 't1' })).toEqual({
            limit: WEEKLY_SCHEDULE_LIMIT,
            used: 0,
            remaining: 7,
            windowHours: 168,
            nextSlotAt: null,
        });
    });

    it('preserves format and waiting room on reschedule while validating future timestamps and window', () => {
        const now = Date.parse('2026-12-29T10:00:00.000Z');
        const existing = {
            title: 'Sprint Review',
            scheduled_start: '2026-12-30T10:00:00.000Z',
            scheduled_end: '2026-12-30T11:00:00.000Z',
            settings: { meetingKind: 'team', webinar: false, waitingRoom: true, e2eeRequired: true, maxParticipants: 50 },
        };

        const past = evaluateScheduleUpdate({
            existing,
            patch: { scheduledStart: '2026-12-29T09:00:00.000Z' },
            enforceWindow: false,
            now,
        });
        expect(past.ok).toBe(false);

        const outsideWindow = evaluateScheduleUpdate({
            existing,
            patch: { scheduledStart: '2027-01-10T10:00:00.000Z' },
            enforceWindow: true,
            now,
        });
        expect(outsideWindow.ok).toBe(false);

        const badEnd = evaluateScheduleUpdate({
            existing,
            patch: {
                scheduledStart: '2026-12-31T12:00:00.000Z',
                scheduledEnd: '2026-12-31T11:00:00.000Z',
            },
            enforceWindow: false,
            now,
        });
        expect(badEnd.ok).toBe(false);

        const ok = evaluateScheduleUpdate({
            existing,
            patch: {
                title: 'Q1 Sprint Review',
                scheduledStart: '2026-12-31T12:00:00.000Z',
                settings: {
                    meetingKind: 'webinar',
                    description: 'Walk through <b>Q1</b> roadmap.',
                    timezone: 'Asia/Kolkata',
                    e2eeRequired: false,
                },
            },
            enforceWindow: false,
            now,
        });
        expect(ok.ok).toBe(true);
        if (ok.ok) {
            expect(ok.title).toBe('Q1 Sprint Review');
            expect(ok.scheduledEnd).toBe('2026-12-31T13:00:00.000Z');
            expect(ok.scheduleChanged).toBe(true);
            expect(ok.settings.meetingKind).toBe('team');
            expect(ok.settings.waitingRoom).toBe(true);
            expect(ok.settings.e2eeRequired).toBe(false);
            expect(ok.settings.description).toBe('Walk through Q1 roadmap.');
            expect(ok.settings.timezone).toBe('Asia/Kolkata');
        }
    });

    it('accepts cancel and update actions via discriminated union schema', () => {
        const schema = editScheduleSchema(500);
        expect(schema.safeParse({ action: 'cancel' }).success).toBe(true);
        expect(schema.safeParse({ action: 'update', title: 'Renamed', notifyInvitees: false }).success).toBe(true);
        expect(schema.safeParse({ action: 'update', settings: { timezone: 'Invalid TZ!!' } }).success).toBe(false);
        expect(schema.safeParse({ action: 'delete' }).success).toBe(false);
    });

    it('sanitizes description and timezone in normalizeMeetingSettings', () => {
        const normalized = normalizeMeetingSettings({
            meetingKind: 'conference',
            description: '  <script>x</script>Review agenda  ',
            timezone: 'Not/A_Real_Zone',
        }) as Record<string, unknown>;
        expect(normalized.description).toBe('xReview agenda');
        expect(normalized.timezone).toBeUndefined();
    });

    it('includes sanitized agenda description in generated ICS payload', () => {
        const ics = buildMeetingIcs({
            meetingCode: 'QS-ABC123',
            title: 'Architecture Review',
            description: 'Line 1, item; next\nLine 2',
            scheduledStart: '2026-12-30T10:00:00.000Z',
            scheduledEnd: '2026-12-30T11:00:00.000Z',
            joinUrl: 'https://qsvcmeet.com/meeting/QS-ABC123/preview',
            meetingKind: 'team',
        });
        expect(ics).toContain('DESCRIPTION:Line 1\\, item\\; next\\nLine 2\\nJoin QS-VC Meeting:');
        expect(ics).toContain('UID:QS-ABC123@qsvc');
    });
});
