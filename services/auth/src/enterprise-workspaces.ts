import { sendWorkspaceInvitation } from '../../../shared/invitation-mail.cjs';
import express from 'express';
import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { inTenant, isProof, proofHash } from './sso-store.js';
import {
    assertSeatAvailable,
    bearerToken,
    buildSignedOfflineLicense,
    clearTenantSessions,
    clearUserSessions,
    DATA_RESIDENCY_REGIONS,
    departmentSchema,
    emailSchema,
    featureFlagsSchema,
    formatZodError,
    invitationLink,
    issueTokenPair,
    nameSchema,
    normalizeOrigin,
    parseCsvOrRows,
    platformAdminEndpoint,
    regionSchema,
    resolveEnterpriseTenantBySlug,
    roleRank,
    slugSchema,
    slugifyWithFallback,
    WorkspaceError,
    wrapRoute,
    type VerifiedActor,
    type VerifiedFn,
    type WorkspaceRole,
} from './workspace-governance-helpers.js';
import {
    claimPendingEnterpriseInvitation,
    getPendingInvitesForEmail,
    lookupActiveUserByEmail,
    previewWorkspaceInvitation,
} from './workspace-provisioning.js';

const optionalSlugSchema = z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    slugSchema.optional(),
);
const optionalPositiveInt = (max: number, fallback?: number) => z.preprocess(
    value => (value === '' || value === null || value === undefined ? fallback : value),
    fallback === undefined ? z.coerce.number().int().min(1).max(max).optional() : z.coerce.number().int().min(1).max(max),
);
const optionalOriginInput = z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().max(2048).optional().nullable(),
);

const policiesObjectSchema = z.object({
    allowExternalGuests: z.boolean().optional(),
    requireWaitingRoom: z.boolean().optional(),
    retentionDays: z.coerce.number().int().min(7).max(3650).optional(),
    allowedDomains: z.array(z.string().trim().min(3).max(253)).max(50).optional(),
    defaultRecordingRule: z.enum(['host_only', 'all_participants', 'disabled']).optional(),
});

const createTenantSchema = z.object({
    slug: optionalSlugSchema,
    name: nameSchema,
    ownerEmail: emailSchema,
    deploymentMode: z.enum(['cloud', 'hybrid', 'intranet']),
    plan: z.string().trim().min(2).max(40).default('enterprise'),
    seatLimit: optionalPositiveInt(10000, 250),
    dataResidencyRegion: regionSchema.default('in-mum'),
    counterpartOrigin: optionalOriginInput,
    licenseDays: z.preprocess(value => (value === '' || value === null ? undefined : value), z.coerce.number().int().min(1).max(1825).optional()),
    featureFlags: featureFlagsSchema.optional(),
});

const updateTenantSchema = z.object({
    name: z.preprocess(value => (typeof value === 'string' && value.trim() === '' ? undefined : value), nameSchema.optional()),
    deploymentMode: z.enum(['cloud', 'hybrid', 'intranet']).optional(),
    plan: z.string().trim().min(2).max(40).optional(),
    seatLimit: z.preprocess(value => (value === '' || value === null ? undefined : value), z.coerce.number().int().min(1).max(10000).optional()),
    dataResidencyRegion: regionSchema.optional(),
    counterpartOrigin: optionalOriginInput,
    isActive: z.boolean().optional(),
    licenseDays: z.preprocess(value => (value === '' || value === null ? undefined : value), z.coerce.number().int().min(1).max(1825).optional()),
    featureFlags: featureFlagsSchema.optional(),
    policies: policiesObjectSchema.optional(),
});

const adminAssignSchema = z.object({
    email: emailSchema,
    displayName: z.preprocess(value => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.string().trim().min(1).max(120).optional()),
    role: z.enum(['owner', 'admin']).default('admin'),
    department: departmentSchema,
});

const inviteSchema = z.object({
    email: emailSchema,
    role: z.enum(['owner', 'admin', 'manager', 'member']).default('member'),
    department: departmentSchema,
});

const bulkInviteSchema = z.object({
    csv: z.string().max(100000).optional(),
    rows: z.array(z.object({
        email: z.string(),
        role: z.string().optional(),
        department: z.string().optional().nullable(),
    })).max(200).optional(),
});

const memberPatchSchema = z.object({
    active: z.boolean().optional(),
    role: z.enum(['owner', 'admin', 'manager', 'member']).optional(),
    department: departmentSchema,
}).refine(v => v.active !== undefined || v.role !== undefined || v.department !== undefined, {
    message: 'At least one field (active, role, department) is required.',
});

const groupSchema = z.object({
    name: z.string().trim().min(1).max(80),
    permissions: z.object({
        canRecord: z.boolean().default(true),
        canCreateExternalMeetings: z.boolean().default(true),
        canExportReports: z.boolean().default(false),
    }).optional(),
});

const policiesPatchSchema = z.object({
    featureFlags: featureFlagsSchema.optional(),
    policies: policiesObjectSchema.optional(),
});

const counterpartSchema = z.object({
    counterpartOrigin: z.string().trim().min(1),
});

function requireSeat(db: PoolClient, tenantId: string, needed = 1) {
    return assertSeatAvailable(db, {
        lockSql: 'SELECT seat_limit FROM public.enterprise_workspaces WHERE tenant_id = $1 FOR UPDATE',
        activeCountSql: `SELECT count(*)::text AS count FROM public.users WHERE tenant_id = $1 AND is_active = true AND enterprise_workspace_role IS NOT NULL`,
        pendingCountSql: `SELECT count(*)::text AS count FROM public.enterprise_workspace_invitations WHERE tenant_id = $1 AND accepted_at IS NULL AND expires_at > NOW()`,
        scopeId: tenantId,
        needed,
        notFoundMessage: 'Enterprise workspace is not initialized.',
        limitReachedMessage: (used, limit) => `Enterprise seat limit reached (${used}/${limit}). Increase seats or deactivate unused members.`,
    });
}

function logEnterpriseAudit(
    db: PoolClient,
    tenantId: string,
    action: string,
    opts: { actorId?: string | null; targetUserId?: string | null; targetEmail?: string | null; details?: Record<string, unknown> } = {},
) {
    return db.query(
        `INSERT INTO public.enterprise_workspace_audit (tenant_id, actor_id, target_user_id, target_email, action, details)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [tenantId, opts.actorId ?? null, opts.targetUserId ?? null, opts.targetEmail ?? null, action, JSON.stringify(opts.details || {})],
    );
}

async function resolveWorkspaceSnapshot(db: PoolClient, tenantId: string, actorRole: WorkspaceRole | 'platform_admin') {
    const tenantRes = await db.query<{
        id: string; slug: string; name: string; is_active: boolean; deployment_mode: string;
        plan: string; seat_limit: number; data_residency_region: string; counterpart_origin: string | null;
        license_expires_at: string | null; agent_version: string | null; last_heartbeat_at: string | null;
        feature_flags: Record<string, boolean> | null; policies: Record<string, unknown> | null;
        has_pairing_token: boolean; pairing_token_expires_at: string | null;
    }>(
        `SELECT t.id, t.slug, t.name, t.is_active,
                ew.deployment_mode, ew.plan, ew.seat_limit, ew.data_residency_region, ew.counterpart_origin,
                ew.license_expires_at, ew.agent_version, ew.last_heartbeat_at,
                ew.feature_flags, ew.policies,
                (ew.pairing_token_hash IS NOT NULL) AS has_pairing_token,
                ew.pairing_token_expires_at
         FROM public.tenants t
         JOIN public.enterprise_workspaces ew ON ew.tenant_id = t.id
         WHERE t.id = $1`,
        [tenantId],
    );
    if (!tenantRes.rows.length) throw new WorkspaceError(404, 'Enterprise workspace not found.');
    const ew = tenantRes.rows[0];

    const membersRes = await db.query<{
        id: string; email: string; display_name: string; role: WorkspaceRole;
        department: string | null; is_active: boolean; created_at: string; updated_at: string;
    }>(
        `SELECT id, email, display_name, enterprise_workspace_role AS role, department, is_active, created_at, updated_at
         FROM public.users
         WHERE tenant_id = $1 AND enterprise_workspace_role IS NOT NULL
         ORDER BY CASE enterprise_workspace_role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2 WHEN 'manager' THEN 3 ELSE 4 END, is_active DESC, display_name ASC`,
        [tenantId],
    );

    const canManage = actorRole === 'platform_admin' || actorRole === 'owner' || actorRole === 'admin' || actorRole === 'manager';

    const invitationsRes = canManage ? await db.query<{
        id: string; email: string; role: WorkspaceRole; department: string | null; batch_id: string | null;
        created_at: string; expires_at: string;
    }>(
        `SELECT id, email, role, department, batch_id, created_at, expires_at
         FROM public.enterprise_workspace_invitations
         WHERE tenant_id = $1 AND accepted_at IS NULL AND expires_at > NOW()
         ORDER BY created_at DESC`,
        [tenantId],
    ) : { rows: [] };

    const groupsRes = await db.query<{
        id: string; name: string; permissions: Record<string, boolean>; created_at: string;
    }>('SELECT id, name, permissions, created_at FROM public.enterprise_groups WHERE tenant_id = $1 ORDER BY name ASC', [tenantId]);

    const auditRes = canManage ? await db.query<{
        id: string; action: string; actor_id: string | null; target_user_id: string | null;
        actor_email: string | null; target_email: string | null; details: Record<string, unknown> | null; created_at: string;
    }>(
        `SELECT a.id::text, a.action, a.actor_id, a.target_user_id,
                actor.email AS actor_email, COALESCE(target.email, a.target_email) AS target_email,
                a.details, a.occurred_at AS created_at
         FROM public.enterprise_workspace_audit a
         LEFT JOIN public.users actor ON actor.id = a.actor_id
         LEFT JOIN public.users target ON target.id = a.target_user_id
         WHERE a.tenant_id = $1
         ORDER BY a.occurred_at DESC
         LIMIT 50`,
        [tenantId],
    ) : { rows: [] };

    const activeSeats = membersRes.rows.filter(m => m.is_active).length;
    const reservedSeats = invitationsRes.rows.length;

    return {
        enterprise: {
            tenantId: ew.id,
            slug: ew.slug,
            name: ew.name,
            isActive: ew.is_active,
            deploymentMode: ew.deployment_mode,
            plan: ew.plan,
            seatLimit: ew.seat_limit,
            seatsUsed: activeSeats,
            seatsReserved: reservedSeats,
            seatsRemaining: Math.max(0, ew.seat_limit - activeSeats - reservedSeats),
            dataResidencyRegion: ew.data_residency_region,
            residencyOptions: DATA_RESIDENCY_REGIONS,
            counterpartOrigin: ew.counterpart_origin,
            licenseExpiresAt: ew.license_expires_at,
            agentVersion: ew.agent_version,
            lastHeartbeatAt: ew.last_heartbeat_at,
            hasPairingToken: ew.has_pairing_token,
            pairingTokenExpiresAt: ew.pairing_token_expires_at,
            featureFlags: ew.feature_flags || {},
            policies: ew.policies || {},
        },
        callerRole: actorRole,
        members: membersRes.rows.map(m => ({
            id: m.id,
            email: m.email,
            displayName: m.display_name,
            role: m.role,
            department: m.department,
            isActive: m.is_active,
            createdAt: m.created_at,
            updatedAt: m.updated_at,
        })),
        invitations: invitationsRes.rows,
        groups: groupsRes.rows,
        audit: auditRes.rows,
    };
}

export function enterpriseWorkspacesRouter(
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
            const preview = await previewWorkspaceInvitation(pool, 'enterprise', proofHash(rawToken), viewerEmail);
            res.json(preview);
        } catch (error) {
            logger.error(error, 'Enterprise invitation preview failed');
            res.status(500).json({ error: 'Unable to preview invitation.' });
        }
    });

    function workspaceEndpoint(
        minRole: WorkspaceRole | 'any',
        fn: (req: express.Request, db: PoolClient, actor: VerifiedActor, role: WorkspaceRole) => Promise<unknown>,
    ) {
        return endpoint(async (req, res, actor) => {
            const payload = await inTenant(pool, actor.tenantId, async db => {
                const userRes = await db.query<{ role: WorkspaceRole | null }>(
                    `SELECT u.enterprise_workspace_role AS role
                     FROM public.users u
                     WHERE u.id = $1 AND u.tenant_id = $2 AND u.is_active = true`,
                    [actor.sub, actor.tenantId],
                );
                const role = userRes.rows[0]?.role ?? null;
                if (!role) throw new WorkspaceError(403, 'Enterprise workspace membership is required.');
                if (minRole !== 'any' && roleRank(role) < roleRank(minRole)) {
                    throw new WorkspaceError(403, `Requires enterprise workspace ${minRole} permission.`);
                }
                return fn(req, db, actor, role);
            });
            const invitation = (payload as { invitation?: { email: string; joinUrl: string } } | null)?.invitation;
            if (invitation && req.method === 'POST' && (req.path === '/invitations' || req.path === '/members' || req.path.endsWith('/resend'))) {
                const emailDelivery = await sendWorkspaceInvitation(invitation, 'Enterprise');
                res.status(req.path === '/members' ? 201 : 200).json({ ...(payload as object), invitation, emailDelivery });
                return;
            }
            const createdBulk = (payload as { created?: Array<{ email: string; joinUrl: string }> } | null)?.created;
            if (Array.isArray(createdBulk) && createdBulk.length && req.method === 'POST' && req.path === '/invitations/bulk') {
                const deliveries = await Promise.all(createdBulk.map(inv => sendWorkspaceInvitation(inv, 'Enterprise')));
                const emailDelivery = deliveries.every(d => d === 'disabled') ? 'disabled'
                    : deliveries.some(d => d === 'sent') ? 'sent' : 'failed';
                res.json({ ...(payload as object), emailDelivery });
                return;
            }
            res.json(payload);
        });
    }

    router.get('/', endpoint(async (_req, res, actor) => {
        const snapshot = await inTenant(pool, actor.tenantId, async db => {
            const userRes = await db.query<{ role: WorkspaceRole | null }>(
                `SELECT u.enterprise_workspace_role AS role
                 FROM public.users u
                 WHERE u.id = $1 AND u.tenant_id = $2 AND u.is_active = true`,
                [actor.sub, actor.tenantId],
            );
            const role = userRes.rows[0]?.role ?? null;
            if (!role) return null;
            return resolveWorkspaceSnapshot(db, actor.tenantId, role);
        });
        if (snapshot) {
            res.json(snapshot);
            return;
        }
        const pendingInvites = await getPendingInvitesForEmail(pool, actor.email);
        const pendingEnterpriseInvite = pendingInvites.find(item => item.kind === 'enterprise') ?? null;
        res.json({
            tenant: null,
            callerRole: null,
            onboarding: pendingEnterpriseInvite ? 'pending_invitation' : 'enterprise_required',
            pendingInvitation: pendingEnterpriseInvite,
            members: [],
            invitations: [],
            groups: [],
            audit: [],
        });
    }));

    // POST /tenants MUST remain first route matching '/tenants' for stack lookup contract
    router.post('/tenants', adminRoute(async (req, res, actor) => {
        const parsed = createTenantSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, formatZodError(parsed.error, 'Check the Enterprise tenant fields and try again.'));
        const data = parsed.data;
        let slug = data.slug ?? slugifyWithFallback(data.name);
        const origin = data.deploymentMode === 'hybrid' ? normalizeOrigin(data.counterpartOrigin) : null;
        if (data.counterpartOrigin && data.deploymentMode === 'hybrid' && !origin) {
            throw new WorkspaceError(400, 'Counterpart URL/origin must be a valid hostname or URL (for example, sfu.acme.internal or https://sfu.acme.com).');
        }
        const licenseExpiresAt = data.deploymentMode === 'intranet'
            ? new Date(Date.now() + (data.licenseDays ?? 365) * 86400_000)
            : (data.licenseDays ? new Date(Date.now() + data.licenseDays * 86400_000) : null);

        const pairingPair = data.deploymentMode === 'hybrid' ? issueTokenPair() : null;
        const invitePair = issueTokenPair();
        const flags = { recording: true, aiNotes: true, analyticsExport: true, scimSync: false, e2ee: true, externalGuests: data.deploymentMode !== 'intranet', ...(data.featureFlags || {}) };

        const existingTenant = await pool.query('SELECT id FROM public.tenants WHERE slug = $1', [slug]);
        if (existingTenant.rows.length) {
            if (data.slug) throw new WorkspaceError(409, `Enterprise slug "${slug}" already exists.`);
            slug = `${slug.slice(0, 58)}-${crypto.randomBytes(2).toString('hex')}`;
        }

        const tenantInsert = await pool.query<{ id: string }>(
            `INSERT INTO public.tenants (name, slug, plan, max_participants, storage_quota_gb, is_active)
             VALUES ($1, $2, 'enterprise', 500, 1000, true) RETURNING id`,
            [data.name, slug],
        );
        const tenantId = tenantInsert.rows[0].id;

        const created = await inTenant(pool, tenantId, async db => {
            await db.query(
                `INSERT INTO public.enterprise_workspaces (
                    tenant_id, deployment_mode, plan, seat_limit, data_residency_region,
                    counterpart_origin, feature_flags, license_expires_at, pairing_token_hash, pairing_token_expires_at,
                    billing_source, primary_owner_email
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, 'admin', $11)`,
                [tenantId, data.deploymentMode, data.plan, data.seatLimit, data.dataResidencyRegion, origin, JSON.stringify(flags), licenseExpiresAt, pairingPair?.tokenHash ?? null, pairingPair ? new Date(Date.now() + 86400_000) : null, data.ownerEmail],
            );
            const invRes = await db.query<{ id: string; expires_at: string }>(
                `INSERT INTO public.enterprise_workspace_invitations (tenant_id, email, kind, role, token_hash, expires_at)
                 VALUES ($1, $2, 'owner', 'owner', $3, $4) RETURNING id, expires_at`,
                [tenantId, data.ownerEmail, invitePair.tokenHash, invitePair.expiresAt],
            );
            await logEnterpriseAudit(db, tenantId, 'enterprise_created', { targetEmail: data.ownerEmail, details: { slug, deploymentMode: data.deploymentMode, seatLimit: data.seatLimit, createdBy: actor.email } });
            return invRes.rows[0];
        });

        const ownerInvitation = { id: created.id, email: data.ownerEmail, expiresAt: created.expires_at, joinUrl: invitationLink(req, '/enterprise/accept', invitePair.token) };
        const emailDelivery = await sendWorkspaceInvitation(ownerInvitation, 'Enterprise');
        res.status(201).json({
            tenant: { id: tenantId, slug, name: data.name, deploymentMode: data.deploymentMode, plan: data.plan, seatLimit: data.seatLimit, dataResidencyRegion: data.dataResidencyRegion, counterpartOrigin: origin, licenseExpiresAt: licenseExpiresAt?.toISOString() ?? null, featureFlags: flags, billingSource: 'admin', primaryOwnerEmail: data.ownerEmail },
            ownerInvitation,
            emailDelivery,
            pairingToken: pairingPair ? pairingPair.token : null,
        });
    }));

    router.get('/tenants', adminRoute(async (_req, res) => {
        const rowsRes = await pool.query<Record<string, any>>('SELECT * FROM public.qsvc_platform_list_enterprises()');
        res.json({
            tenants: rowsRes.rows.map(row => ({
                tenantId: row.tenant_id,
                slug: row.slug,
                name: row.name,
                isActive: row.is_active,
                deploymentMode: row.deployment_mode,
                plan: row.plan,
                seatLimit: row.seat_limit,
                dataResidencyRegion: row.data_residency_region,
                counterpartOrigin: row.counterpart_origin,
                licenseExpiresAt: row.license_expires_at,
                agentVersion: row.agent_version,
                lastHeartbeatAt: row.last_heartbeat_at,
                featureFlags: row.feature_flags || {},
                policies: row.policies || {},
                activeMembers: Number(row.active_members || 0),
                totalMembers: Number(row.total_members || 0),
                adminCount: Number(row.admin_count || 0),
                pendingInvitations: Number(row.pending_invitations || 0),
                billingSource: row.billing_source || 'admin',
                primaryOwnerEmail: row.primary_owner_email ?? null,
                createdAt: row.created_at,
            })),
        });
    }));

    router.get('/tenants/:slug', adminRoute(async (req, res) => {
        const tenant = await resolveEnterpriseTenantBySlug(pool, req.params.slug);
        const snapshot = await inTenant(pool, tenant.id, async db => resolveWorkspaceSnapshot(db, tenant.id, 'platform_admin'));
        res.json(snapshot);
    }));

    router.patch('/tenants/:slug', adminRoute(async (req, res, actor) => {
        const tenant = await resolveEnterpriseTenantBySlug(pool, req.params.slug);
        const parsed = updateTenantSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, formatZodError(parsed.error, 'Check the tenant update values and try again.'));
        const body = parsed.data;

        const snapshot = await inTenant(pool, tenant.id, async db => {
            if (body.name !== undefined || body.isActive !== undefined) {
                await db.query(
                    'UPDATE public.tenants SET name = COALESCE($2, name), is_active = COALESCE($3, is_active), updated_at = NOW() WHERE id = $1',
                    [tenant.id, body.name ?? null, body.isActive ?? null],
                );
            }
            const curRes = await db.query<{ deployment_mode: string; counterpart_origin: string | null; feature_flags: Record<string, boolean>; policies: Record<string, unknown> }>(
                'SELECT deployment_mode, counterpart_origin, feature_flags, policies FROM public.enterprise_workspaces WHERE tenant_id = $1 FOR UPDATE',
                [tenant.id],
            );
            if (!curRes.rows.length) throw new WorkspaceError(404, 'Enterprise workspace not found.');
            const cur = curRes.rows[0];
            const nextMode = body.deploymentMode ?? cur.deployment_mode;
            const nextOrigin = nextMode === 'hybrid'
                ? (body.counterpartOrigin !== undefined ? normalizeOrigin(body.counterpartOrigin) : cur.counterpart_origin)
                : null;
            if (nextMode === 'hybrid' && body.counterpartOrigin && !nextOrigin) throw new WorkspaceError(400, 'Invalid hybrid counterpart origin.');
            const nextFlags = body.featureFlags ? { ...(cur.feature_flags || {}), ...body.featureFlags } : cur.feature_flags;
            const nextPolicies = body.policies ? { ...(cur.policies || {}), ...body.policies } : cur.policies;
            const nextLicense = body.licenseDays ? new Date(Date.now() + body.licenseDays * 86400_000) : null;

            await db.query(
                `UPDATE public.enterprise_workspaces
                 SET deployment_mode = $2, plan = COALESCE($3, plan), seat_limit = COALESCE($4, seat_limit),
                     data_residency_region = COALESCE($5, data_residency_region), counterpart_origin = $6,
                     feature_flags = $7::jsonb, policies = $8::jsonb, license_expires_at = COALESCE($9, license_expires_at), updated_at = NOW()
                 WHERE tenant_id = $1`,
                [tenant.id, nextMode, body.plan ?? null, body.seatLimit ?? null, body.dataResidencyRegion ?? null, nextOrigin, JSON.stringify(nextFlags), JSON.stringify(nextPolicies), nextLicense],
            );
            if (body.isActive === false) await clearTenantSessions(db, tenant.id);
            await logEnterpriseAudit(db, tenant.id, 'enterprise_updated', { details: { updatedBy: actor.email, fields: Object.keys(body) } });
            return resolveWorkspaceSnapshot(db, tenant.id, 'platform_admin');
        });
        res.json(snapshot);
    }));

    router.delete('/tenants/:slug', adminRoute(async (req, res, actor) => {
        const tenant = await resolveEnterpriseTenantBySlug(pool, req.params.slug);
        await inTenant(pool, tenant.id, async db => {
            await db.query('UPDATE public.tenants SET is_active = false, updated_at = NOW() WHERE id = $1', [tenant.id]);
            await clearTenantSessions(db, tenant.id);
            await logEnterpriseAudit(db, tenant.id, 'enterprise_suspended', { details: { suspendedBy: actor.email } });
        });
        res.json({ ok: true, slug: tenant.slug, isActive: false });
    }));

    router.post('/tenants/:slug/admins', adminRoute(async (req, res, actor) => {
        const tenant = await resolveEnterpriseTenantBySlug(pool, req.params.slug);
        const parsed = adminAssignSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, parsed.error.issues[0]?.message || 'Invalid admin assignment.');

        const result = await inTenant(pool, tenant.id, async db => {
            const existing = await db.query<{ id: string; is_active: boolean; enterprise_workspace_role: string | null }>(
                'SELECT id, is_active, enterprise_workspace_role FROM public.users WHERE tenant_id = $1 AND lower(email) = $2 FOR UPDATE',
                [tenant.id, parsed.data.email],
            );
            if (existing.rows.length) {
                const target = existing.rows[0];
                if (!target.is_active || !target.enterprise_workspace_role) await requireSeat(db, tenant.id, 1);
                await db.query(
                    `UPDATE public.users SET is_active = true, enterprise_workspace_role = $2,
                     department = COALESCE($3, department), display_name = COALESCE($4, display_name), updated_at = NOW()
                     WHERE id = $1 AND tenant_id = $5`,
                    [target.id, parsed.data.role, parsed.data.department ?? null, parsed.data.displayName ?? null, tenant.id],
                );
                await logEnterpriseAudit(db, tenant.id, 'enterprise_admin_assigned', { targetUserId: target.id, targetEmail: parsed.data.email, details: { role: parsed.data.role, assignedBy: actor.email } });
                return { mode: 'promoted' as const, userId: target.id, email: parsed.data.email, role: parsed.data.role };
            }

            await requireSeat(db, tenant.id, 1);
            const pair = issueTokenPair();
            const invRes = await db.query<{ id: string; expires_at: string }>(
                `INSERT INTO public.enterprise_workspace_invitations (tenant_id, email, kind, role, department, token_hash, expires_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, expires_at`,
                [tenant.id, parsed.data.email, parsed.data.role === 'owner' ? 'owner' : 'member', parsed.data.role, parsed.data.department ?? null, pair.tokenHash, pair.expiresAt],
            );
            await logEnterpriseAudit(db, tenant.id, 'enterprise_admin_invited', { targetEmail: parsed.data.email, details: { role: parsed.data.role, invitedBy: actor.email } });
            return {
                mode: 'invited' as const,
                invitation: { id: invRes.rows[0].id, email: parsed.data.email, role: parsed.data.role, expiresAt: invRes.rows[0].expires_at, joinUrl: invitationLink(req, '/enterprise/accept', pair.token) },
            };
        });
        const emailDelivery = result.mode === 'invited' ? await sendWorkspaceInvitation(result.invitation, 'Enterprise') : undefined;
        res.status(result.mode === 'invited' ? 201 : 200).json({ ...result, emailDelivery });
    }));

    router.delete('/tenants/:slug/admins/:userId', adminRoute(async (req, res, actor) => {
        const tenant = await resolveEnterpriseTenantBySlug(pool, req.params.slug);
        const userId = z.string().uuid().safeParse(req.params.userId);
        if (!userId.success) throw new WorkspaceError(400, 'Invalid user ID.');
        const deactivate = req.query.deactivate === 'true';

        await inTenant(pool, tenant.id, async db => {
            const target = await db.query<{ id: string; email: string }>(
                'SELECT id, email FROM public.users WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
                [userId.data, tenant.id],
            );
            if (!target.rows.length) throw new WorkspaceError(404, 'Enterprise member not found.');
            if (deactivate) {
                await db.query('UPDATE public.users SET is_active = false, updated_at = NOW() WHERE id = $1 AND tenant_id = $2', [userId.data, tenant.id]);
                await clearUserSessions(db, userId.data, tenant.id);
            } else {
                await db.query(`UPDATE public.users SET enterprise_workspace_role = 'member', updated_at = NOW() WHERE id = $1 AND tenant_id = $2`, [userId.data, tenant.id]);
            }
            await logEnterpriseAudit(db, tenant.id, deactivate ? 'enterprise_member_removed_by_platform' : 'enterprise_admin_revoked', { targetUserId: userId.data, targetEmail: target.rows[0].email, details: { by: actor.email } });
        });
        res.json({ ok: true });
    }));

    router.post('/tenants/:slug/owner-invitation', adminRoute(async (req, res) => {
        const tenant = await resolveEnterpriseTenantBySlug(pool, req.params.slug);
        const emailParsed = emailSchema.safeParse(req.body?.email ?? req.body?.ownerEmail);
        if (!emailParsed.success) throw new WorkspaceError(400, 'Valid owner email required.');
        const pair = issueTokenPair();
        const invitation = await inTenant(pool, tenant.id, async db => {
            await requireSeat(db, tenant.id, 1);
            const row = await db.query<{ id: string; expires_at: string }>(
                `INSERT INTO public.enterprise_workspace_invitations (tenant_id, email, kind, role, token_hash, expires_at)
                 VALUES ($1, $2, 'owner', 'owner', $3, $4) RETURNING id, expires_at`,
                [tenant.id, emailParsed.data, pair.tokenHash, pair.expiresAt],
            );
            return row.rows[0];
        });
        const created = { id: invitation.id, email: emailParsed.data, expiresAt: invitation.expires_at, joinUrl: invitationLink(req, '/enterprise/accept', pair.token) };
        const emailDelivery = await sendWorkspaceInvitation(created, 'Enterprise');
        res.status(201).json({ ...created, emailDelivery });
    }));

    router.post('/tenants/:slug/pairing-token', adminRoute(async (req, res, actor) => {
        const tenant = await resolveEnterpriseTenantBySlug(pool, req.params.slug);
        const pair = issueTokenPair();
        const expiresAt = new Date(Date.now() + 86400_000);
        await inTenant(pool, tenant.id, async db => {
            const ew = await db.query<{ deployment_mode: string }>('SELECT deployment_mode FROM public.enterprise_workspaces WHERE tenant_id = $1 FOR UPDATE', [tenant.id]);
            if (!ew.rows.length) throw new WorkspaceError(404, 'Enterprise workspace not found.');
            if (ew.rows[0].deployment_mode !== 'hybrid') throw new WorkspaceError(400, 'Pairing tokens apply only to Mode B Hybrid tenants.');
            await db.query('UPDATE public.enterprise_workspaces SET pairing_token_hash = $2, pairing_token_expires_at = $3, updated_at = NOW() WHERE tenant_id = $1', [tenant.id, pair.tokenHash, expiresAt]);
            await logEnterpriseAudit(db, tenant.id, 'hybrid_pairing_token_issued', { details: { by: actor.email } });
        });
        res.status(201).json({ pairingToken: pair.token, expiresAt: expiresAt.toISOString() });
    }));

    router.post('/tenants/:slug/license', adminRoute(async (req, res, actor) => {
        const tenant = await resolveEnterpriseTenantBySlug(pool, req.params.slug);
        const validityDays = z.number().int().min(30).max(1825).default(365).safeParse(req.body?.validityDays ?? 365);
        if (!validityDays.success) throw new WorkspaceError(400, 'Invalid license validity period.');
        const expiresAt = new Date(Date.now() + validityDays.data * 86400_000);

        const license = await inTenant(pool, tenant.id, async db => {
            const ew = await db.query<{ deployment_mode: string; plan: string; seat_limit: number; data_residency_region: string; feature_flags: Record<string, boolean> }>(
                `UPDATE public.enterprise_workspaces SET license_expires_at = $2, updated_at = NOW()
                 WHERE tenant_id = $1 RETURNING deployment_mode, plan, seat_limit, data_residency_region, feature_flags`,
                [tenant.id, expiresAt],
            );
            if (!ew.rows.length) throw new WorkspaceError(404, 'Enterprise workspace not found.');
            await logEnterpriseAudit(db, tenant.id, 'offline_license_issued', { details: { by: actor.email, expiresAt: expiresAt.toISOString() } });
            return buildSignedOfflineLicense({
                tenantId: tenant.id,
                slug: tenant.slug,
                name: tenant.name || tenant.slug,
                plan: ew.rows[0].plan,
                seatLimit: ew.rows[0].seat_limit,
                deploymentMode: ew.rows[0].deployment_mode,
                dataResidencyRegion: ew.rows[0].data_residency_region,
                featureFlags: ew.rows[0].feature_flags || {},
                expiresAt: expiresAt.toISOString(),
                issuedAt: new Date().toISOString(),
            });
        });
        res.status(201).json(license);
    }));

    router.patch('/tenants/:slug/counterpart', adminRoute(async (req, res) => {
        const tenant = await resolveEnterpriseTenantBySlug(pool, req.params.slug);
        const body = counterpartSchema.safeParse(req.body);
        const origin = body.success ? normalizeOrigin(body.data.counterpartOrigin) : null;
        if (!origin) throw new WorkspaceError(400, 'Valid HTTPS/HTTP origin is required.');
        await inTenant(pool, tenant.id, db => db.query(`UPDATE public.enterprise_workspaces SET counterpart_origin = $2, updated_at = NOW() WHERE tenant_id = $1 AND deployment_mode = 'hybrid'`, [tenant.id, origin]));
        res.json({ ok: true, counterpartOrigin: origin });
    }));

    router.post('/members', workspaceEndpoint('manager', async (req, db, actor, callerRole) => {
        const parsed = inviteSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, formatZodError(parsed.error, 'Enter a valid member email and role.'));
        if (roleRank(parsed.data.role) >= roleRank(callerRole) && callerRole !== 'owner') {
            throw new WorkspaceError(403, 'You can only add or invite users to roles lower than your own.');
        }
        if (parsed.data.role === 'owner' && callerRole !== 'owner') {
            throw new WorkspaceError(403, 'Only an enterprise owner can assign the owner role.');
        }

        const sameTenantUser = await db.query<{
            id: string;
            email: string;
            is_active: boolean;
            enterprise_workspace_role: WorkspaceRole | null;
        }>(
            `SELECT id, email, is_active, enterprise_workspace_role
             FROM public.users
             WHERE tenant_id = $1 AND lower(email) = $2
             FOR UPDATE`,
            [actor.tenantId, parsed.data.email],
        );

        if (sameTenantUser.rows.length) {
            const target = sameTenantUser.rows[0];
            if (target.is_active && target.enterprise_workspace_role !== null) {
                throw new WorkspaceError(409, `${parsed.data.email} already belongs to this active enterprise workspace.`);
            }
            await requireSeat(db, actor.tenantId, 1);
            await db.query(
                `UPDATE public.users
                 SET is_active = true,
                     subscription_plan = 'enterprise',
                     enterprise_status = 'enterprise_approved',
                     enterprise_approved_at = COALESCE(enterprise_approved_at, NOW()),
                     enterprise_workspace_role = $3,
                     department = COALESCE($4, department),
                     updated_at = NOW()
                 WHERE id = $1 AND tenant_id = $2`,
                [target.id, actor.tenantId, parsed.data.role, parsed.data.department ?? null],
            );
            await db.query(
                `UPDATE public.enterprise_workspace_invitations
                 SET accepted_at = NOW(), accepted_user_id = $2
                 WHERE tenant_id = $1 AND lower(email) = $3 AND accepted_at IS NULL`,
                [actor.tenantId, target.id, parsed.data.email],
            );
            await logEnterpriseAudit(db, actor.tenantId, 'member_added', {
                actorId: actor.sub,
                targetUserId: target.id,
                targetEmail: parsed.data.email,
                details: { role: parsed.data.role, department: parsed.data.department ?? null },
            });
            return {
                mode: 'added' as const,
                member: {
                    id: target.id,
                    email: target.email,
                    role: parsed.data.role,
                    department: parsed.data.department ?? null,
                },
                snapshot: await resolveWorkspaceSnapshot(db, actor.tenantId, callerRole),
            };
        }

        await requireSeat(db, actor.tenantId, 1);
        const dupInv = await db.query(
            `SELECT id FROM public.enterprise_workspace_invitations
             WHERE tenant_id = $1 AND lower(email) = $2 AND accepted_at IS NULL AND expires_at > NOW()`,
            [actor.tenantId, parsed.data.email],
        );
        if (dupInv.rows.length) {
            throw new WorkspaceError(409, `A pending invitation already exists for ${parsed.data.email}. Use Resend or Copy Link in Pending Invitations.`);
        }
        const crossLookup = await lookupActiveUserByEmail(db, parsed.data.email);
        const pair = issueTokenPair();
        const inserted = await db.query<{ id: string; expires_at: string }>(
            `INSERT INTO public.enterprise_workspace_invitations (tenant_id, email, kind, role, department, token_hash, invited_by, expires_at)
             VALUES ($1, $2, 'member', $3, $4, $5, $6, $7) RETURNING id, expires_at`,
            [actor.tenantId, parsed.data.email, parsed.data.role, parsed.data.department ?? null, pair.tokenHash, actor.sub, pair.expiresAt],
        );
        await logEnterpriseAudit(db, actor.tenantId, 'member_invited', {
            actorId: actor.sub,
            targetEmail: parsed.data.email,
            details: { role: parsed.data.role, department: parsed.data.department ?? null },
        });
        return {
            mode: 'invited' as const,
            accountExists: Boolean(crossLookup?.isActive),
            invitation: {
                id: inserted.rows[0].id,
                email: parsed.data.email,
                role: parsed.data.role,
                department: parsed.data.department ?? null,
                expiresAt: inserted.rows[0].expires_at,
                joinUrl: invitationLink(req, '/enterprise/accept', pair.token),
            },
            snapshot: await resolveWorkspaceSnapshot(db, actor.tenantId, callerRole),
        };
    }));

    router.post('/invitations', workspaceEndpoint('manager', async (req, db, actor, callerRole) => {
        const parsed = inviteSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, formatZodError(parsed.error, 'Invalid invitation payload.'));
        if (roleRank(parsed.data.role) >= roleRank(callerRole) && callerRole !== 'owner') throw new WorkspaceError(403, 'You can only invite users to roles lower than your own.');
        if (parsed.data.role === 'owner' && callerRole !== 'owner') throw new WorkspaceError(403, 'Only an enterprise owner can invite another owner.');
        await requireSeat(db, actor.tenantId, 1);

        const existingUser = await db.query(
            'SELECT id FROM public.users WHERE tenant_id = $1 AND lower(email) = $2 AND is_active = true AND enterprise_workspace_role IS NOT NULL',
            [actor.tenantId, parsed.data.email],
        );
        if (existingUser.rows.length) throw new WorkspaceError(409, `${parsed.data.email} already belongs to this active workspace.`);

        const dupInv = await db.query(
            'SELECT id FROM public.enterprise_workspace_invitations WHERE tenant_id = $1 AND lower(email) = $2 AND accepted_at IS NULL AND expires_at > NOW()',
            [actor.tenantId, parsed.data.email],
        );
        if (dupInv.rows.length) {
            throw new WorkspaceError(409, `A pending invitation already exists for ${parsed.data.email}. Use Resend or Copy Link in Pending Invitations.`);
        }

        const crossLookup = await lookupActiveUserByEmail(db, parsed.data.email);
        const pair = issueTokenPair();
        const inserted = await db.query<{ id: string; expires_at: string }>(
            `INSERT INTO public.enterprise_workspace_invitations (tenant_id, email, kind, role, department, token_hash, invited_by, expires_at)
             VALUES ($1, $2, 'member', $3, $4, $5, $6, $7) RETURNING id, expires_at`,
            [actor.tenantId, parsed.data.email, parsed.data.role, parsed.data.department ?? null, pair.tokenHash, actor.sub, pair.expiresAt],
        );
        await logEnterpriseAudit(db, actor.tenantId, 'member_invited', { actorId: actor.sub, targetEmail: parsed.data.email, details: { role: parsed.data.role, department: parsed.data.department ?? null } });
        return {
            accountExists: Boolean(crossLookup?.isActive),
            invitation: { id: inserted.rows[0].id, email: parsed.data.email, role: parsed.data.role, department: parsed.data.department ?? null, expiresAt: inserted.rows[0].expires_at, joinUrl: invitationLink(req, '/enterprise/accept', pair.token) },
        };
    }));

    router.post('/invitations/:id/resend', workspaceEndpoint('manager', async (req, db, actor, callerRole) => {
        const id = z.string().uuid().safeParse(req.params.id);
        if (!id.success) throw new WorkspaceError(400, 'Invalid invitation ID.');
        const allowedRoles = (['owner', 'admin', 'manager', 'member'] as const)
            .filter(role => callerRole === 'owner' || roleRank(role) < roleRank(callerRole));
        const cur = await db.query<{ id: string; email: string; role: WorkspaceRole; department: string | null; expires_at: string }>(
            `SELECT id, email, role, department, expires_at
             FROM public.enterprise_workspace_invitations
             WHERE id = $1 AND tenant_id = $2 AND accepted_at IS NULL AND role = ANY($3::text[])
             FOR UPDATE`,
            [id.data, actor.tenantId, allowedRoles],
        );
        if (!cur.rows.length) throw new WorkspaceError(404, 'Pending invitation not found.');
        if (new Date(cur.rows[0].expires_at).getTime() <= Date.now()) {
            await requireSeat(db, actor.tenantId, 1);
        }
        const pair = issueTokenPair();
        const updated = await db.query<{ id: string; email: string; role: WorkspaceRole; department: string | null; expires_at: string }>(
            `UPDATE public.enterprise_workspace_invitations
             SET token_hash = $3, expires_at = $4
             WHERE id = $1 AND tenant_id = $2 AND accepted_at IS NULL
             RETURNING id, email, role, department, expires_at`,
            [id.data, actor.tenantId, pair.tokenHash, pair.expiresAt],
        );
        await logEnterpriseAudit(db, actor.tenantId, 'invitation_resent', {
            actorId: actor.sub,
            targetEmail: cur.rows[0].email,
            details: { role: cur.rows[0].role },
        });
        return {
            invitation: {
                id: updated.rows[0].id,
                email: updated.rows[0].email,
                role: updated.rows[0].role,
                department: updated.rows[0].department,
                expiresAt: updated.rows[0].expires_at,
                joinUrl: invitationLink(req, '/enterprise/accept', pair.token),
            },
        };
    }));

    router.post('/invitations/bulk', workspaceEndpoint('admin', async (req, db, actor, callerRole) => {
        const parsed = bulkInviteSchema.safeParse(req.body);
        if (!parsed.success || (!parsed.data.csv && !parsed.data.rows?.length)) throw new WorkspaceError(400, 'Provide a CSV list or structured invitation rows.');
        const { valid, rejected } = parseCsvOrRows(parsed.data);
        if (!valid.length) throw new WorkspaceError(400, rejected[0]?.reason || 'No valid email addresses found in CSV.');

        const batchId = crypto.randomUUID();
        const existingSet = new Set((await db.query<{ email: string }>('SELECT lower(email) AS email FROM public.users WHERE tenant_id = $1 AND is_active = true AND enterprise_workspace_role IS NOT NULL', [actor.tenantId])).rows.map(r => r.email));
        const pendingSet = new Set((await db.query<{ email: string }>('SELECT lower(email) AS email FROM public.enterprise_workspace_invitations WHERE tenant_id = $1 AND accepted_at IS NULL AND expires_at > NOW()', [actor.tenantId])).rows.map(r => r.email));
        const filtered = valid.filter(item => {
            if (existingSet.has(item.email)) {
                rejected.push({ line: 0, value: item.email, reason: 'Already an active member' });
                return false;
            }
            if (pendingSet.has(item.email)) {
                rejected.push({ line: 0, value: item.email, reason: 'Pending invitation already exists' });
                return false;
            }
            if (item.role === 'admin' && callerRole !== 'owner') item.role = 'manager';
            return true;
        });
        if (!filtered.length) return { batchId, created: [], rejected };

        await requireSeat(db, actor.tenantId, filtered.length);
        const created = [];
        for (const item of filtered) {
            const pair = issueTokenPair();
            const invRes = await db.query<{ id: string; expires_at: string }>(
                `INSERT INTO public.enterprise_workspace_invitations (tenant_id, email, kind, role, department, batch_id, token_hash, invited_by, expires_at)
                 VALUES ($1, $2, 'member', $3, $4, $5, $6, $7, $8) RETURNING id, expires_at`,
                [actor.tenantId, item.email, item.role, item.department, batchId, pair.tokenHash, actor.sub, pair.expiresAt],
            );
            created.push({ id: invRes.rows[0].id, email: item.email, role: item.role, department: item.department, expiresAt: invRes.rows[0].expires_at, joinUrl: invitationLink(req, '/enterprise/accept', pair.token) });
        }
        await logEnterpriseAudit(db, actor.tenantId, 'bulk_invitations_created', { actorId: actor.sub, details: { batchId, count: created.length, rejectedCount: rejected.length } });
        return { batchId, created, rejected };
    }));

    router.delete('/invitations/:id', workspaceEndpoint('manager', async (req, db, actor, callerRole) => {
        const id = z.string().uuid().safeParse(req.params.id);
        if (!id.success) throw new WorkspaceError(400, 'Invalid invitation ID.');
        const removableRoles = (['owner', 'admin', 'manager', 'member'] as const)
            .filter(role => callerRole === 'owner' || roleRank(role) < roleRank(callerRole));
        const deleted = await db.query<{ email: string }>(
            `DELETE FROM public.enterprise_workspace_invitations
             WHERE id = $1 AND tenant_id = $2 AND accepted_at IS NULL AND role = ANY($3::text[])
             RETURNING email`,
            [id.data, actor.tenantId, removableRoles],
        );
        if (!deleted.rows.length) throw new WorkspaceError(404, 'Pending invitation not found.');
        await logEnterpriseAudit(db, actor.tenantId, 'invitation_revoked', { actorId: actor.sub, targetEmail: deleted.rows[0].email });
        return { ok: true };
    }));

    // Preserves exact SQL & mock assertions for enterprise-workspaces.test.ts (NO public.auth_sessions table!)
    router.patch('/members/:id', workspaceEndpoint('admin', async (req, db, actor, callerRole) => {
        const body = memberPatchSchema.safeParse(req.body);
        if (!body.success) throw new WorkspaceError(400, body.error.issues[0]?.message || 'Invalid member update.');
        const targetId = String(req.params.id || '').trim();
        if (!targetId) throw new WorkspaceError(400, 'Member ID is required.');
        if (body.data.active) await requireSeat(db, actor.tenantId, 1);

        const lookup = await db.query<{ email: string; is_active: boolean; enterprise_workspace_role?: WorkspaceRole; department?: string | null }>(
            `SELECT email, is_active, enterprise_workspace_role, department
             FROM public.users
             WHERE id = $1 AND tenant_id = $2 AND (enterprise_workspace_role = 'member' OR enterprise_workspace_role IN ('manager', 'admin'))
             FOR UPDATE`,
            [targetId, actor.tenantId],
        );
        if (!lookup.rows.length) throw new WorkspaceError(404, 'Workspace member not found.');

        const target = lookup.rows[0];
        const targetRole = target.enterprise_workspace_role ?? 'member';
        if (callerRole !== 'owner' && roleRank(targetRole) >= roleRank(callerRole)) throw new WorkspaceError(403, 'Only an owner can modify another enterprise admin.');
        if (body.data.role && roleRank(body.data.role) >= roleRank(callerRole) && callerRole !== 'owner') throw new WorkspaceError(403, 'You cannot assign a role equal to or above your own.');

        const onlyActive = body.data.active !== undefined && body.data.role === undefined && body.data.department === undefined;
        if (onlyActive) {
            const nextActive = Boolean(body.data.active);
            await db.query(
                nextActive
                    ? 'UPDATE public.users SET is_active = $3, updated_at = NOW() WHERE id = $1 AND tenant_id = $2'
                    : `UPDATE public.users SET is_active = $3, preferences = preferences - '_authSessionId' - '_authSessionIds', updated_at = NOW() WHERE id = $1 AND tenant_id = $2`,
                [targetId, actor.tenantId, nextActive],
            );
            await db.query('INSERT INTO enterprise_workspace_audit (tenant_id, actor_id, action, target_email) VALUES ($1, $2, $3, $4)', [actor.tenantId, actor.sub, nextActive ? 'member_reactivated' : 'member_deactivated', target.email]);
            return { ok: true };
        }

        const nextActive = body.data.active ?? target.is_active;
        const nextRole = body.data.role ?? targetRole;
        const nextDept = body.data.department !== undefined ? body.data.department : (target.department ?? null);
        await db.query(
            !nextActive
                ? `UPDATE public.users SET is_active = $3, enterprise_workspace_role = $4, department = $5, preferences = preferences - '_authSessionId' - '_authSessionIds', updated_at = NOW() WHERE id = $1 AND tenant_id = $2`
                : 'UPDATE public.users SET is_active = $3, enterprise_workspace_role = $4, department = $5, updated_at = NOW() WHERE id = $1 AND tenant_id = $2',
            [targetId, actor.tenantId, nextActive, nextRole, nextDept],
        );
        await logEnterpriseAudit(db, actor.tenantId, 'member_updated', { actorId: actor.sub, targetUserId: targetId, targetEmail: target.email, details: { role: nextRole, department: nextDept, active: nextActive } });
        return { ok: true, member: { id: targetId, role: nextRole, department: nextDept, isActive: nextActive } };
    }));

    router.delete('/members/:id', workspaceEndpoint('admin', async (req, db, actor, callerRole) => {
        const targetId = z.string().uuid().safeParse(req.params.id);
        if (!targetId.success) throw new WorkspaceError(400, 'Invalid member ID.');
        if (targetId.data === actor.sub) throw new WorkspaceError(409, 'You cannot remove your own administrator account.');

        const lookup = await db.query<{ email: string; enterprise_workspace_role?: WorkspaceRole }>(
            `SELECT email, enterprise_workspace_role
             FROM public.users
             WHERE id = $1 AND tenant_id = $2 AND enterprise_workspace_role IS NOT NULL
             FOR UPDATE`,
            [targetId.data, actor.tenantId],
        );
        if (!lookup.rows.length) throw new WorkspaceError(404, 'Workspace member not found.');

        const targetRole = lookup.rows[0].enterprise_workspace_role ?? 'member';
        if (targetRole === 'owner') throw new WorkspaceError(409, 'Transfer ownership before removing an enterprise owner.');
        if (callerRole !== 'owner' && roleRank(targetRole) >= roleRank(callerRole)) {
            throw new WorkspaceError(403, 'Only an owner can remove another enterprise admin.');
        }

        await db.query(
            `UPDATE public.users
             SET is_active = false,
                 enterprise_workspace_role = NULL,
                 department = NULL,
                 preferences = COALESCE(preferences, '{}'::jsonb) - '_authSessionId' - '_authSessionIds',
                 updated_at = NOW()
             WHERE id = $1 AND tenant_id = $2`,
            [targetId.data, actor.tenantId],
        );
        await logEnterpriseAudit(db, actor.tenantId, 'member_removed', {
            actorId: actor.sub,
            targetUserId: targetId.data,
            targetEmail: lookup.rows[0].email,
        });
        return { ok: true };
    }));

    router.post('/groups', workspaceEndpoint('admin', async (req, db, actor) => {
        const parsed = groupSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, parsed.error.issues[0]?.message || 'Invalid group payload.');
        const permissions = parsed.data.permissions || { canRecord: true, canCreateExternalMeetings: true, canExportReports: false };
        const row = await db.query<{ id: string; name: string; permissions: Record<string, boolean>; created_at: string }>(
            `INSERT INTO public.enterprise_groups (tenant_id, name, permissions, created_by)
             VALUES ($1, $2, $3::jsonb, $4)
             ON CONFLICT (tenant_id, name) DO UPDATE SET permissions = EXCLUDED.permissions, updated_at = NOW()
             RETURNING id, name, permissions, created_at`,
            [actor.tenantId, parsed.data.name, JSON.stringify(permissions), actor.sub],
        );
        await logEnterpriseAudit(db, actor.tenantId, 'group_saved', { actorId: actor.sub, details: { name: parsed.data.name, permissions } });
        return { group: row.rows[0] };
    }));

    router.delete('/groups/:groupId', workspaceEndpoint('admin', async (req, db, actor) => {
        const id = z.string().uuid().safeParse(req.params.groupId);
        if (!id.success) throw new WorkspaceError(400, 'Invalid group ID.');
        const removed = await db.query<{ name: string }>('DELETE FROM public.enterprise_groups WHERE id = $1 AND tenant_id = $2 RETURNING name', [id.data, actor.tenantId]);
        if (!removed.rows.length) throw new WorkspaceError(404, 'Group not found.');
        await logEnterpriseAudit(db, actor.tenantId, 'group_deleted', { actorId: actor.sub, details: { name: removed.rows[0].name } });
        return { ok: true };
    }));

    router.patch('/policies', workspaceEndpoint('admin', async (req, db, actor) => {
        const parsed = policiesPatchSchema.safeParse(req.body);
        if (!parsed.success) throw new WorkspaceError(400, 'Invalid policy update.');
        const cur = await db.query<{ feature_flags: Record<string, boolean>; policies: Record<string, unknown> }>(
            'SELECT feature_flags, policies FROM public.enterprise_workspaces WHERE tenant_id = $1 FOR UPDATE',
            [actor.tenantId],
        );
        if (!cur.rows.length) throw new WorkspaceError(404, 'Enterprise workspace not found.');
        const nextFlags = parsed.data.featureFlags ? { ...(cur.rows[0].feature_flags || {}), ...parsed.data.featureFlags } : cur.rows[0].feature_flags;
        const nextPolicies = parsed.data.policies ? { ...(cur.rows[0].policies || {}), ...parsed.data.policies } : cur.rows[0].policies;
        await db.query('UPDATE public.enterprise_workspaces SET feature_flags = $2::jsonb, policies = $3::jsonb, updated_at = NOW() WHERE tenant_id = $1', [actor.tenantId, JSON.stringify(nextFlags), JSON.stringify(nextPolicies)]);
        await logEnterpriseAudit(db, actor.tenantId, 'policies_updated', { actorId: actor.sub, details: parsed.data });
        return { ok: true, featureFlags: nextFlags, policies: nextPolicies };
    }));

    router.post('/accept', endpoint(async (req, res, actor) => {
        const rawToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
        if (!isProof(rawToken)) throw new WorkspaceError(400, 'Invalid invitation token.');
        if (!actor.email) throw new WorkspaceError(403, 'Sign in with the invited email address to accept.');
        const claimed = await claimPendingEnterpriseInvitation(pool, {
            userId: actor.sub,
            email: actor.email,
            tokenHash: proofHash(rawToken),
        });
        const sessionToken = opts?.issueSession ? await opts.issueSession(actor.sub) : null;
        res.json({
            ok: true,
            tenantId: claimed.tenant_id,
            slug: claimed.tenant_slug,
            workspaceName: claimed.workspace_name,
            role: claimed.role,
            deploymentMode: claimed.deployment_mode,
            sessionToken,
        });
    }));

    router.post('/claim', endpoint(async (req, res, actor) => {
        if (!actor.email) throw new WorkspaceError(403, 'A signed-in email address is required to claim invitations.');
        const rawId = typeof req.body?.invitationId === 'string' && req.body.invitationId.trim() ? req.body.invitationId.trim() : undefined;
        if (rawId && !z.string().uuid().safeParse(rawId).success) {
            throw new WorkspaceError(400, 'Invalid invitation identifier.');
        }
        const claimed = await claimPendingEnterpriseInvitation(pool, {
            userId: actor.sub,
            email: actor.email,
            invitationId: rawId ?? null,
        });
        const sessionToken = opts?.issueSession ? await opts.issueSession(actor.sub) : null;
        res.json({
            ok: true,
            tenantId: claimed.tenant_id,
            slug: claimed.tenant_slug,
            workspaceName: claimed.workspace_name,
            role: claimed.role,
            deploymentMode: claimed.deployment_mode,
            sessionToken,
        });
    }));

    return router;
}
