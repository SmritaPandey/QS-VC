import { Router, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { isPlatformAdmin } from './platform-admins.js';
import { sessionErrorStatus } from './sessions.js';
import { adminDeployment } from './admin-deployment.js';

const currencies = ['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD', 'CAD', 'AUD'] as const;
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
});
const entryBody = z.object({
    type: z.enum(['revenue', 'expense']),
    category: z.string().trim().min(1).max(80),
    amount: z.string().regex(/^(?:0|[1-9]\d{0,11})(?:\.\d{1,2})?$/).refine(value => Number(value) > 0),
    currency: z.enum(currencies),
    occurredOn: dateOnly,
    description: z.string().trim().min(1).max(500),
});
const userDirectoryQuery = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
    search: z.string().trim().max(100).default(''),
    plan: z.enum(['admin', 'guest', 'basic_trial', 'starter_trial', 'pro_trial', 'business_trial', 'trial_expired', 'basic', 'starter', 'pro', 'business', 'business_plus', 'paid_expired', 'enterprise']).optional(),
    role: z.enum(['all', 'admin', 'user', 'guest']).default('all'),
});

const assignPlanBody = z.object({
    plan: z.enum(['free', 'basic', 'starter', 'pro', 'business_trial', 'business', 'business_plus', 'enterprise']),
    seatLimit: z.preprocess(value => (value === '' || value === null ? undefined : value), z.coerce.number().int().min(1).max(500).optional()),
    teamName: z.preprocess(value => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.string().trim().min(2).max(120).optional()),
    tenantId: z.preprocess(value => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.string().uuid().optional()),
    expiresDays: z.coerce.number().int().min(1).max(3650).default(365),
});

type VerifyToken = (token: string) => Promise<Record<string, any>>;
type Database = Pick<Pool, 'query'>;

export function platformAdminAnalyticsRouter(verify: VerifyToken, db: Database) {
    const router = Router();
    const withPlatformAdmin = (handler: (req: Request, res: Response, admin: Record<string, any>) => Promise<unknown>) =>
        async (req: Request, res: Response) => {
            res.setHeader('Cache-Control', 'no-store');
            const authorization = req.headers.authorization;
            if (!authorization?.startsWith('Bearer ')) return res.sendStatus(401);
            try {
                const admin = await verify(authorization.slice(7));
                if (typeof admin.email !== 'string' || !isPlatformAdmin(admin.email)) return res.sendStatus(403);
                return await handler(req, res, admin);
            } catch (error) {
                const status = sessionErrorStatus(error);
                return res.status(status).json({ error: status === 401 ? 'Invalid session' : 'Analytics are temporarily unavailable.' });
            }
        };

    router.get('/access', withPlatformAdmin(async (_req, res) => res.json({ access: 'granted', deployment: adminDeployment() })));

    router.get('/analytics', withPlatformAdmin(async (req, res) => {
        const quarters = z.string().regex(/^(?:[1-9]|1[0-2])$/).safeParse(req.query.quarters ?? '4');
        if (!quarters.success) return res.status(400).json({ error: 'Choose 1 to 12 calendar quarters.' });
        try {
            const result = await db.query('SELECT public.qsvc_platform_admin_analytics($1) AS analytics', [Number(quarters.data)]);
            const analytics = result.rows[0]?.analytics ?? {};
            if (adminDeployment().mode === 'hosted-online') return res.json(analytics);
            return res.json({
                ...analytics,
                financialTotalsByCurrency: [],
                recentFinancialEntries: [],
                quarters: (analytics.quarters ?? []).map((quarter: Record<string, unknown>) => ({ ...quarter, financials: [] })),
            });
        } catch {
            return res.status(503).json({ error: 'Platform analytics are temporarily unavailable.' });
        }
    }));

    router.get('/users', withPlatformAdmin(async (req, res) => {
        const parsed = userDirectoryQuery.safeParse(req.query);
        if (!parsed.success) return res.status(400).json({ error: 'Check the user list filters and try again.' });
        const { limit, offset, search, plan, role } = parsed.data;
        try {
            const result = await db.query(
                'SELECT public.qsvc_platform_admin_user_directory($1, $2, $3, $4, $5) AS directory',
                [limit, offset, search, plan ?? null, role === 'all' ? null : role],
            );
            const directory = result.rows[0]?.directory ?? { totalUsers: 0, total: 0, planCounts: {}, users: [] };
            if (adminDeployment().mode === 'hosted-online') return res.json(directory);
            return res.json({
                ...directory,
                users: directory.users.map((user: Record<string, unknown>) => ({
                    ...user,
                    billingProvider: null,
                    billingStatus: null,
                    subscriptionEndsAt: null,
                    billingAmount: null,
                    billingCurrency: null,
                })),
            });
        } catch {
            return res.status(503).json({ error: 'The account directory is temporarily unavailable.' });
        }
    }));

    router.post('/financial-entries', withPlatformAdmin(async (req, res, admin) => {
        if (adminDeployment().mode !== 'hosted-online') return res.sendStatus(404);
        const entry = entryBody.safeParse(req.body);
        if (!entry.success) return res.status(400).json({ error: 'Check the financial entry fields and try again.' });
        if (typeof admin.sub !== 'string' || !z.string().uuid().safeParse(admin.sub).success) {
            return res.status(401).json({ error: 'Sign in again to record this entry.' });
        }
        try {
            const { data } = entry;
            const result = await db.query(
                'SELECT public.qsvc_add_platform_financial_entry($1, $2, $3, $4, $5, $6, $7) AS id',
                [admin.sub, data.type, data.category, data.amount, data.currency, data.occurredOn, data.description],
            );
            return res.status(201).json({ id: result.rows[0]?.id });
        } catch {
            return res.status(503).json({ error: 'The financial entry could not be saved.' });
        }
    }));

    router.patch('/users/:userId/plan', withPlatformAdmin(async (req, res, admin) => {
        const userId = z.string().uuid().safeParse(req.params.userId);
        if (!userId.success) return res.status(400).json({ error: 'Invalid user ID.' });
        const parsed = assignPlanBody.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Check plan assignment fields and try again.' });
        if (typeof admin.sub !== 'string' || !z.string().uuid().safeParse(admin.sub).success) {
            return res.status(401).json({ error: 'Sign in again to assign user plans.' });
        }
        try {
            const { plan, seatLimit, teamName, tenantId, expiresDays } = parsed.data;
            const result = await db.query<{ result: { ok: boolean; error?: string; status?: number } & Record<string, unknown> }>(
                'SELECT public.qsvc_admin_assign_user_plan($1, $2, $3, $4, $5, $6, $7) AS result',
                [admin.sub, userId.data, plan, seatLimit ?? null, teamName ?? null, tenantId ?? null, expiresDays],
            );
            const payload = result.rows[0]?.result;
            if (!payload) return res.status(503).json({ error: 'Plan assignment is temporarily unavailable.' });
            if (payload.ok === false) {
                return res.status(typeof payload.status === 'number' ? payload.status : 400).json({ error: payload.error || 'Could not assign plan.' });
            }
            return res.json(payload);
        } catch {
            return res.status(503).json({ error: 'Plan assignment is temporarily unavailable.' });
        }
    }));

    const statusBody = z.object({ active: z.boolean() }).strict();
    router.patch('/users/:userId/status', withPlatformAdmin(async (req, res, admin) => {
        const userId = z.string().uuid().safeParse(req.params.userId);
        if (!userId.success) return res.status(400).json({ error: 'Invalid user ID.' });
        const body = statusBody.safeParse(req.body);
        if (!body.success) return res.status(400).json({ error: 'Specify whether the account is active.' });
        if (typeof admin.sub !== 'string' || !z.string().uuid().safeParse(admin.sub).success) {
            return res.status(401).json({ error: 'Sign in again to manage user accounts.' });
        }
        try {
            const action = body.data.active ? 'reactivate' : 'suspend';
            const result = await db.query<{ result: { ok: boolean; error?: string; status?: number | string } & Record<string, unknown> }>(
                'SELECT public.qsvc_platform_manage_user($1, $2, $3) AS result',
                [admin.sub, userId.data, action],
            );
            const payload = result.rows[0]?.result;
            if (!payload) return res.status(503).json({ error: 'Account management is temporarily unavailable.' });
            if (payload.ok === false) {
                return res.status(typeof payload.status === 'number' ? payload.status : 400).json({ error: payload.error || 'Could not update user status.' });
            }
            return res.json(payload);
        } catch {
            return res.status(503).json({ error: 'Account management is temporarily unavailable.' });
        }
    }));

    router.delete('/users/:userId', withPlatformAdmin(async (req, res, admin) => {
        const userId = z.string().uuid().safeParse(req.params.userId);
        if (!userId.success) return res.status(400).json({ error: 'Invalid user ID.' });
        if (typeof admin.sub !== 'string' || !z.string().uuid().safeParse(admin.sub).success) {
            return res.status(401).json({ error: 'Sign in again to remove user accounts.' });
        }
        try {
            const result = await db.query<{ result: { ok: boolean; error?: string; status?: number | string } & Record<string, unknown> }>(
                `SELECT public.qsvc_platform_manage_user($1, $2, 'delete') AS result`,
                [admin.sub, userId.data],
            );
            const payload = result.rows[0]?.result;
            if (!payload) return res.status(503).json({ error: 'Account management is temporarily unavailable.' });
            if (payload.ok === false) {
                return res.status(typeof payload.status === 'number' ? payload.status : 400).json({ error: payload.error || 'Could not remove user.' });
            }
            return res.json(payload);
        } catch {
            return res.status(503).json({ error: 'Account management is temporarily unavailable.' });
        }
    }));

    return router;
}
