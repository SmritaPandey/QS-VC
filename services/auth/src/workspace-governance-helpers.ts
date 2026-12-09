import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import type { JwtPayload } from 'jsonwebtoken';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { isPlatformAdmin } from './platform-admins.js';
import { proofHash, randomProof } from './sso-store.js';
import { sessionErrorStatus } from './sessions.js';

const { serviceSecret } = require('../../../shared/service-secrets.cjs') as {
    serviceSecret: (name: 'INTERNAL_AUTH_SECRET' | 'TURN_ACCESS_SECRET' | 'MEETING_POLICY_SECRET' | 'INVITATION_SECRET') => string;
};
const { getEntitlements } = require('../../../shared/entitlements.cjs') as {
    getEntitlements: (account: Record<string, unknown>, now?: Date) => { plan: string; status: string };
};

export type VerifiedActor = {
    sub: string;
    tenantId: string;
    email?: string;
    role?: string;
};

export type VerifiedFn = (token: string) => Promise<JwtPayload>;
export type WorkspaceRole = 'owner' | 'admin' | 'manager' | 'member';
export type DeploymentMode = 'cloud' | 'hybrid' | 'intranet';

export const BUSINESS_PLAN_SEAT_LIMITS: Record<string, number> = {
    business_trial: 5,
    business: 25,
    business_plus: 100,
};

export const DATA_RESIDENCY_REGIONS = [
    { id: 'in-mum', label: 'India (Mumbai)' },
    { id: 'in-hyd', label: 'India (Hyderabad)' },
    { id: 'eu-fra', label: 'Europe (Frankfurt)' },
    { id: 'us-east', label: 'US East (Virginia)' },
    { id: 'ap-sin', label: 'APAC (Singapore)' },
    { id: 'local-onprem', label: 'Local / Air-Gapped Intranet' },
] as const;

export function sanitizeSlugInput(raw: string): string {
    return raw.trim().toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64);
}

export function slugifyWithFallback(raw: string, fallback = 'org'): string {
    const cleaned = sanitizeSlugInput(raw);
    if (cleaned.length >= 3 && /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(cleaned)) return cleaned;
    const base = sanitizeSlugInput(`${cleaned || fallback}-org`);
    return base.length >= 3 ? base : 'tenant-org';
}

export const slugSchema = z.preprocess(
    value => (typeof value === 'string' ? sanitizeSlugInput(value) : value),
    z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/, 'Organisation slug must be 3–64 characters using lowercase letters, numbers, or hyphens'),
);
export const nameSchema = z.string().trim().min(2, 'Name must be at least 2 characters').max(120, 'Name must be 120 characters or fewer');
export const emailSchema = z.string().trim().email('Enter a valid email address').max(255).transform(value => value.toLowerCase());
export const optionalEmailSchema = z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    emailSchema.optional().nullable(),
);
export const departmentSchema = z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().trim().min(1).max(80).optional().nullable(),
);
export const regionSchema = z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? 'global' : value),
    z.string().trim().min(2).max(60),
);

const FIELD_LABELS: Record<string, string> = {
    name: 'Organisation or team name',
    teamName: 'Team name',
    slug: 'Organisation slug',
    ownerEmail: 'Owner email',
    email: 'Email address',
    seatLimit: 'Seat limit',
    licenseDays: 'License duration (days)',
    dataResidencyRegion: 'Data residency region',
    deploymentMode: 'Deployment mode',
    counterpartOrigin: 'Counterpart URL / origin',
    department: 'Department',
    role: 'Role',
    plan: 'Plan',
};

export function formatZodError(error: z.ZodError, fallback = 'Invalid input'): string {
    const issue = error.issues[0];
    if (!issue) return fallback;
    const pathKey = issue.path[0] !== undefined ? String(issue.path[0]) : '';
    const label = FIELD_LABELS[pathKey] || (pathKey ? pathKey.replace(/([A-Z])/g, ' $1').trim() : '');
    if (issue.message && issue.message !== 'Invalid input' && !issue.message.startsWith('Invalid input:')) {
        return label && !issue.message.toLowerCase().includes(label.toLowerCase())
            ? `${label}: ${issue.message}`
            : issue.message;
    }
    return label ? `${label} is invalid or missing.` : fallback;
}

export const featureFlagsSchema = z.object({
    recording: z.boolean().optional(),
    aiNotes: z.boolean().optional(),
    analyticsExport: z.boolean().optional(),
    scimSync: z.boolean().optional(),
    e2ee: z.boolean().optional(),
    externalGuests: z.boolean().optional(),
}).partial();

export function defaultBusinessSeatLimit(plan: string | null | undefined): number {
    if (!plan) return BUSINESS_PLAN_SEAT_LIMITS.business;
    return BUSINESS_PLAN_SEAT_LIMITS[plan.toLowerCase()] ?? BUSINESS_PLAN_SEAT_LIMITS.business;
}

export function normalizeOrigin(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^[a-z0-9.+-]+:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return null;
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
        const url = new URL(candidate);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        if (!url.hostname || url.username || url.password) return null;
        if (url.hostname !== 'localhost' && !url.hostname.includes('.') && !url.hostname.startsWith('[')) return null;
        return url.origin;
    } catch {
        return null;
    }
}

export function invitationLink(req: Request, acceptPath: string, token: string): string {
    const originHeader = req.get('origin');
    const configuredWebUrl = normalizeOrigin(process.env.WEB_URL || process.env.PUBLIC_APP_URL || process.env.FRONTEND_URL);
    const host = req.get('x-forwarded-host') || req.get('host') || 'localhost:5173';
    const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
    const base = normalizeOrigin(originHeader) || configuredWebUrl || `${proto}://${host}`;
    return `${base}${acceptPath}?token=${encodeURIComponent(token)}`;
}

export function bearerToken(req: Request): string | null {
    const header = req.get('authorization');
    return header?.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

export function isCallerPlatformAdmin(actor: VerifiedActor): boolean {
    return Boolean(actor.email && isPlatformAdmin(actor.email));
}

export function roleRank(role: string | null | undefined): number {
    switch (role) {
        case 'owner': return 4;
        case 'admin': return 3;
        case 'manager': return 2;
        case 'member': return 1;
        default: return 0;
    }
}

export class WorkspaceError extends Error {
    status: number;
    code?: string;
    constructor(status: number, message: string, code?: string) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

export function wrapRoute(
    verify: VerifiedFn,
    logger: { error: (error: unknown, msg: string) => void },
    handler: (req: Request, res: Response, actor: VerifiedActor) => Promise<void>,
) {
    return async (req: Request, res: Response) => {
        const token = bearerToken(req);
        if (!token) {
            res.status(401).json({ error: 'Authentication required.' });
            return;
        }
        let actor: VerifiedActor;
        try {
            const payload = await verify(token);
            actor = {
                sub: String(payload.sub || ''),
                tenantId: String(payload.tenantId || ''),
                email: typeof payload.email === 'string' ? payload.email : undefined,
                role: typeof payload.role === 'string' ? payload.role : undefined,
            };
        } catch (error) {
            const status = sessionErrorStatus(error);
            res.status(status).json({ error: status === 401 ? 'Invalid or expired session.' : 'Authentication unavailable.' });
            return;
        }
        try {
            await handler(req, res, actor);
        } catch (error) {
            if (error instanceof WorkspaceError) {
                res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
                return;
            }
            logger.error(error, 'Workspace governance request failed');
            res.status(500).json({ error: 'Workspace request failed.' });
        }
    };
}

export function platformAdminEndpoint(
    verify: VerifiedFn,
    logger: { error: (error: unknown, msg: string) => void },
    handler: (req: Request, res: Response, actor: VerifiedActor) => Promise<void>,
) {
    return wrapRoute(verify, logger, async (req, res, actor) => {
        if (!isCallerPlatformAdmin(actor)) {
            throw new WorkspaceError(403, 'Platform administrator access required.');
        }
        await handler(req, res, actor);
    });
}

export async function clearUserSessions(db: Pool | PoolClient, userId: string, tenantId?: string): Promise<void> {
    if (tenantId) {
        await db.query(
            `UPDATE public.users
             SET preferences = preferences - '_authSessionId' - '_authSessionIds',
                 updated_at = NOW()
             WHERE id = $1 AND tenant_id = $2`,
            [userId, tenantId],
        );
        return;
    }
    await db.query(
        `UPDATE public.users
         SET preferences = preferences - '_authSessionId' - '_authSessionIds',
             updated_at = NOW()
         WHERE id = $1`,
        [userId],
    );
}

export async function clearTenantSessions(db: Pool | PoolClient, tenantId: string): Promise<void> {
    await db.query(
        `UPDATE public.users
         SET preferences = preferences - '_authSessionId' - '_authSessionIds',
             updated_at = NOW()
         WHERE tenant_id = $1`,
        [tenantId],
    );
}

export async function resolveEnterpriseTenantBySlug(pool: Pool, rawSlug: unknown): Promise<{ id: string; slug: string; name?: string }> {
    const slug = slugSchema.safeParse(rawSlug);
    if (!slug.success) throw new WorkspaceError(400, 'Invalid tenant slug.');
    const tenantRes = await pool.query<{ id: string; name: string }>('SELECT id, name FROM public.tenants WHERE slug = $1', [slug.data]);
    if (!tenantRes.rows.length) throw new WorkspaceError(404, 'Enterprise tenant not found.');
    return { id: tenantRes.rows[0].id, slug: slug.data, name: tenantRes.rows[0].name };
}

export async function resolveBusinessWorkspaceTenant(pool: Pool, rawId: unknown): Promise<{ id: string; tenantId: string }> {
    const id = z.string().uuid().safeParse(rawId);
    if (!id.success) throw new WorkspaceError(400, 'Invalid workspace ID.');
    const teamsRes = await pool.query<{ id: string; tenant_id: string }>(
        'SELECT id, tenant_id FROM public.qsvc_platform_list_business_workspaces() WHERE id = $1',
        [id.data],
    );
    if (!teamsRes.rows.length) throw new WorkspaceError(404, 'Business workspace not found.');
    return { id: id.data, tenantId: teamsRes.rows[0].tenant_id };
}

export async function assertSeatAvailable(
    db: PoolClient,
    options: {
        lockSql: string;
        activeCountSql: string;
        pendingCountSql: string;
        scopeId: string;
        needed: number;
        notFoundMessage: string;
        limitReachedMessage: (used: number, limit: number) => string;
    },
): Promise<void> {
    const wsRes = await db.query<{ seat_limit: number }>(options.lockSql, [options.scopeId]);
    if (!wsRes.rows.length) throw new WorkspaceError(404, options.notFoundMessage);
    const seatLimit = wsRes.rows[0].seat_limit;
    const activeRes = await db.query<{ count: string }>(options.activeCountSql, [options.scopeId]);
    const pendingRes = await db.query<{ count: string }>(options.pendingCountSql, [options.scopeId]);
    const used = Number(activeRes.rows[0]?.count ?? 0) + Number(pendingRes.rows[0]?.count ?? 0);
    if (used + options.needed > seatLimit) {
        throw new WorkspaceError(409, options.limitReachedMessage(used, seatLimit));
    }
}

export async function resolveBusinessEntitlementPlan(
    db: Pool | PoolClient,
    userId: string,
    tenantId: string,
): Promise<{ eligible: boolean; plan: 'business' | 'business_trial' }> {
    const accountRes = await db.query(
        `SELECT u.email, u.role, u.subscription_plan, u.trial_started_at, u.trial_ends_at,
                u.subscription_expires_at, u.enterprise_status, t.plan AS tenant_plan
         FROM public.users u
         JOIN public.tenants t ON t.id = u.tenant_id
         WHERE u.id = $1 AND u.tenant_id = $2 AND u.is_active`,
        [userId, tenantId],
    );
    if (!accountRes.rows.length) throw new WorkspaceError(404, 'Account not found.');
    const ent = getEntitlements(accountRes.rows[0]);
    const eligible = ent.plan === 'business' || ent.plan === 'business_trial';
    return {
        eligible,
        plan: ent.plan === 'business_trial' ? 'business_trial' : 'business',
    };
}

export function issueTokenPair(): { token: string; tokenHash: string; expiresAt: Date } {
    const token = randomProof();
    return {
        token,
        tokenHash: proofHash(token),
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    };
}

export function parseCsvOrRows(body: {
    rows?: Array<{ email: string; role?: string; department?: string | null }>;
    csv?: string;
}): {
    valid: Array<{ email: string; role: 'admin' | 'manager' | 'member'; department: string | null }>;
    rejected: Array<{ line: number; value: string; reason: string }>;
} {
    const seen = new Set<string>();
    const valid: Array<{ email: string; role: 'admin' | 'manager' | 'member'; department: string | null }> = [];
    const rejected: Array<{ line: number; value: string; reason: string }> = [];

    const candidates: Array<{ line: number; rawEmail: string; rawRole?: string; rawDept?: string | null }> = [];
    if (Array.isArray(body.rows)) {
        body.rows.forEach((row, index) => {
            candidates.push({ line: index + 1, rawEmail: String(row.email || ''), rawRole: row.role, rawDept: row.department ?? null });
        });
    } else if (typeof body.csv === 'string') {
        const lines = body.csv.split(/\r?\n/);
        lines.forEach((rawLine, index) => {
            const line = rawLine.trim();
            if (!line) return;
            const parts = line.split(/[,;\t]+/).map(part => part.trim());
            const first = parts[0]?.toLowerCase() || '';
            if (index === 0 && (first === 'email' || first === 'e-mail')) return;
            candidates.push({ line: index + 1, rawEmail: parts[0] || '', rawRole: parts[1], rawDept: parts[2] || null });
        });
    }

    for (const item of candidates.slice(0, 200)) {
        const parsedEmail = emailSchema.safeParse(item.rawEmail);
        if (!parsedEmail.success) {
            rejected.push({ line: item.line, value: item.rawEmail, reason: 'Invalid email address' });
            continue;
        }
        const email = parsedEmail.data;
        if (seen.has(email)) {
            rejected.push({ line: item.line, value: email, reason: 'Duplicate email in batch' });
            continue;
        }
        seen.add(email);
        const rawRole = (item.rawRole || 'member').trim().toLowerCase();
        const role: 'admin' | 'manager' | 'member' =
            rawRole === 'admin' || rawRole === 'manager' || rawRole === 'member' ? rawRole : 'member';
        const dept = item.rawDept ? item.rawDept.trim().slice(0, 80) : null;
        valid.push({ email, role, department: dept || null });
    }
    return { valid, rejected };
}

export function buildSignedOfflineLicense(payload: {
    tenantId: string;
    slug: string;
    name: string;
    plan: string;
    seatLimit: number;
    deploymentMode: string;
    dataResidencyRegion: string;
    featureFlags: Record<string, boolean>;
    expiresAt: string;
    issuedAt: string;
}) {
    const canonical = JSON.stringify(payload);
    const key = serviceSecret('INTERNAL_AUTH_SECRET');
    const signature = crypto.createHmac('sha256', key).update(canonical).digest('hex');
    const signedBundle = {
        format: 'qsvc-intranet-license-v1',
        payload,
        algorithm: 'HMAC-SHA256',
        signature,
    };
    return {
        signedBundle,
        signature,
        fileContent: JSON.stringify(signedBundle, null, 2),
    };
}
