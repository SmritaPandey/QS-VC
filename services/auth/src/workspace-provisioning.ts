import type { Pool, PoolClient } from 'pg';
import { inTenant } from './sso-store.js';
import {
    defaultBusinessSeatLimit,
    isCallerPlatformAdmin,
    WorkspaceError,
    type VerifiedActor,
    type WorkspaceRole,
} from './workspace-governance-helpers.js';

export type BusinessPlanCode = 'business' | 'business_trial' | 'business_plus';
export type BillingSource = 'manual' | 'checkout' | 'admin';

export type BusinessMembershipRow = {
    workspace_id: string;
    tenant_id: string;
    workspace_name: string;
    plan: BusinessPlanCode;
    seat_limit: number;
    role: WorkspaceRole;
    status: 'active' | 'deactivated';
    department: string | null;
    billing_source: BillingSource;
    plan_expires_at: string | null;
    is_active: boolean;
};

export type PendingInvitationSummary = {
    kind: 'enterprise' | 'business';
    invitationId: string;
    tenantId: string;
    workspaceId: string | null;
    workspaceName: string;
    tenantSlug: string | null;
    plan: string | null;
    role: WorkspaceRole;
    department: string | null;
    deploymentMode: string | null;
    expiresAt: string;
};

type DbQueryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export function toBusinessPlanCode(rawPlan: string | null | undefined): BusinessPlanCode | null {
    if (!rawPlan) return null;
    const normalized = rawPlan.trim().toLowerCase();
    if (normalized === 'business_plus') return 'business_plus';
    if (normalized === 'business_trial') return 'business_trial';
    if (normalized === 'business') return 'business';
    return null;
}

export function deriveTeamName(explicitName?: string | null, displayName?: string | null, email?: string | null): string {
    const cleanExplicit = explicitName?.trim();
    if (cleanExplicit && cleanExplicit.length >= 2) return cleanExplicit.slice(0, 120);
    const cleanDisplay = displayName?.trim();
    if (cleanDisplay && cleanDisplay.length >= 2) return `${cleanDisplay.slice(0, 108)} Team`.slice(0, 120);
    const localPart = email?.split('@')[0]?.trim();
    if (localPart && localPart.length >= 2) return `${localPart.slice(0, 108)} Team`.slice(0, 120);
    return 'Business Team';
}

export async function resolvePersonalFallbackTenantId(db: DbQueryable): Promise<string | null> {
    const res = await db.query<{ id: string }>(
        `SELECT id FROM public.tenants WHERE slug = 'personal-free' AND is_active = true LIMIT 1`,
    );
    return res.rows[0]?.id ?? null;
}

/**
 * Idempotently provisions, links, or upgrades the Business workspace owned by a user
 * whenever they purchase/start a Business trial or are assigned a Business plan.
 */
export async function syncBusinessPlanWorkspace(
    db: DbQueryable,
    params: {
        userId: string;
        tenantId: string;
        plan: string | null | undefined;
        email?: string | null;
        displayName?: string | null;
        paymentSubscriptionId?: string | null;
        billingSource?: BillingSource;
        planExpiresAt?: Date | string | null;
        actorId?: string | null;
        seatLimit?: number | null;
        teamName?: string | null;
    },
): Promise<{ workspaceId: string; plan: BusinessPlanCode; seatLimit: number } | null> {
    const planCode = toBusinessPlanCode(params.plan);
    if (!planCode) return null;

    const targetSeats = Math.max(
        1,
        Math.min(500, params.seatLimit ?? defaultBusinessSeatLimit(planCode)),
    );
    const source: BillingSource = params.billingSource ?? 'manual';
    const expiresIso = params.planExpiresAt
        ? (params.planExpiresAt instanceof Date ? params.planExpiresAt.toISOString() : params.planExpiresAt)
        : null;

    const existingOwned = await db.query<{ id: string; seat_limit: number; billing_source: string | null }>(
        `SELECT id, seat_limit, billing_source
         FROM public.business_workspaces
         WHERE owner_user_id = $1
         LIMIT 1`,
        [params.userId],
    );

    let workspaceRow = existingOwned.rows[0] ?? null;

    if (!workspaceRow && params.email) {
        const pendingOwned = await db.query<{ id: string; seat_limit: number; billing_source: string | null }>(
            `SELECT id, seat_limit, billing_source
             FROM public.business_workspaces
             WHERE owner_user_id IS NULL AND lower(pending_owner_email) = lower($1)
             LIMIT 1`,
            [params.email],
        );
        workspaceRow = pendingOwned.rows[0] ?? null;
    }

    if (!workspaceRow) {
        // Avoid conflicting with membership in someone else's existing Business team.
        const existingMember = await db.query<{ workspace_id: string }>(
            `SELECT workspace_id FROM public.business_workspace_members WHERE user_id = $1 LIMIT 1`,
            [params.userId],
        );
        if (existingMember.rows[0]?.workspace_id) return null;

        let displayName = params.displayName ?? null;
        let email = params.email ?? null;
        if (!displayName && !email) {
            const userInfo = await db.query<{ display_name: string | null; email: string | null }>(
                `SELECT display_name, email FROM public.users WHERE id = $1 LIMIT 1`,
                [params.userId],
            );
            displayName = userInfo.rows[0]?.display_name ?? null;
            email = userInfo.rows[0]?.email ?? null;
        }
        const safeName = deriveTeamName(params.teamName, displayName, email);

        const created = await db.query<{ id: string }>(
            `INSERT INTO public.business_workspaces (
                tenant_id, owner_user_id, pending_owner_email, name, plan, seat_limit,
                payment_subscription_id, billing_source, plan_expires_at, created_by
             ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (owner_user_id) DO UPDATE
             SET plan = EXCLUDED.plan,
                 seat_limit = GREATEST(public.business_workspaces.seat_limit, EXCLUDED.seat_limit),
                 is_active = true,
                 payment_subscription_id = COALESCE(EXCLUDED.payment_subscription_id, public.business_workspaces.payment_subscription_id),
                 billing_source = CASE
                     WHEN EXCLUDED.billing_source = 'checkout' OR public.business_workspaces.billing_source = 'checkout' THEN 'checkout'
                     ELSE EXCLUDED.billing_source
                 END,
                 plan_expires_at = COALESCE(EXCLUDED.plan_expires_at, public.business_workspaces.plan_expires_at),
                 updated_at = NOW()
             RETURNING id`,
            [
                params.tenantId,
                params.userId,
                safeName,
                planCode,
                targetSeats,
                params.paymentSubscriptionId ?? null,
                source,
                expiresIso,
                params.actorId ?? params.userId,
            ],
        );

        const workspaceId = created.rows[0]?.id;
        if (!workspaceId) return null;

        await db.query(
            `INSERT INTO public.business_workspace_members (workspace_id, tenant_id, user_id, role, status, added_by)
             VALUES ($1, $2, $3, 'owner', 'active', $4)
             ON CONFLICT (workspace_id, user_id) DO UPDATE
             SET role = 'owner', status = 'active', updated_at = NOW()`,
            [workspaceId, params.tenantId, params.userId, params.actorId ?? params.userId],
        );
        await db.query(
            `INSERT INTO public.business_workspace_audit (workspace_id, tenant_id, actor_id, target_user_id, action, details)
             VALUES ($1, $2, $3, $4, 'plan_provisioned', $5)`,
            [
                workspaceId,
                params.tenantId,
                params.actorId ?? params.userId,
                params.userId,
                JSON.stringify({ plan: planCode, seatLimit: targetSeats, billingSource: source }),
            ],
        );
        return { workspaceId, plan: planCode, seatLimit: targetSeats };
    }

    const nextSeats = Math.max(Number(workspaceRow.seat_limit || 0), targetSeats);
    await db.query(
        `UPDATE public.business_workspaces
         SET owner_user_id = $2,
             pending_owner_email = NULL,
             plan = $3,
             seat_limit = $4,
             is_active = true,
             payment_subscription_id = COALESCE($5, payment_subscription_id),
             billing_source = CASE
                 WHEN $6 = 'checkout' OR billing_source = 'checkout' THEN 'checkout'
                 ELSE $6
             END,
             plan_expires_at = COALESCE($7, plan_expires_at),
             updated_at = NOW()
         WHERE id = $1`,
        [
            workspaceRow.id,
            params.userId,
            planCode,
            nextSeats,
            params.paymentSubscriptionId ?? null,
            source,
            expiresIso,
        ],
    );
    await db.query(
        `INSERT INTO public.business_workspace_members (workspace_id, tenant_id, user_id, role, status, added_by)
         VALUES ($1, $2, $3, 'owner', 'active', $4)
         ON CONFLICT (workspace_id, user_id) DO UPDATE
         SET role = 'owner', status = 'active', updated_at = NOW()`,
        [workspaceRow.id, params.tenantId, params.userId, params.actorId ?? params.userId],
    );
    await db.query(
        `INSERT INTO public.business_workspace_audit (workspace_id, tenant_id, actor_id, target_user_id, action, details)
         VALUES ($1, $2, $3, $4, 'plan_synced', $5)`,
        [
            workspaceRow.id,
            params.tenantId,
            params.actorId ?? params.userId,
            params.userId,
            JSON.stringify({ plan: planCode, seatLimit: nextSeats, billingSource: source }),
        ],
    );
    return { workspaceId: workspaceRow.id, plan: planCode, seatLimit: nextSeats };
}

export async function getUserBusinessMembership(
    db: Pick<Pool, 'query'>,
    userId: string | undefined | null,
): Promise<BusinessMembershipRow | null> {
    if (!userId) return null;
    try {
        const res = await db.query<BusinessMembershipRow>(
            `SELECT workspace_id, tenant_id, workspace_name, plan, seat_limit, role, status, department,
                    billing_source, plan_expires_at, is_active
             FROM public.qsvc_user_business_membership($1)`,
            [userId],
        );
        return res.rows[0] ?? null;
    } catch {
        return null;
    }
}

export async function getPendingInvitesForEmail(
    db: Pick<Pool, 'query'>,
    email: string | null | undefined,
): Promise<PendingInvitationSummary[]> {
    if (!email || !email.trim()) return [];
    try {
        const res = await db.query<{
            kind: 'enterprise' | 'business';
            invitation_id: string;
            tenant_id: string;
            workspace_id: string | null;
            workspace_name: string;
            tenant_slug: string | null;
            plan: string | null;
            role: WorkspaceRole;
            department: string | null;
            deployment_mode: string | null;
            expires_at: Date | string;
        }>(
            `SELECT kind, invitation_id, tenant_id, workspace_id, workspace_name, tenant_slug,
                    plan, role, department, deployment_mode, expires_at
             FROM public.qsvc_pending_workspace_invitations_for_email($1)`,
            [email.trim().toLowerCase()],
        );
        return res.rows.map(row => ({
            kind: row.kind,
            invitationId: row.invitation_id,
            tenantId: row.tenant_id,
            workspaceId: row.workspace_id,
            workspaceName: row.workspace_name,
            tenantSlug: row.tenant_slug,
            plan: row.plan,
            role: row.role,
            department: row.department,
            deploymentMode: row.deployment_mode,
            expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
        }));
    } catch {
        return [];
    }
}

export async function claimPendingBusinessInvitation(
    db: Pick<Pool, 'query'>,
    params: { userId: string; email: string; invitationId?: string | null; tokenHash?: string | null },
) {
    const res = await db.query<{
        status: string;
        workspace_id: string | null;
        tenant_id: string | null;
        workspace_name: string | null;
        plan: string | null;
        role: string | null;
    }>(
        `SELECT status, workspace_id, tenant_id, workspace_name, plan, role
         FROM public.qsvc_claim_business_invitation($1, $2, $3, $4)`,
        [params.userId, params.email, params.invitationId ?? null, params.tokenHash ?? null],
    );
    const row = res.rows[0];
    if (!row || row.status === 'not_found') {
        throw new WorkspaceError(404, 'Invitation link has expired, been claimed already, or belongs to a different email address.');
    }
    if (row.status === 'inactive') throw new WorkspaceError(403, 'That Business workspace is currently deactivated.');
    if (row.status === 'user_mismatch') throw new WorkspaceError(403, 'Sign in with the invited email address to claim this seat.');
    if (row.status === 'seat_limit_reached') throw new WorkspaceError(409, 'All seats in this Business team are currently occupied. Ask the team owner to free or expand seats.');
    if (row.status === 'conflict_other_workspace') throw new WorkspaceError(409, 'This account already belongs to another Business team workspace.');
    return row;
}

export async function claimPendingEnterpriseInvitation(
    db: Pick<Pool, 'query'>,
    params: { userId: string; email: string; invitationId?: string | null; tokenHash?: string | null },
) {
    const res = await db.query<{
        status: string;
        tenant_id: string | null;
        tenant_slug: string | null;
        workspace_name: string | null;
        role: string | null;
        deployment_mode: string | null;
    }>(
        `SELECT status, tenant_id, tenant_slug, workspace_name, role, deployment_mode
         FROM public.qsvc_claim_enterprise_invitation($1, $2, $3, $4)`,
        [params.userId, params.email, params.invitationId ?? null, params.tokenHash ?? null],
    );
    const row = res.rows[0];
    if (!row || row.status === 'not_found') {
        throw new WorkspaceError(404, 'Enterprise invitation has expired, was already accepted, or belongs to another email address.');
    }
    if (row.status === 'inactive') throw new WorkspaceError(403, 'This enterprise organisation is currently suspended.');
    if (row.status === 'seat_limit_reached') throw new WorkspaceError(409, 'All licensed seats in this Enterprise workspace are currently assigned. Ask an administrator to expand seats.');
    if (row.status === 'user_mismatch') throw new WorkspaceError(403, 'Sign in with the invited email address to accept this invitation.');
    return row;
}

export type WorkspaceInvitationPreview = {
    status: 'valid' | 'claimed' | 'expired' | 'inactive' | 'not_found' | 'seat_limit_reached';
    kind: 'business' | 'enterprise';
    workspaceName: string | null;
    tenantSlug: string | null;
    plan: string | null;
    role: string | null;
    department: string | null;
    deploymentMode: string | null;
    maskedEmail: string | null;
    matchesViewer: boolean | null;
    ssoRequired: boolean;
    accountExists: boolean;
    expiresAt: string | null;
};

export async function previewWorkspaceInvitation(
    db: Pick<Pool, 'query'>,
    kind: 'business' | 'enterprise',
    tokenHash: string,
    viewerEmail?: string | null,
): Promise<WorkspaceInvitationPreview> {
    const res = await db.query<{
        status: WorkspaceInvitationPreview['status'];
        kind: 'business' | 'enterprise';
        workspace_name: string | null;
        tenant_slug: string | null;
        plan: string | null;
        role: string | null;
        department: string | null;
        deployment_mode: string | null;
        masked_email: string | null;
        matches_viewer: boolean | null;
        sso_required: boolean;
        account_exists: boolean;
        expires_at: Date | string | null;
    }>(
        `SELECT status, kind, workspace_name, tenant_slug, plan, role, department, deployment_mode,
                masked_email, matches_viewer, sso_required, account_exists, expires_at
         FROM public.qsvc_preview_workspace_invitation($1, $2, $3)`,
        [kind, tokenHash, viewerEmail ?? null],
    );
    const row = res.rows[0];
    if (!row) {
        return {
            status: 'not_found',
            kind,
            workspaceName: null,
            tenantSlug: null,
            plan: null,
            role: null,
            department: null,
            deploymentMode: null,
            maskedEmail: null,
            matchesViewer: null,
            ssoRequired: false,
            accountExists: false,
            expiresAt: null,
        };
    }
    return {
        status: row.status,
        kind: row.kind,
        workspaceName: row.workspace_name,
        tenantSlug: row.tenant_slug,
        plan: row.plan,
        role: row.role,
        department: row.department,
        deploymentMode: row.deployment_mode,
        maskedEmail: row.masked_email,
        matchesViewer: row.matches_viewer,
        ssoRequired: Boolean(row.sso_required),
        accountExists: Boolean(row.account_exists),
        expiresAt: row.expires_at ? (row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at)) : null,
    };
}

export type ActiveUserLookup = {
    userId: string;
    tenantId: string;
    tenantSlug: string;
    tenantPlan: string;
    isActive: boolean;
    subscriptionPlan: string | null;
    enterpriseStatus: string | null;
    enterpriseWorkspaceRole: string | null;
    businessWorkspaceId: string | null;
};

export async function lookupActiveUserByEmail(
    db: DbQueryable,
    email: string,
): Promise<ActiveUserLookup | null> {
    try {
        const res = await db.query<{
            user_id: string;
            tenant_id: string;
            tenant_slug: string;
            tenant_plan: string;
            is_active: boolean;
            subscription_plan: string | null;
            enterprise_status: string | null;
            enterprise_workspace_role: string | null;
            business_workspace_id: string | null;
        }>(
            `SELECT user_id, tenant_id, tenant_slug, tenant_plan, is_active,
                    subscription_plan, enterprise_status, enterprise_workspace_role, business_workspace_id
             FROM public.qsvc_lookup_active_user_by_email($1)`,
            [email.trim().toLowerCase()],
        );
        const r = res.rows[0];
        if (!r) return null;
        return {
            userId: r.user_id,
            tenantId: r.tenant_id,
            tenantSlug: r.tenant_slug,
            tenantPlan: r.tenant_plan,
            isActive: r.is_active,
            subscriptionPlan: r.subscription_plan,
            enterpriseStatus: r.enterprise_status,
            enterpriseWorkspaceRole: r.enterprise_workspace_role,
            businessWorkspaceId: r.business_workspace_id,
        };
    } catch {
        return null;
    }
}

export async function provisionBusinessFromActivePlan(
    pool: Pool,
    actor: VerifiedActor,
): Promise<{ workspaceId: string; tenantId: string; role: WorkspaceRole } | null> {
    if (!actor.email) return null;
    const planRes = await pool.query<{
        id: string;
        tenant_id: string;
        email: string;
        display_name: string;
        subscription_plan: string | null;
        subscription_expires_at: Date | null;
        trial_ends_at: Date | null;
    }>(
        `SELECT id, tenant_id, email, display_name, subscription_plan, subscription_expires_at, trial_ends_at
         FROM public.users
         WHERE id = $1 AND tenant_id = $2 AND is_active = true
         LIMIT 1`,
        [actor.sub, actor.tenantId],
    );
    const u = planRes.rows[0];
    const planCode = toBusinessPlanCode(u?.subscription_plan);
    if (!u || !planCode) return null;
    if (planCode === 'business_trial' && u.trial_ends_at && new Date(u.trial_ends_at).getTime() <= Date.now()) return null;
    if (planCode !== 'business_trial' && u.subscription_expires_at && new Date(u.subscription_expires_at).getTime() <= Date.now()) return null;

    return inTenant(pool, actor.tenantId, async db => {
        const synced = await syncBusinessPlanWorkspace(db, {
            userId: actor.sub,
            tenantId: actor.tenantId,
            email: u.email,
            displayName: u.display_name,
            plan: planCode,
            billingSource: isCallerPlatformAdmin(actor) ? 'admin' : 'checkout',
            planExpiresAt: planCode === 'business_trial' ? u.trial_ends_at : u.subscription_expires_at,
        });
        if (!synced) return null;
        return { workspaceId: synced.workspaceId, tenantId: actor.tenantId, role: 'owner' as WorkspaceRole };
    });
}
