import crypto from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { sendMeetingInvitationEmail, type EmailDelivery } from '../../../shared/invitation-mail.cjs';
import meetingInvitation from '../../../shared/meeting-invitation.cjs';
import type { AuthPayload } from './auth.js';

export const inviteEmailSchema = z.string().trim().toLowerCase().email().max(255);

export const inviteMembersBody = z.object({
    inviteeUserIds: z.array(z.string().uuid()).max(50).optional().default([]),
    inviteeEmails: z.array(inviteEmailSchema).max(50).optional().default([]),
    invitees: z.array(z.object({
        email: inviteEmailSchema,
        role: z.enum(['participant', 'co-host']).default('participant'),
        displayName: z.string().trim().max(100).optional(),
    })).max(50).optional().default([]),
    assignedRole: z.enum(['participant', 'co-host']).default('participant'),
}).refine(
    v => v.inviteeUserIds.length > 0 || v.inviteeEmails.length > 0 || v.invitees.length > 0,
    { message: 'Select at least one member or enter at least one email address.' },
);

export interface MeetingTargetInfo {
    id: string;
    tenantId: string;
    meetingCode: string;
    title: string;
    description?: string;
    hostId: string;
    scheduledStart?: string | null;
    scheduledEnd?: string | null;
    meetingKind?: 'instant' | 'conference' | 'team' | 'town_hall' | 'webinar';
    rrule?: string;
}

export interface CreatedMeetingInvitation {
    id: string;
    inviteeUserId: string | null;
    displayName: string;
    email: string;
    inviteType: 'member' | 'external';
    assignedRole: 'participant' | 'co-host';
    status: string;
    isExternal: boolean;
}

type DbLike = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

interface ResolvedInviteeTarget {
    inviteeUserId: string | null;
    email: string;
    displayName: string;
    inviteType: 'member' | 'external';
    assignedRole: 'participant' | 'co-host';
    isExternal: boolean;
    notifySameTenant: boolean;
}

function hashToken(raw: string): string {
    return crypto.createHash('sha256').update(raw).digest('hex');
}

function defaultInviteExpiry(scheduledEnd?: string | null): string {
    const endMs = scheduledEnd ? Date.parse(scheduledEnd) : NaN;
    const minMs = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const targetMs = Number.isFinite(endMs) ? Math.max(minMs, endMs + 24 * 60 * 60 * 1000) : minMs;
    return new Date(targetMs).toISOString();
}

function buildJoinPath(meetingCode: string, rawInviteAccess?: string): string {
    const meetingHmac = meetingInvitation.createMeetingInviteToken(meetingCode);
    const params = new URLSearchParams({ invite: meetingHmac });
    if (rawInviteAccess) params.set('inviteAccess', rawInviteAccess);
    return `/meeting/${encodeURIComponent(meetingCode)}/preview?${params.toString()}`;
}

export function summarizeEmailDeliveries(deliveries: EmailDelivery[]): {
    emailDelivery: EmailDelivery;
    emailSummary: { sent: number; failed: number; disabled: number };
} {
    const sent = deliveries.filter(d => d === 'sent').length;
    const failed = deliveries.filter(d => d === 'failed').length;
    const disabled = deliveries.filter(d => d === 'disabled').length;
    const emailDelivery: EmailDelivery = sent > 0 ? 'sent' : failed > 0 ? 'failed' : 'disabled';
    return { emailDelivery, emailSummary: { sent, failed, disabled } };
}

/**
 * Resolve same-organisation users, cross-organisation users (EXT), and external
 * unregistered email addresses (EXT), persist invitations, create in-app notices,
 * and dispatch SMTP invitation emails.
 */
const EMAIL_BATCH_SIZE = 10;

export async function createAndSendMeetingInvitations(params: {
    pool: DbLike;
    rawPool: DbLike;
    meeting: MeetingTargetInfo;
    inviter: Pick<AuthPayload, 'sub' | 'tenantId' | 'displayName' | 'email'>;
    inviteeUserIds?: string[];
    inviteeEmails?: string[];
    invitees?: Array<{ email: string; role?: 'participant' | 'co-host'; displayName?: string }>;
    defaultRole?: 'participant' | 'co-host';
    skipEmail?: boolean;
}): Promise<{
    invitations: CreatedMeetingInvitation[];
    emailDelivery: EmailDelivery;
    emailSummary: { sent: number; failed: number; disabled: number; unsubscribed?: number };
}> {
    const {
        pool,
        rawPool,
        meeting,
        inviter,
        inviteeUserIds = [],
        inviteeEmails = [],
        invitees = [],
        defaultRole = 'participant',
        skipEmail = false,
    } = params;

    const inviterEmail = inviter.email?.trim().toLowerCase();
    const resolvedByKey = new Map<string, ResolvedInviteeTarget>();

    // 1. Resolve same-tenant directory user IDs
    const uniqueIds = [...new Set(inviteeUserIds.filter(id => id && id !== inviter.sub && id !== meeting.hostId))];
    if (uniqueIds.length > 0) {
        const usersResult = await pool.query(
            `SELECT id, display_name, email FROM users WHERE id = ANY($1) AND tenant_id = $2 AND is_active = true`,
            [uniqueIds, meeting.tenantId],
        );
        for (const u of usersResult.rows) {
            const email = String(u.email || '').trim().toLowerCase();
            if (!email || email === inviterEmail) continue;
            resolvedByKey.set(`email:${email}`, {
                inviteeUserId: u.id,
                email,
                displayName: u.display_name || email.split('@')[0],
                inviteType: 'member',
                assignedRole: defaultRole,
                isExternal: false,
                notifySameTenant: true,
            });
        }
    }

    // 2. Resolve explicit email inputs (can be same-org member, cross-org QS-VC user, or non-user EXT email)
    const emailInputs = new Map<string, { role: 'participant' | 'co-host'; displayName?: string }>();
    for (const rawEmail of inviteeEmails) {
        const clean = rawEmail.trim().toLowerCase();
        if (!clean || clean === inviterEmail) continue;
        if (!emailInputs.has(clean)) emailInputs.set(clean, { role: defaultRole });
    }
    for (const item of invitees) {
        const clean = item.email.trim().toLowerCase();
        if (!clean || clean === inviterEmail) continue;
        emailInputs.set(clean, { role: item.role || defaultRole, displayName: item.displayName });
    }

    for (const [cleanEmail, meta] of emailInputs) {
        if (resolvedByKey.has(`email:${cleanEmail}`)) {
            const existing = resolvedByKey.get(`email:${cleanEmail}`)!;
            existing.assignedRole = meta.role;
            continue;
        }
        const lookup = await rawPool.query(
            `SELECT * FROM public.qsvc_lookup_invitee_by_email($1)`,
            [cleanEmail],
        ).catch(() => ({ rows: [] as any[] }));
        const found = lookup.rows[0];
        if (found) {
            if (found.id === inviter.sub || found.id === meeting.hostId) continue;
            const sameTenant = found.tenant_id === meeting.tenantId;
            resolvedByKey.set(`email:${cleanEmail}`, {
                inviteeUserId: found.id,
                email: String(found.email || cleanEmail).trim().toLowerCase(),
                displayName: found.display_name || meta.displayName || cleanEmail.split('@')[0],
                inviteType: sameTenant ? 'member' : 'external',
                assignedRole: meta.role,
                isExternal: !sameTenant,
                notifySameTenant: sameTenant,
            });
        } else {
            resolvedByKey.set(`email:${cleanEmail}`, {
                inviteeUserId: null,
                email: cleanEmail,
                displayName: meta.displayName?.trim() || cleanEmail.split('@')[0],
                inviteType: 'external',
                // External addresses without a provisioned QS-VC account join as participants.
                assignedRole: 'participant',
                isExternal: true,
                notifySameTenant: false,
            });
        }
    }

    const targets = Array.from(resolvedByKey.values()).slice(0, 50);
    if (!targets.length) {
        return { invitations: [], emailDelivery: 'disabled', emailSummary: { sent: 0, failed: 0, disabled: 0 } };
    }

    const externalEmails = targets.filter(t => t.isExternal).map(t => t.email);
    const unsubscribedEmails = new Set<string>();
    if (externalEmails.length > 0 && !skipEmail) {
        const unsubRes = await rawPool.query(
            `SELECT lower(email) AS email FROM public.meeting_email_unsubscribes WHERE lower(email) = ANY($1)`,
            [externalEmails],
        ).catch(() => ({ rows: [] as any[] }));
        for (const row of unsubRes.rows) {
            if (typeof row?.email === 'string' && row.email.trim()) {
                unsubscribedEmails.add(row.email.trim().toLowerCase());
            }
        }
    }

    const expiresAt = defaultInviteExpiry(meeting.scheduledEnd);
    const createdInvitations: CreatedMeetingInvitation[] = [];
    const emailTasks: Array<{ target: ResolvedInviteeTarget; rawAccessToken?: string; sequence: number }> = [];
    let unsubscribedCount = 0;

    for (const target of targets) {
        const rawAccessToken = crypto.randomBytes(24).toString('base64url');
        const tokenHash = hashToken(rawAccessToken);
        const invId = uuidv4();

        let saved: any = null;
        if (target.inviteeUserId) {
            const existingRow = await pool.query(
                `SELECT id, invitation_status FROM meeting_invitations
                 WHERE meeting_id = $1 AND (invitee_user_id = $2 OR lower(invitee_email) = lower($3))
                 LIMIT 1`,
                [meeting.id, target.inviteeUserId, target.email],
            );
            if (existingRow.rows.length > 0) {
                const upd = await pool.query(
                    `UPDATE meeting_invitations
                     SET invitee_user_id = COALESCE(invitee_user_id, $2),
                         invitee_email = COALESCE(invitee_email, $3),
                         invitee_display_name = COALESCE(invitee_display_name, $4),
                         invite_type = $5,
                         assigned_role = $6,
                         is_external = $7,
                         invite_token_hash = $8,
                         expires_at = $9,
                         invitation_status = CASE WHEN invitation_status IN ('revoked', 'declined') THEN 'pending' ELSE invitation_status END,
                         responded_at = CASE WHEN invitation_status IN ('revoked', 'declined') THEN NULL ELSE responded_at END,
                         revoked_at = NULL
                     WHERE id = $1
                     RETURNING id, invitation_status`,
                    [
                        existingRow.rows[0].id,
                        target.inviteeUserId,
                        target.email,
                        target.displayName,
                        target.inviteType,
                        target.assignedRole,
                        target.isExternal,
                        tokenHash,
                        expiresAt,
                    ],
                );
                saved = upd.rows[0];
            } else {
                const ins = await pool.query(
                    `INSERT INTO meeting_invitations (
                        id, meeting_id, tenant_id, inviter_id, invitee_user_id,
                        invitee_email, invitee_display_name, invite_type, assigned_role,
                        is_external, invite_token_hash, invitation_status, expires_at
                     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',$12)
                     RETURNING id, invitation_status`,
                    [
                        invId,
                        meeting.id,
                        meeting.tenantId,
                        inviter.sub,
                        target.inviteeUserId,
                        target.email,
                        target.displayName,
                        target.inviteType,
                        target.assignedRole,
                        target.isExternal,
                        tokenHash,
                        expiresAt,
                    ],
                );
                saved = ins.rows[0];
            }
        } else {
            const ins = await pool.query(
                `INSERT INTO meeting_invitations (
                    id, meeting_id, tenant_id, inviter_id, invitee_user_id,
                    invitee_email, invitee_display_name, invite_type, assigned_role,
                    is_external, invite_token_hash, invitation_status, expires_at
                 ) VALUES ($1,$2,$3,$4,NULL,$5,$6,'external',$7,TRUE,$8,'pending',$9)
                 ON CONFLICT (meeting_id, lower(invitee_email)) WHERE invitee_email IS NOT NULL
                 DO UPDATE SET
                    invitee_display_name = COALESCE(EXCLUDED.invitee_display_name, meeting_invitations.invitee_display_name),
                    invite_token_hash = EXCLUDED.invite_token_hash,
                    is_external = TRUE,
                    expires_at = EXCLUDED.expires_at,
                    invitation_status = CASE WHEN meeting_invitations.invitation_status IN ('revoked', 'declined') THEN 'pending' ELSE meeting_invitations.invitation_status END,
                    responded_at = CASE WHEN meeting_invitations.invitation_status IN ('revoked', 'declined') THEN NULL ELSE meeting_invitations.responded_at END,
                    revoked_at = NULL
                 RETURNING id, invitation_status`,
                [
                    invId,
                    meeting.id,
                    meeting.tenantId,
                    inviter.sub,
                    target.email,
                    target.displayName,
                    target.assignedRole,
                    tokenHash,
                    expiresAt,
                ],
            );
            saved = ins.rows[0];
        }

        const effectiveId = saved?.id || invId;
        const effectiveStatus = saved?.invitation_status || 'pending';
        const sequence = Number.isInteger(saved?.invitation_sequence) ? saved.invitation_sequence : 0;

        if (target.inviteeUserId && target.notifySameTenant) {
            await pool.query(
                `INSERT INTO user_notifications (
                    id, tenant_id, recipient_user_id, notification_type, title, message, related_meeting_id, related_invitation_id
                 ) VALUES ($1,$2,$3,'meeting_invitation',$4,$5,$6,$7)
                 ON CONFLICT DO NOTHING`,
                [
                    uuidv4(),
                    meeting.tenantId,
                    target.inviteeUserId,
                    `Meeting invitation: ${meeting.title}`,
                    `${inviter.displayName} invited you as ${target.assignedRole === 'co-host' ? 'Co-host' : 'Participant'}.`,
                    meeting.id,
                    effectiveId,
                ],
            ).catch(() => {});
        }

        createdInvitations.push({
            id: effectiveId,
            inviteeUserId: target.inviteeUserId,
            displayName: target.displayName,
            email: target.email,
            inviteType: target.inviteType,
            assignedRole: target.assignedRole,
            status: effectiveStatus,
            isExternal: target.isExternal,
        });
        if (target.isExternal && unsubscribedEmails.has(target.email)) {
            unsubscribedCount += 1;
        } else {
            emailTasks.push({ target, rawAccessToken, sequence });
        }
    }

    if (skipEmail) {
        return { invitations: createdInvitations, emailDelivery: 'disabled', emailSummary: { sent: 0, failed: 0, disabled: createdInvitations.length } };
    }

    const deliveries: EmailDelivery[] = [];
    for (let i = 0; i < unsubscribedCount; i += 1) deliveries.push('disabled');
    for (let i = 0; i < emailTasks.length; i += EMAIL_BATCH_SIZE) {
        const batch = emailTasks.slice(i, i + EMAIL_BATCH_SIZE);
        const batchResults = await Promise.all(
            batch.map(({ target, rawAccessToken, sequence }) => {
                const unsubscribePath = target.isExternal
                    ? `/api/meetings/invitations/unsubscribe?token=${encodeURIComponent(meetingInvitation.createExternalUnsubscribeToken(target.email))}`
                    : undefined;
                return sendMeetingInvitationEmail({
                    to: target.email,
                    path: buildJoinPath(meeting.meetingCode, target.isExternal ? rawAccessToken : undefined),
                    title: meeting.title,
                    description: meeting.description,
                    meetingCode: meeting.meetingCode,
                    scheduledStart: meeting.scheduledStart ?? null,
                    scheduledEnd: meeting.scheduledEnd ?? null,
                    inviterName: inviter.displayName,
                    role: target.assignedRole,
                    isExternal: target.isExternal,
                    meetingKind: meeting.meetingKind,
                    sequence,
                    rrule: meeting.rrule,
                    unsubscribePath,
                });
            }),
        );
        deliveries.push(...batchResults);
    }

    const { emailDelivery, emailSummary } = summarizeEmailDeliveries(deliveries);
    return {
        invitations: createdInvitations,
        emailDelivery,
        emailSummary: unsubscribedCount > 0 ? { ...emailSummary, unsubscribed: unsubscribedCount } : emailSummary,
    };
}

export async function resendMeetingInvitationEmail(params: {
    pool: DbLike;
    rawPool?: DbLike;
    meeting: MeetingTargetInfo;
    invitationId: string;
    inviterName: string;
}): Promise<{ found: boolean; emailDelivery: EmailDelivery; unsubscribed?: boolean }> {
    const { pool, rawPool, meeting, invitationId, inviterName } = params;
    const rowRes = await pool.query(
        `SELECT i.id, i.assigned_role, i.invitation_status, i.is_external,
                COALESCE(i.invitee_email, u.email) AS email
         FROM meeting_invitations i
         LEFT JOIN users u ON u.id = i.invitee_user_id
         WHERE i.id = $1 AND i.meeting_id = $2`,
        [invitationId, meeting.id],
    );
    if (!rowRes.rows.length) return { found: false, emailDelivery: 'disabled' };
    const inv = rowRes.rows[0];
    if (!inv.email) return { found: true, emailDelivery: 'failed' };

    const normalizedEmail = String(inv.email).trim().toLowerCase();
    if (inv.is_external) {
        const unsubCheck = await (rawPool || pool).query(
            `SELECT public.qsvc_is_email_unsubscribed($1) AS unsubscribed`,
            [normalizedEmail],
        ).catch(() => ({ rows: [] as any[] }));
        if (unsubCheck.rows[0]?.unsubscribed === true) {
            return { found: true, emailDelivery: 'disabled', unsubscribed: true };
        }
    }

    let rawAccessToken: string | undefined;
    if (inv.is_external) {
        rawAccessToken = crypto.randomBytes(24).toString('base64url');
        await pool.query(
            `UPDATE meeting_invitations
             SET invite_token_hash = $2,
                 invitation_status = CASE WHEN invitation_status = 'revoked' THEN 'pending' ELSE invitation_status END,
                 revoked_at = NULL
             WHERE id = $1`,
            [inv.id, hashToken(rawAccessToken)],
        );
    }

    const seqRes = await pool.query(
        `UPDATE meeting_invitations
         SET invitation_sequence = invitation_sequence + 1
         WHERE id = $1
         RETURNING invitation_sequence`,
        [inv.id],
    ).catch(() => ({ rows: [] as any[] }));
    const sequence = Number.isInteger(seqRes.rows[0]?.invitation_sequence) ? seqRes.rows[0].invitation_sequence : 1;

    const unsubscribePath = inv.is_external
        ? `/api/meetings/invitations/unsubscribe?token=${encodeURIComponent(meetingInvitation.createExternalUnsubscribeToken(normalizedEmail))}`
        : undefined;

    const emailDelivery = await sendMeetingInvitationEmail({
        to: normalizedEmail,
        path: buildJoinPath(meeting.meetingCode, rawAccessToken),
        title: meeting.title,
        description: meeting.description,
        meetingCode: meeting.meetingCode,
        scheduledStart: meeting.scheduledStart ?? null,
        scheduledEnd: meeting.scheduledEnd ?? null,
        inviterName,
        role: inv.assigned_role || 'participant',
        isExternal: Boolean(inv.is_external),
        isReminder: true,
        meetingKind: meeting.meetingKind,
        sequence,
        rrule: meeting.rrule,
        unsubscribePath,
    });

    return { found: true, emailDelivery };
}

export async function notifyInviteesOfScheduleUpdate(params: {
    pool: DbLike;
    rawPool: DbLike;
    meeting: MeetingTargetInfo;
    inviterName: string;
}): Promise<{ updated: number; emailDelivery: EmailDelivery; emailSummary: { sent: number; failed: number; disabled: number } }> {
    const { pool, rawPool, meeting, inviterName } = params;
    const rowsRes = await pool.query(
        `UPDATE meeting_invitations i
         SET invitation_sequence = i.invitation_sequence + 1,
             expires_at = GREATEST(i.expires_at, $2::timestamptz)
         FROM (
             SELECT id, COALESCE(invitee_email, (SELECT email FROM users WHERE id = invitee_user_id)) AS email,
                    assigned_role, is_external
             FROM meeting_invitations
             WHERE meeting_id = $1 AND invitation_status IN ('pending', 'accepted')
         ) target
         WHERE i.id = target.id AND target.email IS NOT NULL
         RETURNING i.id, i.invitation_sequence, target.email, target.assigned_role, target.is_external`,
        [meeting.id, defaultInviteExpiry(meeting.scheduledEnd)],
    ).catch(() => ({ rows: [] as any[] }));

    if (!rowsRes.rows.length) {
        return { updated: 0, emailDelivery: 'disabled', emailSummary: { sent: 0, failed: 0, disabled: 0 } };
    }

    const externalEmails = rowsRes.rows
        .filter((row: any) => row.is_external && typeof row.email === 'string')
        .map((row: any) => String(row.email).trim().toLowerCase());
    const unsubscribed = new Set<string>();
    if (externalEmails.length > 0) {
        const unsubRes = await rawPool.query(
            `SELECT lower(email) AS email FROM public.meeting_email_unsubscribes WHERE lower(email) = ANY($1)`,
            [externalEmails],
        ).catch(() => ({ rows: [] as any[] }));
        for (const r of unsubRes.rows) {
            if (typeof r?.email === 'string') unsubscribed.add(r.email.trim().toLowerCase());
        }
    }

    const deliveries: EmailDelivery[] = [];
    for (let i = 0; i < rowsRes.rows.length; i += EMAIL_BATCH_SIZE) {
        const batch = rowsRes.rows.slice(i, i + EMAIL_BATCH_SIZE);
        const batchResults = await Promise.all(batch.map(async (row: any) => {
            const email = String(row.email).trim().toLowerCase();
            if (row.is_external && unsubscribed.has(email)) return 'disabled' as EmailDelivery;
            let rawAccessToken: string | undefined;
            if (row.is_external) {
                rawAccessToken = crypto.randomBytes(24).toString('base64url');
                await pool.query(
                    `UPDATE meeting_invitations SET invite_token_hash = $2 WHERE id = $1`,
                    [row.id, hashToken(rawAccessToken)],
                ).catch(() => {});
            }
            const unsubscribePath = row.is_external
                ? `/api/meetings/invitations/unsubscribe?token=${encodeURIComponent(meetingInvitation.createExternalUnsubscribeToken(email))}`
                : undefined;
            return sendMeetingInvitationEmail({
                to: email,
                path: buildJoinPath(meeting.meetingCode, rawAccessToken),
                title: meeting.title,
                description: meeting.description,
                meetingCode: meeting.meetingCode,
                scheduledStart: meeting.scheduledStart ?? null,
                scheduledEnd: meeting.scheduledEnd ?? null,
                inviterName,
                role: row.assigned_role || 'participant',
                isExternal: Boolean(row.is_external),
                isUpdate: true,
                meetingKind: meeting.meetingKind,
                sequence: Number.isInteger(row.invitation_sequence) ? row.invitation_sequence : 1,
                icsMethod: 'REQUEST',
                rrule: meeting.rrule,
                unsubscribePath,
            });
        }));
        deliveries.push(...batchResults);
    }

    const { emailDelivery, emailSummary } = summarizeEmailDeliveries(deliveries);
    return { updated: rowsRes.rows.length, emailDelivery, emailSummary };
}

export async function unsubscribeExternalEmail(params: {
    rawPool: DbLike;
    token: unknown;
    reason?: string;
}): Promise<{ ok: boolean; email?: string }> {
    const email = meetingInvitation.verifyExternalUnsubscribeToken(params.token);
    if (!email) return { ok: false };
    try {
        await params.rawPool.query(
            `SELECT public.qsvc_unsubscribe_external_email($1, $2)`,
            [email, params.reason || 'unsubscribe_link'],
        );
    } catch {
        await params.rawPool.query(
            `INSERT INTO public.meeting_email_unsubscribes (email, reason, unsubscribed_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (email) DO UPDATE SET unsubscribed_at = NOW()`,
            [email, params.reason || 'unsubscribe_link'],
        );
    }
    return { ok: true, email };
}

export function hashInviteAccessToken(rawToken: unknown): string | null {
    if (typeof rawToken !== 'string') return null;
    const trimmed = rawToken.trim();
    if (!trimmed || trimmed.length > 256) return null;
    return hashToken(trimmed);
}
