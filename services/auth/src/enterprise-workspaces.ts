import { Router, type Request, type Response } from 'express';
import type { JwtPayload } from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { httpsOrigin } from './admin-deployment.js';
import { isPlatformAdmin } from './platform-admins.js';
import { sessionErrorStatus } from './sessions.js';
import { inTenant, isProof, passwordBlocked, proofHash, randomProof, transaction } from './sso-store.js';

const uuid = z.string().uuid();
const email = z.string().trim().toLowerCase().email().max(255)
    .refine(value => !isPlatformAdmin(value), 'Choose a non-platform account.');
const tenantSlug = z.string().trim().toLowerCase().max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const tenantBody = z.object({
    name: z.string().trim().min(1).max(255),
    slug: tenantSlug,
    deploymentMode: z.enum(['cloud', 'intranet', 'hybrid']),
    ownerEmail: email,
    seatLimit: z.number().int().min(1).max(100000),
    counterpartOrigin: z.string().trim().max(255).optional(),
});
const acceptBody = z.object({
    token: z.string().refine(isProof),
    displayName: z.string().trim().min(1).max(100),
    password: z.string().min(8).refine(value => Buffer.byteLength(value) <= 72),
});
const pageSize = 50;

class WorkspaceError extends Error {
    constructor(public status: number, message: string) { super(message); }
}

async function audit(db: PoolClient, tenantId: string, actorId: string, action: string, email: string | null) {
    await db.query(
        'INSERT INTO enterprise_workspace_audit (tenant_id, actor_id, action, target_email) VALUES ($1, $2, $3, $4)',
        [tenantId, actorId, action, email],
    );
}

async function invite(db: PoolClient, tenantId: string, email: string, role: 'owner' | 'member') {
    const token = randomProof();
    const { rows: [invitation] } = await db.query<{ expiresAt: Date }>(
        `INSERT INTO enterprise_workspace_invitations (tenant_id, email, role, token_hash)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, email) DO UPDATE
         SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at
         RETURNING expires_at AS "expiresAt"`,
        [tenantId, email, role, proofHash(token)],
    );
    return { token, expiresAt: invitation.expiresAt };
}

async function lockWorkspace(db: PoolClient, tenantId: string) {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('enterprise-workspace:' || $1, 0))", [tenantId]);
}

async function requireSeat(db: PoolClient, tenantId: string) {
    const { rows } = await db.query(
        `SELECT 1 FROM enterprise_workspaces w JOIN tenants t ON t.id = w.tenant_id
         WHERE w.tenant_id = $1 AND t.is_active
         AND w.seat_limit > (SELECT count(*) FROM users WHERE tenant_id = $1 AND is_active)`,
        [tenantId],
    );
    if (rows.length === 0) throw new WorkspaceError(409, 'No active seats are available.');
}

type Actor = { id: string; tenantId: string; email: string };
type Verified = (token: string) => Promise<JwtPayload>;

export function enterpriseWorkspacesRouter(pool: Pool, verify: Verified, logger: { error: (error: unknown, msg: string) => void }) {
    const router = Router();
    router.use((_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });

    function endpoint(handler: (req: Request, res: Response) => Promise<unknown>) {
        return async (req: Request, res: Response) => {
            try {
                await handler(req, res);
            } catch (error) {
                if (error instanceof WorkspaceError) {
                    res.status(error.status).json({ error: error.message });
                } else if (sessionErrorStatus(error) === 401) {
                    res.status(401).json({ error: 'Sign in again to continue.' });
                } else {
                    const code = (error as { code?: unknown } | null)?.code;
                    logger.error({ code: typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code) ? code : undefined },
                        'Enterprise workspace request failed');
                    res.status(503).json({ error: 'Enterprise workspace temporarily unavailable.' });
                }
            }
        };
    }

    async function authenticate(req: Request): Promise<Actor> {
        const header = req.get('authorization');
        if (!header?.startsWith('Bearer ')) throw new WorkspaceError(401, 'Sign in to continue.');
        const user = await verify(header.slice(7));
        const id = uuid.safeParse(user.sub);
        const tenantId = uuid.safeParse(user.tenantId);
        if (!id.success || !tenantId.success || typeof user.email !== 'string') throw new WorkspaceError(401, 'Invalid session.');
        return { id: id.data, tenantId: tenantId.data, email: user.email };
    }

    function workspaceEndpoint(ownerOnly: boolean, handler: (
        req: Request, db: PoolClient, actor: Actor, role: 'owner' | 'member'
    ) => Promise<unknown>) {
        return endpoint(async (req, res) => {
            const actor = await authenticate(req);
            const value = await inTenant(pool, actor.tenantId, async db => {
                if (ownerOnly) await lockWorkspace(db, actor.tenantId);
                const { rows: [member] } = await db.query(
                    `SELECT u.enterprise_workspace_role AS role
                     FROM users u JOIN enterprise_workspaces w ON w.tenant_id = u.tenant_id
                     JOIN tenants t ON t.id = u.tenant_id
                     WHERE u.id = $1 AND u.tenant_id = $2 AND u.is_active AND t.is_active`,
                    [actor.id, actor.tenantId],
                );
                if (!member?.role || (ownerOnly && member.role !== 'owner')) {
                    throw new WorkspaceError(403, 'You do not have access to this enterprise action.');
                }
                return handler(req, db, actor, member.role);
            });
            res.json(value);
        });
    }

    router.get('/', workspaceEndpoint(false, async (req, db, actor, role) => {
        const page = z.coerce.number().int().min(1).max(100000).safeParse(req.query.page ?? '1');
        if (!page.success) throw new WorkspaceError(400, 'Invalid page.');
        const { rows: [organization] } = await db.query(
            `SELECT t.id, t.name, t.slug, w.deployment_mode AS "deploymentMode", w.counterpart_origin AS "counterpartOrigin", w.seat_limit AS "seatLimit",
                    (SELECT count(*)::int FROM users WHERE tenant_id = t.id AND is_active) AS "activeSeats"
             FROM tenants t JOIN enterprise_workspaces w ON w.tenant_id = t.id WHERE t.id = $1`,
            [actor.tenantId],
        );
        if (role !== 'owner') return { organization, role, members: [], invitations: [], audit: [], page: 1, hasMoreMembers: false };
        const { rows: members } = await db.query(
            `SELECT id, email, display_name AS "displayName", enterprise_workspace_role AS role, is_active AS active
             FROM users WHERE tenant_id = $1 AND enterprise_workspace_role IS NOT NULL
             ORDER BY email, id LIMIT $2 OFFSET $3`,
            [actor.tenantId, pageSize + 1, (page.data - 1) * pageSize],
        );
        const { rows: invitations } = await db.query(
            `SELECT id, email, expires_at AS "expiresAt" FROM enterprise_workspace_invitations
             WHERE tenant_id = $1 AND expires_at > now() ORDER BY expires_at DESC, id LIMIT 50`,
            [actor.tenantId],
        );
        const { rows: audit } = await db.query(
            `SELECT id, action, target_email AS "targetEmail", occurred_at AS "occurredAt"
             FROM enterprise_workspace_audit WHERE tenant_id = $1 ORDER BY occurred_at DESC, id LIMIT 50`,
            [actor.tenantId],
        );
        return { organization, role, members: members.slice(0, pageSize), invitations, audit, page: page.data, hasMoreMembers: members.length > pageSize };
    }));

    router.post('/tenants', endpoint(async (req, res) => {
        const actor = await authenticate(req);
        if (!isPlatformAdmin(actor.email)) throw new WorkspaceError(403, 'Platform operator access is required.');
        const body = tenantBody.safeParse(req.body);
        if (!body.success) throw new WorkspaceError(400, 'Check the organization name, slug, deployment profile, owner email and seat allocation.');
        const { name, slug, deploymentMode, ownerEmail, seatLimit } = body.data;
        const onPremises = process.env.QSVC_DEPLOYMENT === 'onprem';
        if ((deploymentMode === 'intranet' && !onPremises) || (deploymentMode === 'cloud' && onPremises)) {
            throw new WorkspaceError(409, onPremises ? 'Create an intranet or Hybrid enterprise on this appliance.' : 'Create intranet enterprises on their local appliance.');
        }
        const counterpartOrigin = deploymentMode === 'hybrid' ? httpsOrigin(body.data.counterpartOrigin) : null;
        if (deploymentMode === 'hybrid' && !counterpartOrigin) {
            throw new WorkspaceError(400, 'Enter the HTTPS origin of the other Hybrid workspace.');
        }
        if (counterpartOrigin && counterpartOrigin === httpsOrigin(process.env.QSVC_PUBLIC_URL)) {
            throw new WorkspaceError(400, 'Use the address of the other Hybrid workspace.');
        }
        const created = await transaction(pool, async db => {
            const { rows: [tenant] } = await db.query<{ id: string }>(
                `INSERT INTO tenants (name, slug, plan) VALUES ($1, $2, 'enterprise')
                 ON CONFLICT (slug) DO NOTHING RETURNING id`, [name, slug],
            );
            if (!tenant) throw new WorkspaceError(409, 'The organization slug is already in use.');
            await db.query("SELECT set_config('app.current_tenant', $1, true)", [tenant.id]);
            await db.query('INSERT INTO enterprise_workspaces (tenant_id, deployment_mode, seat_limit, counterpart_origin) VALUES ($1, $2, $3, $4)',
                [tenant.id, deploymentMode, seatLimit, counterpartOrigin]);
            const invitation = await invite(db, tenant.id, ownerEmail, 'owner');
            await audit(db, tenant.id, actor.id, 'enterprise_created', ownerEmail);
            return { tenantId: tenant.id, ...invitation };
        });
        res.status(201).json(created);
    }));

    router.post('/tenants/:slug/owner-invitation', endpoint(async (req, res) => {
        const actor = await authenticate(req);
        if (!isPlatformAdmin(actor.email)) throw new WorkspaceError(403, 'Platform operator access is required.');
        const slug = tenantSlug.safeParse(req.params.slug);
        if (!slug.success) throw new WorkspaceError(404, 'Organization not found.');
        const { rows: [tenant] } = await pool.query<{ id: string }>(
            'SELECT id FROM tenants WHERE slug = $1 AND is_active', [slug.data],
        );
        if (!tenant) throw new WorkspaceError(404, 'Organization not found.');
        const invitation = await inTenant(pool, tenant.id, async db => {
            await lockWorkspace(db, tenant.id);
            const { rows: [pending] } = await db.query<{ email: string }>(
                "SELECT email FROM enterprise_workspace_invitations WHERE tenant_id = $1 AND role = 'owner'", [tenant.id],
            );
            if (!pending) throw new WorkspaceError(404, 'There is no pending owner activation for this organization.');
            const replacement = await invite(db, tenant.id, pending.email, 'owner');
            await audit(db, tenant.id, actor.id, 'owner_invitation_reissued', pending.email);
            return { tenantId: tenant.id, ...replacement };
        });
        res.status(201).json(invitation);
    }));

    router.patch('/tenants/:slug/counterpart', endpoint(async (req, res) => {
        const actor = await authenticate(req);
        if (!isPlatformAdmin(actor.email)) throw new WorkspaceError(403, 'Platform operator access is required.');
        const slug = tenantSlug.safeParse(req.params.slug);
        const value = z.string().trim().max(255).safeParse(req.body?.counterpartOrigin);
        const origin = value.success ? httpsOrigin(value.data) : null;
        if (!slug.success || !origin || origin === httpsOrigin(process.env.QSVC_PUBLIC_URL)) {
            throw new WorkspaceError(400, 'Enter an organization ID and the other Hybrid workspace’s HTTPS origin.');
        }
        const { rows: [tenant] } = await pool.query<{ id: string }>(
            'SELECT id FROM tenants WHERE slug = $1 AND is_active', [slug.data],
        );
        if (!tenant) throw new WorkspaceError(404, 'Organization not found.');
        await inTenant(pool, tenant.id, async db => {
            const result = await db.query(
                "UPDATE enterprise_workspaces SET counterpart_origin = $2 WHERE tenant_id = $1 AND deployment_mode = 'hybrid'",
                [tenant.id, origin],
            );
            if (result.rowCount !== 1) throw new WorkspaceError(404, 'Hybrid workspace not found.');
            await audit(db, tenant.id, actor.id, 'hybrid_address_updated', null);
        });
        res.json({ ok: true });
    }));

    router.post('/invitations', workspaceEndpoint(true, async (req, db, actor) => {
        const body = z.object({ email }).safeParse(req.body);
        if (!body.success) throw new WorkspaceError(400, 'Enter a valid non-platform email.');
        const target = body.data.email;
        const { rows } = await db.query('SELECT id FROM users WHERE tenant_id = $1 AND lower(email) = $2', [actor.tenantId, target]);
        if (rows.length) throw new WorkspaceError(409, 'That email already has an account in this enterprise.');
        await requireSeat(db, actor.tenantId);
        const invitation = await invite(db, actor.tenantId, target, 'member');
        await audit(db, actor.tenantId, actor.id, 'member_invited', target);
        return invitation;
    }));

    router.delete('/invitations/:id', workspaceEndpoint(true, async (req, db, actor) => {
        const id = uuid.safeParse(req.params.id);
        if (!id.success) throw new WorkspaceError(404, 'Invitation not found.');
        const { rows: [invitation] } = await db.query(
            "DELETE FROM enterprise_workspace_invitations WHERE tenant_id = $1 AND id = $2 AND role = 'member' RETURNING email",
            [actor.tenantId, id.data],
        );
        if (!invitation) throw new WorkspaceError(404, 'Invitation not found.');
        await audit(db, actor.tenantId, actor.id, 'invitation_revoked', invitation.email);
        return { ok: true };
    }));

    router.patch('/members/:id', workspaceEndpoint(true, async (req, db, actor) => {
        const id = uuid.safeParse(req.params.id);
        const body = z.object({ active: z.boolean() }).safeParse(req.body);
        if (!id.success || !body.success) throw new WorkspaceError(400, 'Check the member and requested status.');
        const { rows: [member] } = await db.query(
            `SELECT email, is_active FROM users
             WHERE id = $1 AND tenant_id = $2 AND enterprise_workspace_role = 'member' FOR UPDATE`, [id.data, actor.tenantId],
        );
        if (!member) throw new WorkspaceError(404, 'Member not found.');
        if (member.is_active === body.data.active) return { ok: true };
        if (body.data.active) await requireSeat(db, actor.tenantId);
        await db.query(
            `UPDATE users SET is_active = $3, updated_at = now(), preferences = preferences - '_authSessionId' - '_authSessionIds'
             WHERE id = $1 AND tenant_id = $2`, [id.data, actor.tenantId, body.data.active],
        );
        await audit(db, actor.tenantId, actor.id, body.data.active ? 'member_restored' : 'member_deactivated', member.email);
        return { ok: true };
    }));

    router.post('/accept', endpoint(async (req, res) => {
        const body = acceptBody.safeParse(req.body);
        if (!body.success) throw new WorkspaceError(400, 'Check the invitation, display name and password.');
        const { token, password, displayName } = body.data;
        const hash = proofHash(token);
        const invalidInvite = () => new WorkspaceError(404, 'Invitation expired, replaced or already used.');
        const invitation = await transaction(pool, async db => {
            await db.query("SELECT set_config('app.enterprise_invitation_hash', $1, true)", [hash]);
            const { rows } = await db.query<{ tenant_id: string; email: string }>(
                'SELECT tenant_id, email FROM enterprise_workspace_invitations WHERE token_hash = $1 AND expires_at > now()', [hash],
            );
            return rows[0];
        });
        if (!invitation || isPlatformAdmin(invitation.email)) throw invalidInvite();
        if (await passwordBlocked(pool, invitation.email)) {
            throw new WorkspaceError(409, 'This email requires organization SSO. Ask your administrator about access.');
        }
        const credential = await bcrypt.hash(password, 12);
        const accepted = await inTenant(pool, invitation.tenant_id, async db => {
            await lockWorkspace(db, invitation.tenant_id);
            const { rows: [current] } = await db.query(
                `DELETE FROM enterprise_workspace_invitations WHERE tenant_id = $1 AND token_hash = $2 AND expires_at > now()
                 RETURNING email, role`, [invitation.tenant_id, hash],
            );
            if (!current) throw invalidInvite();
            await requireSeat(db, invitation.tenant_id);
            const { rows: [account] } = await db.query(
                `INSERT INTO users (tenant_id, email, display_name, password_hash, role, enterprise_status, enterprise_workspace_role)
                 SELECT $1, $2::text, $3, $4, 'member', 'enterprise_approved', $5
                 WHERE NOT EXISTS (SELECT 1 FROM users WHERE tenant_id = $1 AND lower(email) = $2::text)
                 ON CONFLICT (tenant_id, email) DO NOTHING RETURNING id`,
                [invitation.tenant_id, current.email, displayName, credential, current.role],
            );
            if (!account) throw new WorkspaceError(409, 'This email already has an account in this enterprise.');
            await audit(db, invitation.tenant_id, account.id, 'invitation_accepted', current.email);
            const { rows: [tenant] } = await db.query('SELECT slug FROM tenants WHERE id = $1', [invitation.tenant_id]);
            return { email: current.email, tenantSlug: tenant.slug, requiresAccessTerm: process.env.QSVC_ENTERPRISE_TERMS_REQUIRED === 'yes' };
        });
        res.status(201).json(accepted);
    }));

    return router;
}
