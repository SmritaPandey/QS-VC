import { describe, it, expect, vi } from 'vitest';
import {
    approvalExpirationDate,
    createWebinarRoomSchema,
    validateWebinarAnswers,
    webinarBody,
} from './webinar-validation.js';
import { webinarsRouter } from './webinars.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';
const RECEIPT_43 = 'A'.repeat(43);

function mockResponse() {
    const res: Record<string, any> = {
        set: vi.fn().mockReturnThis(),
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
        sendStatus: vi.fn().mockReturnThis(),
    };
    return res;
}

function getHandler(router: any, method: string, path: string) {
    const layer = router.stack.find((entry: any) => entry.route?.path === path && entry.route.methods[method]);
    if (!layer) throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
    return layer.route.stack.at(-1).handle;
}

describe('webinar validation & normalization', () => {
    it('strips empty select options, drops stale options on non-select fields, and defaults branding/speakers cleanly', () => {
        const parsed = webinarBody.safeParse({
            meetingId: UUID_A,
            title: '  Quantum Security Briefing  ',
            description: null,
            registrationLimit: '250',
            published: true,
            customFields: [
                { id: 'role', label: 'Role ', type: 'select', required: true, options: [' Engineer ', '', '   ', 'Architect'] },
                { id: 'org', label: 'Organisation', type: 'text', required: false, options: ['', 'leftover'] },
            ],
            branding: { logoUrl: '/assets/logo.png', backgroundUrl: null, introVideoUrl: 'http://localhost:5173/intro.mp4', accent: '#067' },
            speakers: [{ name: 'Dr. Rao', role: 'speaker', userId: '' }, { name: 'Mod', role: 'moderator', userId: null }],
        });

        expect(parsed.success).toBe(true);
        if (!parsed.success) return;
        expect(parsed.data.title).toBe('Quantum Security Briefing');
        expect(parsed.data.description).toBe('');
        expect(parsed.data.registrationLimit).toBe(250);
        expect(parsed.data.customFields[0].options).toEqual(['Engineer', 'Architect']);
        expect(parsed.data.customFields[1].options).toBeUndefined();
        expect(parsed.data.branding).toEqual({
            logoUrl: '/assets/logo.png',
            backgroundUrl: '',
            introVideoUrl: 'http://localhost:5173/intro.mp4',
            accent: '#006677',
        });
        expect(parsed.data.speakers).toEqual([
            { name: 'Dr. Rao', role: 'speaker', userId: undefined },
            { name: 'Mod', role: 'moderator', userId: undefined },
        ]);
    });

    it('rejects unsafe media URLs, credentials in URLs, and select fields without valid options', () => {
        for (const badUrl of ['javascript:alert(1)', 'https://user:pass@cdn.example.com/a.png', '//evil.example/a.png', 'http://public-insecure.example/a.png']) {
            const parsed = webinarBody.safeParse({
                meetingId: UUID_A,
                title: 'Briefing',
                registrationLimit: 100,
                customFields: [],
                branding: { logoUrl: badUrl, accent: '#006d77' },
                speakers: [],
            });
            expect(parsed.success).toBe(false);
        }

        const emptySelect = webinarBody.safeParse({
            meetingId: UUID_A,
            title: 'Briefing',
            registrationLimit: 100,
            customFields: [{ id: 'track', label: 'Track', type: 'select', required: true, options: ['  ', ''] }],
            branding: {},
            speakers: [],
        });
        expect(emptySelect.success).toBe(false);
    });

    it('validates custom answers gracefully even when stale keys exist and returns field-level errors', () => {
        const fields = [
            { id: 'org', label: 'Organisation', type: 'text' as const, required: true },
            { id: 'track', label: 'Track', type: 'select' as const, required: false, options: ['PQC', 'Architecture'] },
        ];
        const valid = validateWebinarAnswers(fields, { org: '  ISRO  ', track: 'PQC', removed_legacy_field: 'ignored' });
        expect(valid).toEqual({ ok: true, answers: { org: 'ISRO', track: 'PQC' } });

        const invalid = validateWebinarAnswers(fields, { org: '   ', track: 'Unknown' });
        expect(invalid.ok).toBe(false);
        if (!invalid.ok) {
            expect(invalid.fieldErrors['answers.org']).toContain('required');
            expect(invalid.fieldErrors['answers.track']).toContain('available option');
        }
    });

    it('computes non-1970 guest-token expiration for instant rooms (null schedule) and past/future scheduled rooms', () => {
        const now = Date.UTC(2026, 5, 1, 12, 0, 0);
        const instantExpiry = approvalExpirationDate(null, null, now);
        expect(instantExpiry.getTime()).toBe(now + 7 * 86_400_000);

        const futureEnd = new Date(now + 48 * 3600_000).toISOString();
        expect(approvalExpirationDate(futureEnd, null, now).getTime()).toBe(Date.parse(futureEnd) + 86_400_000);

        const pastStart = new Date(now - 3600_000).toISOString();
        expect(approvalExpirationDate(null, pastStart, now).getTime()).toBe(now + 86_400_000);
    });

    it('validates webinar room creation dates and bounds', () => {
        const schema = createWebinarRoomSchema(500);
        const instant = schema.safeParse({ title: 'Keynote Room', maxParticipants: '300', e2eeRequired: true });
        expect(instant.success).toBe(true);
        const invalidEnd = schema.safeParse({ title: 'Keynote', scheduledEnd: '2027-01-01T12:00:00Z' });
        expect(invalidEnd.success).toBe(false);
    });
});

describe('webinar router 400 prevention & lifecycle endpoints', () => {
    it('provisions a persisted webinar room directly via POST /rooms', async () => {
        const query = vi.fn(async (sql: string) => {
            if (sql.includes('INSERT INTO public.meetings')) {
                return {
                    rows: [{
                        id: UUID_B,
                        title: 'PQC Webinar',
                        meetingCode: 'QS-TEST-WEBN-ROOM',
                        scheduledStart: null,
                        scheduledEnd: null,
                        status: 'waiting',
                    }],
                };
            }
            return { rows: [] };
        });
        const client = { query, release: vi.fn() };
        const router = webinarsRouter({ connect: vi.fn(async () => client) } as any, vi.fn(), vi.fn());
        const handler = getHandler(router, 'post', '/rooms');
        const res = mockResponse();

        await handler({
            body: { title: 'PQC Webinar', maxParticipants: 200, e2eeRequired: true },
            user: { sub: UUID_A, tenantId: UUID_C },
        }, res);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith({
            meeting: expect.objectContaining({ id: UUID_B, title: 'PQC Webinar', meetingCode: 'QS-TEST-WEBN-ROOM' }),
        });
        expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO public.meetings'))).toBe(true);
    });

    it('returns fieldErrors JSON (never empty 400) on missing meetingId or bad receipt', async () => {
        const router = webinarsRouter({ query: vi.fn(), connect: vi.fn() } as any, vi.fn(), vi.fn());
        const createHandler = getHandler(router, 'post', '/');
        const createRes = mockResponse();
        await createHandler({
            params: {},
            body: { meetingId: '', title: '', registrationLimit: 100, published: false, customFields: [], branding: {}, speakers: [] },
            user: { sub: UUID_A, tenantId: UUID_C },
        }, createRes);

        expect(createRes.status).toHaveBeenCalledWith(400);
        expect(createRes.json).toHaveBeenCalledWith(expect.objectContaining({
            error: expect.any(String),
            fieldErrors: expect.objectContaining({ meetingId: expect.any(String) }),
        }));

        const statusHandler = getHandler(router, 'post', '/public/:publicId/status');
        const badStatusRes = mockResponse();
        await statusHandler({ params: { publicId: UUID_A }, body: { receipt: 'bad-short' } }, badStatusRes);
        expect(badStatusRes.status).toHaveBeenCalledWith(400);
        expect(badStatusRes.json).toHaveBeenCalledWith(expect.objectContaining({ invalidReceipt: true }));
    });

    it('issues non-1970 token expiry when approving an unscheduled/instant webinar registrant', async () => {
        const queries: Array<{ sql: string; values?: unknown[] }> = [];
        const query = vi.fn(async (sql: string, values?: unknown[]) => {
            queries.push({ sql, values });
            if (sql.includes('FROM public.webinars w')) {
                return { rows: [{ id: UUID_A, meetingId: UUID_B, registrationLimit: 100, scheduledStart: null, scheduledEnd: null }] };
            }
            if (sql.includes('FROM public.webinar_registrations WHERE id=')) {
                return { rows: [{ id: UUID_C, access_key_hash: 'hash123' }] };
            }
            if (sql.includes('COUNT(*)::int AS count')) {
                return { rows: [{ count: 0 }] };
            }
            return { rows: [] };
        });
        const client = { query, release: vi.fn() };
        const router = webinarsRouter({ connect: vi.fn(async () => client) } as any, vi.fn(), vi.fn());
        const approveHandler = getHandler(router, 'patch', '/:id/registrations/:registrationId');
        const res = mockResponse();

        await approveHandler({
            params: { id: UUID_A, registrationId: UUID_C },
            body: { status: 'approved' },
            user: { sub: UUID_A, tenantId: UUID_B },
        }, res);

        expect(res.json).toHaveBeenCalledWith({ status: 'approved' });
        const tokenInsert = queries.find(q => q.sql.includes('INSERT INTO public.guest_access_tokens'));
        expect(tokenInsert).toBeTruthy();
        const expiresAt = tokenInsert?.values?.[5] as Date;
        expect(expiresAt).toBeInstanceOf(Date);
        expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    });

    it('accepts padded 43-char receipt on status lookup without returning 400', async () => {
        const query = vi.fn(async (sql: string) => {
            if (sql.includes('qsvc_public_webinar')) return { rows: [{ id: UUID_A, tenant_id: UUID_B }] };
            if (sql.includes('FROM public.webinar_registrations r')) return { rows: [{ status: 'approved', meetingCode: 'QS-AAAA-BBBB-CCCC' }] };
            return { rows: [] };
        });
        const client = { query, release: vi.fn() };
        const router = webinarsRouter({ query, connect: vi.fn(async () => client) } as any, vi.fn(), vi.fn());
        const statusHandler = getHandler(router, 'post', '/public/:publicId/status');
        const res = mockResponse();

        await statusHandler({ params: { publicId: UUID_A }, body: { receipt: `  ${RECEIPT_43}  ` } }, res);
        expect(res.json).toHaveBeenCalledWith({ status: 'approved', meetingCode: 'QS-AAAA-BBBB-CCCC' });
    });
});
