import { sendWorkspaceInvitation } from '../../../shared/invitation-mail.cjs';
import express from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { inTenant, isProof, proofHash } from './sso-store.js';
import {
    assertSeatAvailable,
    bearerToken,
    clearUserSessions,
    defaultBusinessSeatLimit,
    departmentSchema,
    emailSchema,
    formatZodError,
    invitationLink,
    isCallerPlatformAdmin,
    issueTokenPair,
    nameSchema,
    optionalEmailSchema,
    platformAdminEndpoint,
    resolveBusinessEntitlementPlan,
    resolveBusinessWorkspaceTenant,
    roleRank,
    WorkspaceError,
    wrapRoute,
    type VerifiedActor,
    type VerifiedFn,
    type WorkspaceRole,
} from './workspace-governance-helpers.js';
import {
    claimPendingBusinessInvitation,
    deriveTeamName,
    getPendingInvitesForEmail,
    getUserBusinessMembership,
    lookupActiveUserByEmail,
    previewWorkspaceInvitation,
    provisionBusinessFromActivePlan,
    resolvePersonalFallbackTenantId,
    syncBusinessPlanWorkspace,
} from './workspace-provisioning.js';

const optionalNameSchema = z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    nameSchema.optional(),
);
const optionalSeatLimitSchema = z.preprocess(
    value => (value === '' || value === null ? undefined : value),
    z.coerce.number().int().min(1, 'Seat limit must be at least 1').max(500, 'Seat limit cannot exceed 500').optional(),
);

const setupWorkspaceSchema = z.object({ name: optionalNameSchema });
const addMemberSchema = z.object({ email: emailSchema, role: z.enum(['admin', 'manager', 'member']).default('member'), department: departmentSchema, inviteOnly: z.boolean().optional() });
const updateMemberSchema = z.object({
    role: z.enum(['admin', 'manager', 'member']).optional(),
    department: departmentSchema,
    status: z.enum(['active', 'deactivated']).optional(),
}).refine(v => v.role !== undefined || v.department !== undefined || v.status !== undefined, { message: 'Provide role, department, or status to update.' });
const settingsPatchSchema = z.object({
    name: optionalNameSchema,
    settings: z.object({ allowRecording: z.boolean().optional(), allowAiNotes: z.boolean().optional(), defaultWaitingRoom: z.boolean().optional() }).optional(),
});
const adminCreateTeamSchema = z.object({
    ownerEmail: emailSchema,
    name: optionalNameSchema,
    plan: z.enum(['business', 'business_trial', 'business_plus']).default('business'),
    seatLimit: optionalSeatLimitSchema,
});
const adminPatchTeamSchema = z.object({
    name: optionalNameSchema,
    plan: z.enum(['business', 'business_trial', 'business_plus']).optional(),
    seatLimit: optionalSeatLimitSchema,
    isActive: z.boolean().optional(),
    ownerEmail: optionalEmailSchema,
});

function requireBusinessSeat(db: PoolClient, workspaceId: string, needed = 1) {
    return assertSeatAvailable(db, {
        lockSql: 'SELECT seat_limit FROM public.business_workspaces WHERE id = $1 FOR UPDATE',
        activeCountSql: `SELECT count(*)::text AS count FROM public.business_workspace_members WHERE workspace_id = $1 AND status = 'active'`,
        pendingCountSql: `SELECT count(*)::text AS count FROM public.business_workspace_invitations WHERE workspace_id = $1 AND accepted_at IS NULL AND expires_at > NOW()`,
        scopeId: workspaceId,
        needed,
        notFoundMessage: 'Business workspace not found.',
        limitReachedMessage: (used, limit) => `Business plan seat limit reached (${used}/${limit} seats). Upgrade or increase seats to add more team members.`,
    });
}

function logBusinessAudit(
    db: PoolClient,
    workspaceId: string,
    tenantId: string,
    action: string,
    opts: { actorId?: string | null; targetUserId?: string | null; details?: Record<string, unknown> } = {},
) {
    return db.query(
        `INSERT INTO public.business_workspace_audit (workspace_id, tenant_id, actor_id, target_user_id, action, details)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [workspaceId, tenantId, opts.actorId ?? null, opts.targetUserId ?? null, action, JSON.stringify(opts.details || {})],
    );
}

async function resolveCallerBusinessContext(db: PoolClient, actor: VerifiedActor) {
    const memberRes = await db.query<{ workspace_id: string; role: WorkspaceRole }>(
        `SELECT bm.workspace_id, bm.role
         FROM public.business_workspace_members bm
         JOIN public.business_workspaces bw ON bw.id = bm.workspace_id
         WHERE bm.user_id = $1 AND bm.tenant_id = $2 AND bm.status = 'active' AND bw.is_active = true
         LIMIT 1`,
        [actor.sub, actor.tenantId],
    );
    if (memberRes.rows.length) return { workspaceId: memberRes.rows[0].workspace_id, myRole: memberRes.rows[0].role };

    const ownerRes = await db.query<{ id: string }>(
        'SELECT id FROM public.business_workspaces WHERE owner_user_id = $1 AND tenant_id = $2 AND is_active = true LIMIT 1',
        [actor.sub, actor.tenantId],
    );
    return ownerRes.rows.length ? { workspaceId: ownerRes.rows[0].id, myRole: 'owner' as WorkspaceRole } : null;
}

async function buildBusinessSnapshot(db: PoolClient, workspaceId: string, myRole: WorkspaceRole | 'platform_admin', callerId: string) {
    const wsRes = await db.query<Record<string, any>>(
        `SELECT bw.id, bw.tenant_id, bw.owner_user_id, bw.pending_owner_email, bw.name, bw.plan, bw.seat_limit,
                bw.settings, bw.is_active, bw.billing_source, bw.payment_subscription_id, bw.plan_expires_at, bw.created_at,
                COALESCE(o.email, bw.pending_owner_email) AS owner_email,
                COALESCE(o.display_name, bw.pending_owner_email) AS owner_name
         FROM public.business_workspaces bw LEFT JOIN public.users o ON o.id = bw.owner_user_id WHERE bw.id = $1`,
        [workspaceId],
    );
    if (!wsRes.rows.length) throw new WorkspaceError(404, 'Business workspace not found.');
    const ws = wsRes.rows[0];

    const membersRes = await db.query<Record<string, any>>(
        `SELECT bm.user_id, u.email, u.display_name, bm.role, bm.department, bm.status,
                bm.added_by, adder.email AS added_by_email, adder.display_name AS added_by_name,
                bm.created_at, bm.updated_at
         FROM public.business_workspace_members bm
         JOIN public.users u ON u.id = bm.user_id
         LEFT JOIN public.users adder ON adder.id = bm.added_by
         WHERE bm.workspace_id = $1
         ORDER BY CASE bm.role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2 WHEN 'manager' THEN 3 ELSE 4 END, bm.status ASC, bm.created_at ASC`,
        [workspaceId],
    );

    const invRes = await db.query<Record<string, any>>(
        `SELECT bi.id, bi.email, bi.role, bi.department, bi.invited_by, u.email AS invited_by_email, bi.created_at, bi.expires_at
         FROM public.business_workspace_invitations bi
         LEFT JOIN public.users u ON u.id = bi.invited_by
         WHERE bi.workspace_id = $1 AND bi.accepted_at IS NULL AND bi.expires_at > NOW()
         ORDER BY bi.created_at DESC`,
        [workspaceId],
    );

    const auditRes = await db.query<Record<string, any>>(
        `SELECT a.id::text, a.action, actor.email AS actor_email, target.email AS target_email, a.details, a.created_at
         FROM public.business_workspace_audit a
         LEFT JOIN public.users actor ON actor.id = a.actor_id
         LEFT JOIN public.users target ON target.id = a.target_user_id
         WHERE a.workspace_id = $1
         ORDER BY a.created_at DESC LIMIT 40`,
        [workspaceId],
    );

    const activeMembers = membersRes.rows.filter(m => m.status === 'active').length;
    const reservedSeats = invRes.rows.length;

    return {
        workspace: {
            id: ws.id,
            tenantId: ws.tenant_id,
            name: ws.name,
            plan: ws.plan,
            seatLimit: ws.seat_limit,
            seatsUsed: activeMembers,
            seatsReserved: reservedSeats,
            seatsRemaining: Math.max(0, ws.seat_limit - activeMembers - reservedSeats),
            settings: ws.settings || {},
            isActive: ws.is_active,
            ownerPending: !ws.owner_user_id,
            pendingOwnerEmail: ws.pending_owner_email ?? null,
            billingSource: ws.billing_source || 'manual',
            planExpiresAt: ws.plan_expires_at ?? null,
            createdAt: ws.created_at,
            owner: { id: ws.owner_user_id, email: ws.owner_email, displayName: ws.owner_name },
        },
        myRole,
        members: membersRes.rows.map(m => ({
            userId: m.user_id,
            email: m.email,
            displayName: m.display_name,
            role: m.role,
            department: m.department,
            status: m.status,
            addedBy: m.added_by,
            addedByEmail: m.added_by_email,
            addedByName: m.added_by_name,
            addedByMe: m.added_by === callerId,
            createdAt: m.created_at,
            updatedAt: m.updated_at,
        })),
        invitations: invRes.rows.map(i => ({ id: i.id, email: i.email, role: i.role, department: i.department, invitedBy: i.invited_by, invitedByEmail: i.invited_by_email, createdAt: i.created_at, expiresAt: i.expires_at })),
        audit: auditRes.rows,
    };
}

export function businessWorkspacesRouter(
    pool: Pool,
    verify: VerifiedFn,
    logger: { error: (error: unknown, msg: string) => void },
    opts?: { issueSession?: (userId: string) => Promise<string | null> },
) {
    const router = express.Router();
    const endpoint = (fn: (req: express.Request, res: express.Response, actor: VerifiedActor) => Promise<void>) => wrapRoute(verify, logger, fn);
    const adminRoute = (fn: (req: express.Request, res: express.Response, actor: VerifiedActor) => Promise<void>) => platformAdminEndpoint(verify, logger, fn);

    router.get('/invitation-preview', async (req, res) => {
        try {
            const rawToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
            if (!isProof(rawToken)) {
                res.status(400).json({ error: 'Invalid or missing invitation token.' });
                return;
            }
            let viewerEmail: string | null = null;
            const tok = bearerToken(req);
            if (tok) {
                try {
                    const payload = await verify(tok);
                    viewerEmail = typeof payload.email === 'string' ? payload.email : null;
                } catch {
                    viewerEmail = null;
                }
            }
            const preview = await previewWorkspaceInvitation(pool, 'business', proofHash(rawToken), viewerEmail);
            res.json(preview);
        } catch (error) {
            logger.error(error, 'Business invitation preview failed');
            res.status(500).json({ error: 'Unable to preview invitation.' });
        }
    });

    async function requireAdminContext(db: PoolClient, actor: VerifiedActor) {
        const ctx = await resolveCallerBusinessContext(db, actor);
        if (!ctx || roleRank(ctx.myRole) < roleRank('admin')) throw new WorkspaceError(403, 'Business owner or admin permission is required.');
        return ctx;
    }

    router.get('/', endpoint(async (_req, res, actor) => {
        const direct = await inTenant(pool, actor.tenantId, async db => {
            const ctx = await resolveCallerBusinessContext(db, actor);
            if (ctx) return buildBusinessSnapshot(db, ctx.workspaceId, ctx.myRole, actor.sub);
            return null;
        });
        if (direct) {
            res.json(direct);
            return;
        }

        const membership = await getUserBusinessMembership(pool, actor.sub);
        if (membership && membership.is_active && membership.status === 'active') {
            const crossTenantSnapshot = await inTenant(pool, membership.tenant_id, db =>
                buildBusinessSnapshot(db, membership.workspace_id, membership.role, actor.sub));
            res.json(crossTenantSnapshot);
            return;
        }

        const provisioned = await provisionBusinessFromActivePlan(pool, actor);
        if (provisioned) {
            const snapshot = await inTenant(pool, provisioned.tenantId, db =>
                buildBusinessSnapshot(db, provisioned.workspaceId, provisioned.role, actor.sub));
            res.json(snapshot);
            return;
        }

        const ent = await inTenant(pool, actor.tenantId, db => resolveBusinessEntitlementPlan(db, actor.sub, actor.tenantId));
        const pendingInvites = await getPendingInvitesForEmail(pool, actor.email);
        const pendingBusinessInvite = pendingInvites.find(item => item.kind === 'business') ?? null;

        if (!ent.eligible && !isCallerPlatformAdmin(actor) && !pendingBusinessInvite) {
            throw new WorkspaceError(403, 'Business plan or Business team membership is required.');
        }

        res.json({
            workspace: null,
            eligible: ent.eligible || isCallerPlatformAdmin(actor),
            onboarding: pendingBusinessInvite ? 'pending_invitation' : 'ready_to_initialize',
            plan: ent.plan,
            defaultSeatLimit: defaultBusinessSeatLimit(ent.plan),
            pendingInvitation: pendingBusinessInvite,
            members: [],
            invitations: [],
            audit: [],
        });
    }));

    router.post('/setup', endpoint(async (req, res, actor) => {
        const parsed = setupWorkspaceSchema.safeParse(req.body ?? {});
        if (!parsed.success) throw new WorkspaceError(400, formatZodError(parsed.error, 'Team name must be between 2 and 120 characters.'));

        const snapshot = await inTenant(pool, actor.tenantId, async db => {
            const existing = await resolveCallerBusinessContext(db, actor);
            if (existing) return buildBusinessSnapshot(db, existing.workspaceId, existing.myRole, actor.sub);
            const ent = await resolveBusinessEntitlementPlan(db, actor.sub, actor.tenantId);
            if (!ent.eligible && !isCallerPlatformAdmin(actor)) throw new WorkspaceError(403, 'Upgrade to a Business plan to initialize a Business workspace.');
            const teamName = deriveTeamName(parsed.data.name, null, actor.email);
            const synced = await syncBusinessPlanWorkspace(db, {
                userId: actor.sub,
                tenantId: actor.tenantId,
                email: actor.email,
                plan: ent.plan,
                billingSource: isCallerPlatformAdmin(actor) ? 'admin' : 'checkout',
                teamName,
            });
            if (!synced) throw new WorkspaceError(409, 'This account already belongs to an existing Business team.');
            return buildBusinessSnapshot(db, synced.workspaceId, 'owner', actor.sub);
        });
        res.status(201).json(snapshot);
    }));

    router.post('/members', endpoint(async (req, res, actor) => {
        const parsed = addMemberSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, formatZodError(parsed.error, 'Enter a valid team member email and role.'));

        const outcome = await inTenant(pool, actor.tenantId, async db => {
            const ctx = await requireAdminContext(db, actor);
            await requireBusinessSeat(db, ctx.workspaceId, 1);
            const userRes = await db.query<{ id: string }>('SELECT id FROM public.users WHERE tenant_id = $1 AND lower(email) = $2 AND is_active = true FOR UPDATE', [actor.tenantId, parsed.data.email]);

            if (userRes.rows.length && !parsed.data.inviteOnly) {
                const targetId = userRes.rows[0].id;
                const existing = await db.query<{ workspace_id: string; status: string }>('SELECT workspace_id, status FROM public.business_workspace_members WHERE user_id = $1', [targetId]);
                if (existing.rows.length) {
                    if (existing.rows[0].workspace_id !== ctx.workspaceId && existing.rows[0].status === 'active') {
                        throw new WorkspaceError(409, 'This account already belongs to another Business team.');
                    }
                    if (existing.rows[0].workspace_id === ctx.workspaceId && existing.rows[0].status === 'active') {
                        throw new WorkspaceError(409, 'This account is already an active member of your Business team.');
                    }
                    if (existing.rows[0].workspace_id !== ctx.workspaceId && existing.rows[0].status !== 'active') {
                        await db.query('DELETE FROM public.business_workspace_members WHERE user_id = $1 AND workspace_id <> $2 AND status <> $3', [targetId, ctx.workspaceId, 'active']);
                    }
                }
                const wsPlanRes = await db.query<{ plan: string; plan_expires_at: string | null }>(
                    'SELECT plan, plan_expires_at FROM public.business_workspaces WHERE id = $1',
                    [ctx.workspaceId],
                );
                await db.query(
                    `INSERT INTO public.business_workspace_members (workspace_id, tenant_id, user_id, role, department, status, added_by)
                     VALUES ($1, $2, $3, $4, $5, 'active', $6)
                     ON CONFLICT (user_id) DO UPDATE SET status = 'active', role = EXCLUDED.role, department = EXCLUDED.department, added_by = EXCLUDED.added_by, updated_at = NOW()`,
                    [ctx.workspaceId, actor.tenantId, targetId, parsed.data.role, parsed.data.department ?? null, actor.sub],
                );
                if (wsPlanRes.rows[0]?.plan) {
                    await db.query(
                        `UPDATE public.users
                         SET subscription_plan = CASE WHEN subscription_plan = 'enterprise' THEN subscription_plan ELSE $2 END,
                             subscription_expires_at = COALESCE($3, subscription_expires_at),
                             updated_at = NOW()
                         WHERE id = $1 AND tenant_id = $4`,
                        [targetId, wsPlanRes.rows[0].plan, wsPlanRes.rows[0].plan_expires_at, actor.tenantId],
                    );
                }
                await db.query(
                    `UPDATE public.business_workspace_invitations
                     SET accepted_at = NOW(), accepted_user_id = $2
                     WHERE workspace_id = $1 AND lower(email) = $3 AND accepted_at IS NULL`,
                    [ctx.workspaceId, targetId, parsed.data.email],
                );
                await logBusinessAudit(db, ctx.workspaceId, actor.tenantId, 'member_added', { actorId: actor.sub, targetUserId: targetId, details: { role: parsed.data.role, department: parsed.data.department ?? null } });
                return { mode: 'added' as const, snapshot: await buildBusinessSnapshot(db, ctx.workspaceId, ctx.myRole, actor.sub) };
            }

            const crossLookup = await lookupActiveUserByEmail(db, parsed.data.email);
            if (crossLookup?.businessWorkspaceId === ctx.workspaceId) {
                throw new WorkspaceError(409, `${parsed.data.email} is already an active member of your Business team.`);
            }
            if (crossLookup?.businessWorkspaceId) {
                throw new WorkspaceError(409, `${parsed.data.email} already belongs to another active Business team.`);
            }

            const dupInv = await db.query('SELECT id FROM public.business_workspace_invitations WHERE workspace_id = $1 AND lower(email) = $2 AND accepted_at IS NULL AND expires_at > NOW()', [ctx.workspaceId, parsed.data.email]);
            if (dupInv.rows.length) throw new WorkspaceError(409, `A pending invitation already exists for ${parsed.data.email}. Use Resend or Copy Link in Pending Invitations.`);

            const pair = issueTokenPair();
            const invRes = await db.query<{ id: string; expires_at: string }>(
                `INSERT INTO public.business_workspace_invitations (workspace_id, tenant_id, email, role, department, token_hash, invited_by, expires_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, expires_at`,
                [ctx.workspaceId, actor.tenantId, parsed.data.email, parsed.data.role, parsed.data.department ?? null, pair.tokenHash, actor.sub, pair.expiresAt],
            );
            await logBusinessAudit(db, ctx.workspaceId, actor.tenantId, 'member_invited', { actorId: actor.sub, details: { email: parsed.data.email, role: parsed.data.role } });
            return {
                mode: 'invited' as const,
                accountExists: Boolean(crossLookup?.isActive),
                invitation: { id: invRes.rows[0].id, email: parsed.data.email, role: parsed.data.role, department: parsed.data.department ?? null, expiresAt: invRes.rows[0].expires_at, joinUrl: invitationLink(req, '/business/accept', pair.token) },
                snapshot: await buildBusinessSnapshot(db, ctx.workspaceId, ctx.myRole, actor.sub),
            };
        });
        const emailDelivery = outcome.mode === 'invited' ? await sendWorkspaceInvitation(outcome.invitation, 'Business') : undefined;
        res.status(201).json({ ...outcome, emailDelivery });
    }));

    router.patch('/members/:userId', endpoint(async (req, res, actor) => {
        const userId = z.string().uuid().safeParse(req.params.userId);
        if (!userId.success) throw new WorkspaceError(400, 'Invalid user ID.');
        const parsed = updateMemberSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, parsed.error.issues[0]?.message || 'Invalid update.');

        const snapshot = await inTenant(pool, actor.tenantId, async db => {
            const ctx = await requireAdminContext(db, actor);
            const targetRes = await db.query<{ role: WorkspaceRole; status: string }>('SELECT role, status FROM public.business_workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR UPDATE', [ctx.workspaceId, userId.data]);
            if (!targetRes.rows.length) throw new WorkspaceError(404, 'Team member not found.');
            if (targetRes.rows[0].role === 'owner') throw new WorkspaceError(403, 'The workspace owner cannot be modified here.');
            if (parsed.data.status === 'active' && targetRes.rows[0].status !== 'active') await requireBusinessSeat(db, ctx.workspaceId, 1);

            await db.query(
                `UPDATE public.business_workspace_members
                 SET role = COALESCE($3, role), department = COALESCE($4, department), status = COALESCE($5, status), updated_at = NOW()
                 WHERE workspace_id = $1 AND user_id = $2`,
                [ctx.workspaceId, userId.data, parsed.data.role ?? null, parsed.data.department === undefined ? null : parsed.data.department, parsed.data.status ?? null],
            );
            if (parsed.data.status === 'deactivated') await clearUserSessions(db, userId.data, actor.tenantId);
            await logBusinessAudit(db, ctx.workspaceId, actor.tenantId, 'member_updated', { actorId: actor.sub, targetUserId: userId.data, details: parsed.data });
            return buildBusinessSnapshot(db, ctx.workspaceId, ctx.myRole, actor.sub);
        });
        res.json(snapshot);
    }));

    router.delete('/members/:userId', endpoint(async (req, res, actor) => {
        const userId = z.string().uuid().safeParse(req.params.userId);
        if (!userId.success) throw new WorkspaceError(400, 'Invalid user ID.');
        const snapshot = await inTenant(pool, actor.tenantId, async db => {
            const ctx = await requireAdminContext(db, actor);
            const targetRes = await db.query<{ role: WorkspaceRole }>('SELECT role FROM public.business_workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR UPDATE', [ctx.workspaceId, userId.data]);
            if (!targetRes.rows.length) throw new WorkspaceError(404, 'Team member not found.');
            if (targetRes.rows[0].role === 'owner') throw new WorkspaceError(403, 'Cannot remove the Business owner.');
            await db.query('DELETE FROM public.business_workspace_members WHERE workspace_id = $1 AND user_id = $2', [ctx.workspaceId, userId.data]);
            await clearUserSessions(db, userId.data, actor.tenantId);
            await logBusinessAudit(db, ctx.workspaceId, actor.tenantId, 'member_removed', { actorId: actor.sub, targetUserId: userId.data });
            return buildBusinessSnapshot(db, ctx.workspaceId, ctx.myRole, actor.sub);
        });
        res.json(snapshot);
    }));

    router.post('/invitations/:id/resend', endpoint(async (req, res, actor) => {
        const id = z.string().uuid().safeParse(req.params.id);
        if (!id.success) throw new WorkspaceError(400, 'Invalid invitation ID.');
        const outcome = await inTenant(pool, actor.tenantId, async db => {
            const ctx = await requireAdminContext(db, actor);
            const cur = await db.query<{ id: string; email: string; role: WorkspaceRole; department: string | null; expires_at: string }>(
                `SELECT id, email, role, department, expires_at
                 FROM public.business_workspace_invitations
                 WHERE id = $1 AND workspace_id = $2 AND accepted_at IS NULL
                 FOR UPDATE`,
                [id.data, ctx.workspaceId],
            );
            if (!cur.rows.length) throw new WorkspaceError(404, 'Pending invitation not found.');
            if (new Date(cur.rows[0].expires_at).getTime() <= Date.now()) {
                await requireBusinessSeat(db, ctx.workspaceId, 1);
            }
            const pair = issueTokenPair();
            const updated = await db.query<{ id: string; email: string; role: WorkspaceRole; department: string | null; expires_at: string }>(
                `UPDATE public.business_workspace_invitations
                 SET token_hash = $3, expires_at = $4
                 WHERE id = $1 AND workspace_id = $2 AND accepted_at IS NULL
                 RETURNING id, email, role, department, expires_at`,
                [id.data, ctx.workspaceId, pair.tokenHash, pair.expiresAt],
            );
            await logBusinessAudit(db, ctx.workspaceId, actor.tenantId, 'invitation_resent', {
                actorId: actor.sub,
                details: { email: cur.rows[0].email, role: cur.rows[0].role },
            });
            return {
                invitation: {
                    id: updated.rows[0].id,
                    email: updated.rows[0].email,
                    role: updated.rows[0].role,
                    department: updated.rows[0].department,
                    expiresAt: updated.rows[0].expires_at,
                    joinUrl: invitationLink(req, '/business/accept', pair.token),
                },
                snapshot: await buildBusinessSnapshot(db, ctx.workspaceId, ctx.myRole, actor.sub),
            };
        });
        const emailDelivery = await sendWorkspaceInvitation(outcome.invitation, 'Business');
        res.json({ ...outcome, emailDelivery });
    }));

    router.delete('/invitations/:id', endpoint(async (req, res, actor) => {
        const id = z.string().uuid().safeParse(req.params.id);
        if (!id.success) throw new WorkspaceError(400, 'Invalid invitation ID.');
        const snapshot = await inTenant(pool, actor.tenantId, async db => {
            const ctx = await requireAdminContext(db, actor);
            const deleted = await db.query<{ email: string }>('DELETE FROM public.business_workspace_invitations WHERE id = $1 AND workspace_id = $2 AND accepted_at IS NULL RETURNING email', [id.data, ctx.workspaceId]);
            if (!deleted.rows.length) throw new WorkspaceError(404, 'Invitation not found.');
            await logBusinessAudit(db, ctx.workspaceId, actor.tenantId, 'invitation_revoked', { actorId: actor.sub, details: { email: deleted.rows[0].email } });
            return buildBusinessSnapshot(db, ctx.workspaceId, ctx.myRole, actor.sub);
        });
        res.json(snapshot);
    }));

    router.patch('/settings', endpoint(async (req, res, actor) => {
        const parsed = settingsPatchSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, 'Invalid Business settings payload.');
        const snapshot = await inTenant(pool, actor.tenantId, async db => {
            const ctx = await requireAdminContext(db, actor);
            const cur = await db.query<{ settings: Record<string, unknown> | null }>('SELECT settings FROM public.business_workspaces WHERE id = $1 FOR UPDATE', [ctx.workspaceId]);
            const nextSettings = parsed.data.settings ? { ...(cur.rows[0]?.settings || {}), ...parsed.data.settings } : cur.rows[0]?.settings || {};
            await db.query('UPDATE public.business_workspaces SET name = COALESCE($2, name), settings = $3::jsonb, updated_at = NOW() WHERE id = $1', [ctx.workspaceId, parsed.data.name ?? null, JSON.stringify(nextSettings)]);
            await logBusinessAudit(db, ctx.workspaceId, actor.tenantId, 'settings_updated', { actorId: actor.sub, details: parsed.data });
            return buildBusinessSnapshot(db, ctx.workspaceId, ctx.myRole, actor.sub);
        });
        res.json(snapshot);
    }));

    router.post('/accept', endpoint(async (req, res, actor) => {
        const rawToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
        if (!isProof(rawToken)) throw new WorkspaceError(400, 'Invalid invitation token.');
        if (!actor.email) throw new WorkspaceError(403, 'Sign in with the invited email address to join.');
        const claimed = await claimPendingBusinessInvitation(pool, {
            userId: actor.sub,
            email: actor.email,
            tokenHash: proofHash(rawToken),
        });
        const sessionToken = opts?.issueSession ? await opts.issueSession(actor.sub) : null;
        res.json({
            ok: true,
            workspaceId: claimed.workspace_id,
            tenantId: claimed.tenant_id,
            workspaceName: claimed.workspace_name,
            plan: claimed.plan,
            role: claimed.role,
            sessionToken,
        });
    }));

    router.post('/claim', endpoint(async (req, res, actor) => {
        if (!actor.email) throw new WorkspaceError(403, 'A verified signed-in email address is required to claim invitations.');
        const rawId = typeof req.body?.invitationId === 'string' && req.body.invitationId.trim() ? req.body.invitationId.trim() : undefined;
        if (rawId && !z.string().uuid().safeParse(rawId).success) {
            throw new WorkspaceError(400, 'Invalid invitation identifier.');
        }
        const claimed = await claimPendingBusinessInvitation(pool, {
            userId: actor.sub,
            email: actor.email,
            invitationId: rawId ?? null,
        });
        const sessionToken = opts?.issueSession ? await opts.issueSession(actor.sub) : null;
        res.json({
            ok: true,
            workspaceId: claimed.workspace_id,
            tenantId: claimed.tenant_id,
            workspaceName: claimed.workspace_name,
            plan: claimed.plan,
            role: claimed.role,
            sessionToken,
        });
    }));

    router.get('/admin/teams', adminRoute(async (_req, res) => {
        const teamsRes = await pool.query<Record<string, any>>('SELECT * FROM public.qsvc_platform_list_business_workspaces()');
        const teams = await Promise.all(teamsRes.rows.map(async team => {
            const membersRes = await pool.query<Record<string, any>>('SELECT * FROM public.qsvc_platform_list_business_members($1)', [team.id]);
            return {
                id: team.id,
                tenantId: team.tenant_id,
                ownerUserId: team.owner_user_id,
                ownerEmail: team.owner_email,
                ownerName: team.owner_name,
                ownerPending: Boolean(team.owner_pending || !team.owner_user_id),
                pendingOwnerEmail: team.pending_owner_email ?? null,
                billingSource: team.billing_source || 'manual',
                paymentSubscriptionId: team.payment_subscription_id ?? null,
                planExpiresAt: team.plan_expires_at ?? null,
                name: team.name,
                plan: team.plan,
                seatLimit: team.seat_limit,
                isActive: team.is_active,
                activeMembers: Number(team.active_members || 0),
                totalMembers: Number(team.total_members || 0),
                pendingInvitations: Number(team.pending_invitations || 0),
                createdAt: team.created_at,
                members: membersRes.rows.map(m => ({
                    userId: m.user_id,
                    email: m.email,
                    displayName: m.display_name,
                    role: m.role,
                    department: m.department,
                    status: m.status,
                    addedBy: m.added_by,
                    addedByEmail: m.added_by_email,
                    addedByName: m.added_by_name,
                    createdAt: m.created_at,
                })),
            };
        }));
        res.json({ teams });
    }));

    router.post('/admin/teams', adminRoute(async (req, res, actor) => {
        const parsed = adminCreateTeamSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, formatZodError(parsed.error, 'Check the Business team details and try again.'));
        const seatLimit = parsed.data.seatLimit ?? defaultBusinessSeatLimit(parsed.data.plan);
        const ownerRes = await pool.query<{ id: string; tenant_id: string; email: string; display_name: string | null }>(
            'SELECT id, tenant_id, email, display_name FROM public.users WHERE lower(email) = $1 AND is_active = true LIMIT 1',
            [parsed.data.ownerEmail],
        );

        if (ownerRes.rows.length) {
            const owner = ownerRes.rows[0];
            const created = await inTenant(pool, owner.tenant_id, async db => {
                const existing = await db.query('SELECT id FROM public.business_workspaces WHERE owner_user_id = $1', [owner.id]);
                if (existing.rows.length) throw new WorkspaceError(409, `${owner.email} already administers a Business workspace.`);
                await db.query(
                    `UPDATE public.users SET subscription_plan = CASE WHEN subscription_plan IS NULL OR subscription_plan IN ('free', 'basic', 'starter', 'pro', 'basic_trial', 'starter_trial', 'pro_trial', 'business_trial') THEN $2 ELSE subscription_plan END, updated_at = NOW() WHERE id = $1 AND tenant_id = $3`,
                    [owner.id, parsed.data.plan, owner.tenant_id],
                );
                const teamName = deriveTeamName(parsed.data.name, owner.display_name, owner.email);
                const synced = await syncBusinessPlanWorkspace(db, {
                    userId: owner.id,
                    tenantId: owner.tenant_id,
                    email: owner.email,
                    displayName: owner.display_name,
                    plan: parsed.data.plan,
                    billingSource: 'admin',
                    actorId: actor.sub,
                    seatLimit,
                    teamName,
                });
                if (!synced) throw new WorkspaceError(409, `${owner.email} already belongs to another Business team.`);
                return buildBusinessSnapshot(db, synced.workspaceId, 'platform_admin', actor.sub);
            });
            res.status(201).json({ ...created, ownerPending: false, ownerInvitation: null });
            return;
        }

        const fallbackTenantId = await resolvePersonalFallbackTenantId(pool);
        if (!fallbackTenantId) {
            throw new WorkspaceError(503, 'Default personal tenant is not ready yet. Run DB migrations first.');
        }

        const pendingCreated = await inTenant(pool, fallbackTenantId, async db => {
            const dupPending = await db.query(
                `SELECT id FROM public.business_workspaces WHERE lower(pending_owner_email) = lower($1) LIMIT 1`,
                [parsed.data.ownerEmail],
            );
            if (dupPending.rows.length) {
                throw new WorkspaceError(409, `A pending Business team already exists for ${parsed.data.ownerEmail}.`);
            }
            const teamName = deriveTeamName(parsed.data.name, null, parsed.data.ownerEmail);
            const wsRes = await db.query<{ id: string }>(
                `INSERT INTO public.business_workspaces (tenant_id, owner_user_id, pending_owner_email, name, plan, seat_limit, billing_source, created_by)
                 VALUES ($1, NULL, $2, $3, $4, $5, 'admin', $6) RETURNING id`,
                [fallbackTenantId, parsed.data.ownerEmail, teamName, parsed.data.plan, seatLimit, actor.sub],
            );
            const workspaceId = wsRes.rows[0].id;
            const pair = issueTokenPair();
            const invRes = await db.query<{ id: string; expires_at: string }>(
                `INSERT INTO public.business_workspace_invitations (workspace_id, tenant_id, email, role, token_hash, invited_by, expires_at)
                 VALUES ($1, $2, $3, 'owner', $4, $5, $6) RETURNING id, expires_at`,
                [workspaceId, fallbackTenantId, parsed.data.ownerEmail, pair.tokenHash, actor.sub, pair.expiresAt],
            );
            await logBusinessAudit(db, workspaceId, fallbackTenantId, 'business_team_preprovisioned_by_platform', {
                actorId: actor.sub,
                details: { ownerEmail: parsed.data.ownerEmail, plan: parsed.data.plan, seatLimit, by: actor.email },
            });
            const snapshot = await buildBusinessSnapshot(db, workspaceId, 'platform_admin', actor.sub);
            return {
                ...snapshot,
                ownerPending: true,
                ownerInvitation: {
                    id: invRes.rows[0].id,
                    email: parsed.data.ownerEmail,
                    role: 'owner' as const,
                    expiresAt: invRes.rows[0].expires_at,
                    joinUrl: invitationLink(req, '/business/accept', pair.token),
                },
            };
        });
        const emailDelivery = await sendWorkspaceInvitation(pendingCreated.ownerInvitation, 'Business');
        res.status(201).json({ ...pendingCreated, emailDelivery });
    }));

    router.patch('/admin/teams/:id', adminRoute(async (req, res, actor) => {
        const ws = await resolveBusinessWorkspaceTenant(pool, req.params.id);
        const parsed = adminPatchTeamSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, formatZodError(parsed.error, 'Check the Business team update fields and try again.'));

        const snapshot = await inTenant(pool, ws.tenantId, async db => {
            const wsRes = await db.query<{ owner_user_id: string | null }>('SELECT owner_user_id FROM public.business_workspaces WHERE id = $1 FOR UPDATE', [ws.id]);
            if (!wsRes.rows.length) throw new WorkspaceError(404, 'Business workspace not found.');
            let nextOwnerId = wsRes.rows[0].owner_user_id;

            if (parsed.data.ownerEmail) {
                const candidate = await db.query<{ id: string }>('SELECT id FROM public.users WHERE tenant_id = $1 AND lower(email) = $2 AND is_active = true', [ws.tenantId, parsed.data.ownerEmail]);
                if (!candidate.rows.length) throw new WorkspaceError(404, `User ${parsed.data.ownerEmail} not found in this tenant.`);
                const newOwnerId = candidate.rows[0].id;
                if (newOwnerId !== nextOwnerId) {
                    if (nextOwnerId) {
                        await db.query(`UPDATE public.business_workspace_members SET role = 'admin', updated_at = NOW() WHERE workspace_id = $1 AND user_id = $2`, [ws.id, nextOwnerId]);
                    }
                    await db.query(
                        `INSERT INTO public.business_workspace_members (workspace_id, tenant_id, user_id, role, status, added_by)
                         VALUES ($1, $2, $3, 'owner', 'active', $4)
                         ON CONFLICT (user_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, role = 'owner', status = 'active', updated_at = NOW()`,
                        [ws.id, ws.tenantId, newOwnerId, actor.sub],
                    );
                    nextOwnerId = newOwnerId;
                }
            }

            await db.query(
                `UPDATE public.business_workspaces
                 SET name = COALESCE($2, name),
                     plan = COALESCE($3, plan),
                     seat_limit = COALESCE($4, seat_limit),
                     is_active = COALESCE($5, is_active),
                     owner_user_id = $6,
                     pending_owner_email = CASE WHEN $6 IS NOT NULL THEN NULL ELSE pending_owner_email END,
                     updated_at = NOW()
                 WHERE id = $1`,
                [ws.id, parsed.data.name ?? null, parsed.data.plan ?? null, parsed.data.seatLimit ?? null, parsed.data.isActive ?? null, nextOwnerId],
            );
            if (nextOwnerId && parsed.data.plan) {
                await db.query(
                    `UPDATE public.users SET subscription_plan = $2, updated_at = NOW() WHERE id = $1 AND subscription_plan IS DISTINCT FROM 'enterprise'`,
                    [nextOwnerId, parsed.data.plan],
                );
            }
            await logBusinessAudit(db, ws.id, ws.tenantId, 'business_team_updated_by_platform', { actorId: actor.sub, targetUserId: nextOwnerId, details: { ...parsed.data, by: actor.email } });
            return buildBusinessSnapshot(db, ws.id, 'platform_admin', actor.sub);
        });
        res.json(snapshot);
    }));

    router.delete('/admin/teams/:id', adminRoute(async (req, res, actor) => {
        const ws = await resolveBusinessWorkspaceTenant(pool, req.params.id);
        const hardDelete = req.query.hard === 'true';
        await inTenant(pool, ws.tenantId, async db => {
            if (hardDelete) {
                await db.query('DELETE FROM public.business_workspaces WHERE id = $1', [ws.id]);
            } else {
                await db.query('UPDATE public.business_workspaces SET is_active = false, updated_at = NOW() WHERE id = $1', [ws.id]);
                await logBusinessAudit(db, ws.id, ws.tenantId, 'business_team_suspended_by_platform', { actorId: actor.sub, details: { by: actor.email } });
            }
        });
        res.json({ ok: true, id: ws.id, deleted: hardDelete });
    }));

    router.post('/admin/teams/:id/members', adminRoute(async (req, res, actor) => {
        const ws = await resolveBusinessWorkspaceTenant(pool, req.params.id);
        const parsed = addMemberSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, parsed.error.issues[0]?.message || 'Invalid member details.');

        const snapshot = await inTenant(pool, ws.tenantId, async db => {
            await requireBusinessSeat(db, ws.id, 1);
            const targetRes = await db.query<{ id: string }>('SELECT id FROM public.users WHERE tenant_id = $1 AND lower(email) = $2 AND is_active = true', [ws.tenantId, parsed.data.email]);
            if (!targetRes.rows.length) throw new WorkspaceError(404, `Active QS-VC account not found for ${parsed.data.email} in this tenant.`);
            const targetId = targetRes.rows[0].id;
            await db.query(
                `INSERT INTO public.business_workspace_members (workspace_id, tenant_id, user_id, role, department, status, added_by)
                 VALUES ($1, $2, $3, $4, $5, 'active', $6)
                 ON CONFLICT (user_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, role = EXCLUDED.role, department = EXCLUDED.department, status = 'active', added_by = EXCLUDED.added_by, updated_at = NOW()`,
                [ws.id, ws.tenantId, targetId, parsed.data.role, parsed.data.department ?? null, actor.sub],
            );
            await logBusinessAudit(db, ws.id, ws.tenantId, 'business_member_added_by_platform', { actorId: actor.sub, targetUserId: targetId, details: { role: parsed.data.role, by: actor.email } });
            return buildBusinessSnapshot(db, ws.id, 'platform_admin', actor.sub);
        });
        res.status(201).json(snapshot);
    }));

    router.delete('/admin/teams/:id/members/:userId', adminRoute(async (req, res, actor) => {
        const ws = await resolveBusinessWorkspaceTenant(pool, req.params.id);
        const userId = z.string().uuid().safeParse(req.params.userId);
        if (!userId.success) throw new WorkspaceError(400, 'Invalid user ID.');

        const snapshot = await inTenant(pool, ws.tenantId, async db => {
            const target = await db.query<{ role: WorkspaceRole }>('SELECT role FROM public.business_workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR UPDATE', [ws.id, userId.data]);
            if (!target.rows.length) throw new WorkspaceError(404, 'Team member not found.');
            if (target.rows[0].role === 'owner') throw new WorkspaceError(403, 'Assign a new owner before removing the current workspace owner.');
            await db.query('DELETE FROM public.business_workspace_members WHERE workspace_id = $1 AND user_id = $2', [ws.id, userId.data]);
            await clearUserSessions(db, userId.data, ws.tenantId);
            await logBusinessAudit(db, ws.id, ws.tenantId, 'business_member_removed_by_platform', { actorId: actor.sub, targetUserId: userId.data, details: { by: actor.email } });
            return buildBusinessSnapshot(db, ws.id, 'platform_admin', actor.sub);
        });
        res.json(snapshot);
    }));

    return router;
}

export function businessAnalyticsRouter(pool: Pool, verify: VerifiedFn, logger: { error: (error: unknown, msg: string) => void }) {
    const router = express.Router();
    router.get('/', wrapRoute(verify, logger, async (req, res, actor) => {
        const parsedDays = z.coerce.number().int().refine(v => v === 7 || v === 30 || v === 90, 'days must be 7, 30, or 90').safeParse(req.query.days ?? 30);
        if (!parsedDays.success) { res.status(400).json({ error: 'days must be 7, 30, or 90.' }); return; }
        const days = parsedDays.data;

        const payload = await inTenant(pool, actor.tenantId, async db => {
            const ctx = await resolveCallerBusinessContext(db, actor);
            if (!ctx) throw new WorkspaceError(403, 'Active Business workspace membership is required.');
            const wsRes = await db.query<{ seat_limit: number; name: string; plan: string }>('SELECT seat_limit, name, plan FROM public.business_workspaces WHERE id = $1', [ctx.workspaceId]);
            const membersRes = await db.query<{ user_id: string; email: string; display_name: string; role: string; department: string | null; status: string }>(
                `SELECT bm.user_id, u.email, u.display_name, bm.role, bm.department, bm.status
                 FROM public.business_workspace_members bm JOIN public.users u ON u.id = bm.user_id WHERE bm.workspace_id = $1`,
                [ctx.workspaceId],
            );
            const activeIds = membersRes.rows.filter(m => m.status === 'active').map(m => m.user_id);
            const activityRes = activeIds.length
                ? await db.query<{ host_id: string; day: string; meetings: string; completed: string; minutes: string }>(
                    'SELECT host_id, day, meetings::text, completed::text, minutes::text FROM public.qsvc_business_team_activity($1, $2::uuid[], $3)',
                    [actor.tenantId, activeIds, days],
                )
                : { rows: [] };

            const dailyMap = new Map<string, { meetings: number; completed: number; minutes: number }>();
            const statsByHost = new Map<string, { meetings: number; minutes: number }>();
            for (const row of activityRes.rows) {
                const mCount = Number(row.meetings || 0);
                const cCount = Number(row.completed || 0);
                const mins = Number(row.minutes || 0);
                const dayBucket = dailyMap.get(row.day) ?? { meetings: 0, completed: 0, minutes: 0 };
                dayBucket.meetings += mCount;
                dayBucket.completed += cCount;
                dayBucket.minutes += mins;
                dailyMap.set(row.day, dayBucket);
                const hostBucket = statsByHost.get(row.host_id) ?? { meetings: 0, minutes: 0 };
                hostBucket.meetings += mCount;
                hostBucket.minutes += mins;
                statsByHost.set(row.host_id, hostBucket);
            }
            const dailyRows = [...dailyMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, val]) => ({ day, ...val }));
            const seatLimit = wsRes.rows[0]?.seat_limit ?? 25;
            const totalMeetings = dailyRows.reduce((sum, r) => sum + r.meetings, 0);
            const totalMinutes = dailyRows.reduce((sum, r) => sum + r.minutes, 0);

            return {
                workspaceName: wsRes.rows[0]?.name ?? 'Business Team',
                plan: wsRes.rows[0]?.plan ?? 'business',
                days,
                totals: {
                    seatLimit,
                    activeSeats: activeIds.length,
                    seatUtilizationPct: seatLimit > 0 ? Math.round((activeIds.length / seatLimit) * 100) : 0,
                    meetings: totalMeetings,
                    minutes: totalMinutes,
                    avgDurationMin: totalMeetings > 0 ? Math.round(totalMinutes / totalMeetings) : 0,
                },
                daily: dailyRows,
                memberActivity: membersRes.rows.map(m => {
                    const stat = statsByHost.get(m.user_id);
                    return { userId: m.user_id, email: m.email, displayName: m.display_name, role: m.role, department: m.department, status: m.status, meetings: stat?.meetings ?? 0, minutes: stat?.minutes ?? 0 };
                }),
            };
        });
        res.json(payload);
    }));
    return router;
}
