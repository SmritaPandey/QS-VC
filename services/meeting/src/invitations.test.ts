import { describe, expect, it, vi } from 'vitest';
import { createAndSendMeetingInvitations, resendMeetingInvitationEmail, unsubscribeExternalEmail } from './invitations.js';
import * as mail from '../../../shared/invitation-mail.cjs';
import meetingInvitation from '../../../shared/meeting-invitation.cjs';

const UUID_HOST = '00000000-0000-4000-8000-000000000001';
const UUID_TENANT_A = '00000000-0000-4000-8000-000000000010';
const UUID_TENANT_B = '00000000-0000-4000-8000-000000000020';
const UUID_USER_INTERNAL = '00000000-0000-4000-8000-000000000002';
const UUID_USER_CROSS_ORG = '00000000-0000-4000-8000-000000000003';
const UUID_MEETING = '00000000-0000-4000-8000-000000000099';

describe('external & email meeting invitations', () => {
    it('classifies same-tenant members, cross-tenant EXT users, and unregistered EXT emails properly', async () => {
        const queries: Array<{ sql: string; params?: unknown[] }> = [];
        const db = {
            query: vi.fn(async (sql: string, params?: unknown[]) => {
                queries.push({ sql, params });
                if (sql.includes('FROM users WHERE id = ANY')) {
                    return { rows: [{ id: UUID_USER_INTERNAL, display_name: 'Internal Mate', email: 'mate@org-a.com' }] };
                }
                if (sql.includes('qsvc_lookup_invitee_by_email')) {
                    const email = String(params?.[0] || '').toLowerCase();
                    if (email === 'partner@org-b.com') {
                        return { rows: [{ id: UUID_USER_CROSS_ORG, tenant_id: UUID_TENANT_B, email: 'partner@org-b.com', display_name: 'Partner Exec', is_active: true }] };
                    }
                    return { rows: [] };
                }
                if (sql.includes('FROM meeting_invitations') && sql.includes('SELECT id')) {
                    return { rows: [] };
                }
                if (sql.includes('INSERT INTO meeting_invitations')) {
                    return { rows: [{ id: params?.[0], invitation_status: 'pending' }] };
                }
                return { rows: [] };
            }),
        };

        const out = await createAndSendMeetingInvitations({
            pool: db,
            rawPool: db,
            meeting: {
                id: UUID_MEETING,
                tenantId: UUID_TENANT_A,
                meetingCode: 'QS-EXT-1234',
                title: 'Partner Sync',
                hostId: UUID_HOST,
            },
            inviter: {
                sub: UUID_HOST,
                tenantId: UUID_TENANT_A,
                displayName: 'Host User',
                email: 'host@org-a.com',
            },
            inviteeUserIds: [UUID_USER_INTERNAL],
            inviteeEmails: ['partner@org-b.com', 'guest.outside@external.io', 'host@org-a.com'],
            defaultRole: 'co-host',
            skipEmail: true,
        });

        expect(out.invitations).toHaveLength(3);
        const internal = out.invitations.find(i => i.email === 'mate@org-a.com');
        const crossOrg = out.invitations.find(i => i.email === 'partner@org-b.com');
        const unregistered = out.invitations.find(i => i.email === 'guest.outside@external.io');

        expect(internal).toMatchObject({ inviteType: 'member', isExternal: false, assignedRole: 'co-host' });
        expect(crossOrg).toMatchObject({ inviteType: 'external', isExternal: true, inviteeUserId: UUID_USER_CROSS_ORG, assignedRole: 'co-host' });
        expect(unregistered).toMatchObject({ inviteType: 'external', isExternal: true, inviteeUserId: null, assignedRole: 'participant' });

        // Host email must not invite the host themselves
        expect(out.invitations.some(i => i.email === 'host@org-a.com')).toBe(false);

        // Notifications are only written in the host's tenant (same-tenant member only) to satisfy tenant RLS
        const notifInserts = queries.filter(q => q.sql.includes('INSERT INTO user_notifications'));
        expect(notifInserts).toHaveLength(1);
        expect(notifInserts[0].params?.[2]).toBe(UUID_USER_INTERNAL);
    });

    it('issues and verifies time-limited meeting roster tokens', () => {
        const secret = 'test-invitation-secret-32-chars!!';
        const token = meetingInvitation.createMeetingRosterToken('QS-ROSTER-1', 'peer-42', 60_000, secret);
        expect(meetingInvitation.verifyMeetingRosterToken('QS-ROSTER-1', token, Date.now(), secret)).toBe(true);
        expect(meetingInvitation.verifyMeetingRosterToken('OTHER-CODE', token, Date.now(), secret)).toBe(false);
        expect(meetingInvitation.verifyMeetingRosterToken('QS-ROSTER-1', token, Date.now() + 120_000, secret)).toBe(false);
    });

    it('handles resend lookups cleanly when SMTP is disabled', async () => {
        const db = {
            query: vi.fn(async (sql: string) => {
                if (sql.includes('FROM meeting_invitations')) {
                    return { rows: [{ id: 'inv-1', assigned_role: 'participant', invitation_status: 'pending', is_external: true, email: 'ext@example.com' }] };
                }
                return { rows: [] };
            }),
        };
        const res = await resendMeetingInvitationEmail({
            pool: db,
            meeting: { id: UUID_MEETING, tenantId: UUID_TENANT_A, meetingCode: 'QS-EXT-1234', title: 'Sync', hostId: UUID_HOST },
            invitationId: 'inv-1',
            inviterName: 'Host',
        });
        expect(res.found).toBe(true);
        expect(['disabled', 'sent', 'failed']).toContain(res.emailDelivery);
    });

    it('batches SMTP delivery and skips unsubscribed external addresses', async () => {
        const sendSpy = vi.spyOn(mail, 'sendMeetingInvitationEmail').mockResolvedValue('sent');
        try {
            const db = {
                query: vi.fn(async (sql: string, params?: unknown[]) => {
                    if (sql.includes('meeting_email_unsubscribes')) {
                        return { rows: [{ email: 'optedout@external.io' }] };
                    }
                    if (sql.includes('INSERT INTO meeting_invitations')) {
                        return { rows: [{ id: params?.[0], invitation_status: 'pending' }] };
                    }
                    return { rows: [] };
                }),
            };
            const batchEmails = [
                'optedout@external.io',
                ...Array.from({ length: 14 }, (_, i) => `guest${i}@external.io`),
            ];

            const out = await createAndSendMeetingInvitations({
                pool: db,
                rawPool: db,
                meeting: {
                    id: UUID_MEETING,
                    tenantId: UUID_TENANT_A,
                    meetingCode: 'QS-TH-2026',
                    title: 'Quarterly Town Hall',
                    hostId: UUID_HOST,
                    scheduledStart: '2026-12-22T12:00:00.000Z',
                    scheduledEnd: '2026-12-22T13:00:00.000Z',
                    meetingKind: 'town_hall',
                },
                inviter: {
                    sub: UUID_HOST,
                    tenantId: UUID_TENANT_A,
                    displayName: 'Host',
                    email: 'host@org-a.com',
                },
                inviteeEmails: batchEmails,
            });

            expect(out.invitations).toHaveLength(15);
            expect(sendSpy).toHaveBeenCalledTimes(14);
            expect(out.emailSummary.sent).toBe(14);
            expect(out.emailSummary.disabled).toBe(1);
            expect(out.emailSummary.unsubscribed).toBe(1);
            expect(sendSpy.mock.calls.some(c => c[0].to === 'optedout@external.io')).toBe(false);
        } finally {
            sendSpy.mockRestore();
        }
    });

    it('verifies unsubscribe tokens and records opt-out cleanly', async () => {
        const token = meetingInvitation.createExternalUnsubscribeToken('OptOut@External.org');
        const queries: Array<{ sql: string; params?: unknown[] }> = [];
        const rawPool = {
            query: vi.fn(async (sql: string, params?: unknown[]) => {
                queries.push({ sql, params });
                return { rows: [{ ok: true }] };
            }),
        };

        const bad = await unsubscribeExternalEmail({ rawPool, token: 'invalid-token' });
        expect(bad.ok).toBe(false);
        expect(queries).toHaveLength(0);

        const good = await unsubscribeExternalEmail({ rawPool, token, reason: 'one_click' });
        expect(good).toEqual({ ok: true, email: 'optout@external.org' });
        expect(queries[0].params?.[0]).toBe('optout@external.org');
    });
});
