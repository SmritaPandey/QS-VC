import { Router, type Request, type Response } from 'express';
import { Resolver } from 'node:dns/promises';
import type { JwtPayload } from 'jsonwebtoken';
import type { Pool } from 'pg';
import { z } from 'zod';
import { isPlatformAdmin } from './platform-admins.js';
import { sessionErrorStatus } from './sessions.js';
import { configureProvider, issuer, providerBody, ssoPrerequisites } from './sso-keycloak.js';
import { brokerAlias, inTenant, randomProof, type Connection } from './sso-store.js';
import { enabledProviders } from './personal-oidc.js';

const domainSchema = z.string().trim().toLowerCase().max(253)
    .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
const uuid = z.string().uuid();

export type PlatformSsoSettings = {
    enabled: boolean;
    defaultDomain: string | null;
    allowPasswordFallback: boolean;
    updatedAt: string | null;
};

const DEFAULT_SETTINGS: PlatformSsoSettings = {
    enabled: false,
    defaultDomain: null,
    allowPasswordFallback: true,
    updatedAt: null,
};

export async function readPlatformSsoSettings(pool: Pick<Pool, 'query'>): Promise<PlatformSsoSettings> {
    if (typeof pool?.query !== 'function') return DEFAULT_SETTINGS;
    try {
        const result = await pool.query<{
            enabled: boolean;
            default_domain: string | null;
            allow_password_fallback: boolean;
            updated_at: string | Date | null;
        }>(
            `SELECT enabled, default_domain, allow_password_fallback, updated_at
             FROM public.platform_sso_settings WHERE id = 'default' LIMIT 1`,
        );
        const row = result.rows[0];
        if (!row) return DEFAULT_SETTINGS;
        return {
            enabled: row.enabled === true,
            defaultDomain: row.default_domain || null,
            allowPasswordFallback: row.allow_password_fallback !== false,
            updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
        };
    } catch {
        return DEFAULT_SETTINGS;
    }
}

export async function isSsoRuntimeEnabled(pool: Pick<Pool, 'query'>): Promise<boolean> {
    if (process.env.QSVC_SSO_ENABLED === 'true') return true;
    const prereqs = ssoPrerequisites();
    if (!prereqs.ready) return false;
    const settings = await readPlatformSsoSettings(pool);
    return settings.enabled === true;
}

function formatConnection(connection: Connection, tenantName: string) {
    let broker = `<KEYCLOAK_ISSUER>/broker/${brokerAlias(connection.id)}/endpoint`;
    try {
        broker = `${issuer().href.replace(/\/$/, '')}/broker/${brokerAlias(connection.id)}/endpoint`;
    } catch {
        // Keep safe placeholder when issuer is not yet configured.
    }
    return {
        id: connection.id,
        tenantId: connection.tenant_id,
        tenantName,
        domain: connection.domain,
        provider: connection.provider,
        verified: Boolean(connection.verified_at),
        tested: Boolean(connection.tested_at),
        enforced: connection.enforce_sso,
        txtName: `_qsvc-sso.${connection.domain}`,
        txtValue: `qsvc-sso=${connection.dns_token}`,
        redirectUrl: broker,
        metadataUrl: `${broker}/descriptor`,
    };
}

export function adminSsoRouter(pool: Pool, verify: (token: string) => Promise<JwtPayload>, logError: (action: string) => void) {
    const router = Router();
    const withAdmin = (handler: (req: Request, res: Response, admin: JwtPayload) => Promise<unknown>) =>
        async (req: Request, res: Response) => {
            res.setHeader('Cache-Control', 'no-store');
            const header = req.headers.authorization;
            if (!header?.startsWith('Bearer ')) return res.status(401).json({ error: 'Sign in required.' });
            try {
                const admin = await verify(header.slice(7));
                if (typeof admin.email !== 'string' || !isPlatformAdmin(admin.email)) {
                    return res.status(403).json({ error: 'Platform administrator access required.' });
                }
                return await handler(req, res, admin);
            } catch (error) {
                const status = sessionErrorStatus(error);
                return res.status(status).json({ error: status === 401 ? 'Your session has expired. Sign in again.' : 'SSO administration is temporarily unavailable.' });
            }
        };

    router.get('/overview', withAdmin(async (_req, res) => {
        const prereqs = ssoPrerequisites();
        const settings = await readPlatformSsoSettings(pool);
        const personal = enabledProviders();
        const digilocker = Boolean(
            process.env.QSVC_DIGILOCKER_CLIENT_ID && process.env.QSVC_DIGILOCKER_CLIENT_SECRET,
        );
        let tenants: Array<{ id: string; name: string; slug: string }> = [];
        const connections: ReturnType<typeof formatConnection>[] = [];
        try {
            const tenantRows = await pool.query<{ id: string; name: string; slug: string }>(
                `SELECT id, name, slug FROM public.tenants WHERE is_active = true AND plan = 'enterprise' ORDER BY name ASC`,
            );
            tenants = tenantRows.rows;
            for (const tenant of tenants) {
                const found = await inTenant(pool, tenant.id, db =>
                    db.query<Connection>('SELECT * FROM public.sso_connections ORDER BY domain ASC'),
                ).catch(() => ({ rows: [] as Connection[] }));
                for (const conn of found.rows) {
                    connections.push(formatConnection(conn, tenant.name));
                }
            }
        } catch {
            // Leave empty lists if DB schema hasn't finished migrating yet.
        }
        return res.json({
            effectiveEnabled: prereqs.envEnabled || (prereqs.ready && settings.enabled),
            envControlled: prereqs.envEnabled,
            settings,
            readiness: prereqs,
            personalProviders: {
                google: personal.includes('google'),
                microsoft: personal.includes('microsoft'),
                digilocker,
            },
            tenants,
            connections,
        });
    }));

    router.patch('/settings', withAdmin(async (req, res, admin) => {
        const input = z.object({
            enabled: z.boolean().optional(),
            defaultDomain: z.union([domainSchema, z.literal(''), z.null()]).optional(),
            allowPasswordFallback: z.boolean().optional(),
        }).strict().safeParse(req.body);
        if (!input.success) return res.status(400).json({ error: 'Check the SSO settings and enter a valid domain if provided.' });
        const prereqs = ssoPrerequisites();
        if (input.data.enabled === true && !prereqs.ready && !prereqs.envEnabled) {
            const missing = prereqs.items.filter(item => item.required && !item.configured).map(item => item.label);
            return res.status(409).json({
                code: 'SSO_PREREQUISITES_MISSING',
                error: `Complete the required server configuration before enabling SSO: ${missing.join(', ')}.`,
                missing,
            });
        }
        try {
            const current = await readPlatformSsoSettings(pool);
            const nextEnabled = input.data.enabled ?? current.enabled;
            const nextDomain = input.data.defaultDomain === undefined
                ? current.defaultDomain
                : (input.data.defaultDomain ? input.data.defaultDomain : null);
            const nextFallback = input.data.allowPasswordFallback ?? current.allowPasswordFallback;
            const result = await pool.query<{
                enabled: boolean; default_domain: string | null; allow_password_fallback: boolean; updated_at: Date;
            }>(
                `UPDATE public.platform_sso_settings
                 SET enabled = $1, default_domain = $2, allow_password_fallback = $3, updated_by = $4, updated_at = NOW()
                 WHERE id = 'default'
                 RETURNING enabled, default_domain, allow_password_fallback, updated_at`,
                [nextEnabled, nextDomain, nextFallback, typeof admin.sub === 'string' ? admin.sub : null],
            );
            const saved = result.rows[0];
            if (!saved) {
                return res.status(503).json({ error: 'SSO settings table is not ready yet. Run database migration 059.' });
            }
            return res.json({
                effectiveEnabled: prereqs.envEnabled || (prereqs.ready && saved.enabled),
                settings: {
                    enabled: saved.enabled,
                    defaultDomain: saved.default_domain,
                    allowPasswordFallback: saved.allow_password_fallback,
                    updatedAt: saved.updated_at.toISOString(),
                },
            });
        } catch {
            logError('admin_sso_settings');
            return res.status(503).json({ error: 'SSO settings could not be saved right now.' });
        }
    }));

    router.post('/connections', withAdmin(async (req, res) => {
        const input = z.object({ tenantId: uuid, domain: domainSchema }).safeParse(req.body);
        if (!input.success) return res.status(400).json({ error: 'Choose an Enterprise organisation and enter a valid domain.' });
        try {
            const tenantRow = await pool.query<{ id: string; name: string }>(
                `SELECT id, name FROM public.tenants WHERE id = $1 AND is_active = true AND plan = 'enterprise'`,
                [input.data.tenantId],
            );
            if (!tenantRow.rows[0]) return res.status(404).json({ error: 'Enterprise organisation not found.' });
            const created = await inTenant(pool, input.data.tenantId, db =>
                db.query<Connection>(
                    'INSERT INTO public.sso_connections (tenant_id, domain, dns_token) VALUES ($1, $2, $3) RETURNING *',
                    [input.data.tenantId, input.data.domain, randomProof()],
                ),
            );
            return res.status(201).json(formatConnection(created.rows[0], tenantRow.rows[0].name));
        } catch (error) {
            if ((error as { code?: string }).code === '23505') {
                return res.status(409).json({ error: 'This domain has already been added.' });
            }
            logError('admin_sso_create_connection');
            return res.status(503).json({ error: 'Domain connection could not be created.' });
        }
    }));

    router.post('/connections/:id/verify', withAdmin(async (req, res) => {
        const id = uuid.safeParse(req.params.id);
        const tenantId = uuid.safeParse(req.body?.tenantId);
        if (!id.success || !tenantId.success) return res.status(400).json({ error: 'Connection and organisation IDs are required.' });
        try {
            const conn = (await inTenant(pool, tenantId.data, db =>
                db.query<Connection>('SELECT * FROM public.sso_connections WHERE id = $1', [id.data]),
            )).rows[0];
            if (!conn) return res.status(404).json({ error: 'Domain connection not found.' });
            const records = await new Resolver({ timeout: 3000, tries: 2 }).resolveTxt(`_qsvc-sso.${conn.domain}`).catch(() => []);
            if (!records.some(record => record.join('') === `qsvc-sso=${conn.dns_token}`)) {
                return res.status(400).json({ error: 'The DNS TXT record is not visible yet. Wait for propagation and retry.' });
            }
            const updated = (await inTenant(pool, tenantId.data, db =>
                db.query<Connection>('UPDATE public.sso_connections SET verified_at = COALESCE(verified_at, now()) WHERE id = $1 RETURNING *', [id.data]),
            )).rows[0];
            const tenantRow = await pool.query<{ name: string }>('SELECT name FROM public.tenants WHERE id = $1', [tenantId.data]);
            return res.json(formatConnection(updated, tenantRow.rows[0]?.name || 'Enterprise'));
        } catch {
            logError('admin_sso_verify');
            return res.status(503).json({ error: 'Domain verification could not be completed.' });
        }
    }));

    router.put('/connections/:id/provider', withAdmin(async (req, res) => {
        const id = uuid.safeParse(req.params.id);
        const tenantId = uuid.safeParse(req.body?.tenantId);
        const parsed = providerBody.safeParse(req.body);
        if (!id.success || !tenantId.success || !parsed.success) {
            return res.status(400).json({ error: 'Check the identity provider details and approved HTTPS hosts.' });
        }
        try {
            const updated = await inTenant(pool, tenantId.data, async db => {
                const conn = (await db.query<Connection>('SELECT * FROM public.sso_connections WHERE id = $1 FOR UPDATE', [id.data])).rows[0];
                if (!conn?.verified_at || conn.provider) return undefined;
                await db.query("SET LOCAL idle_in_transaction_session_timeout = '35s'");
                await configureProvider(conn.id, parsed.data);
                return (await db.query<Connection>('UPDATE public.sso_connections SET provider = $2 WHERE id = $1 RETURNING *', [id.data, parsed.data.provider])).rows[0];
            });
            if (!updated) return res.status(409).json({ error: 'Verify the domain first. Existing providers require an operator to replace them.' });
            const tenantRow = await pool.query<{ name: string }>('SELECT name FROM public.tenants WHERE id = $1', [tenantId.data]);
            return res.json(formatConnection(updated, tenantRow.rows[0]?.name || 'Enterprise'));
        } catch {
            logError('admin_sso_provider');
            return res.status(503).json({ error: 'Identity provider could not be saved. Verify broker configuration and approved hosts.' });
        }
    }));

    router.patch('/connections/:id/enforcement', withAdmin(async (req, res) => {
        const id = uuid.safeParse(req.params.id);
        const input = z.object({ tenantId: uuid, enforced: z.boolean() }).safeParse(req.body);
        if (!id.success || !input.success) return res.status(400).json({ error: 'Check the enforcement request fields.' });
        try {
            const updated = (await inTenant(pool, input.data.tenantId, db =>
                db.query<Connection>(
                    `UPDATE public.sso_connections SET enforce_sso = $2
                     WHERE id = $1 AND (NOT $2 OR (verified_at IS NOT NULL AND provider IS NOT NULL AND tested_at IS NOT NULL))
                     RETURNING *`,
                    [id.data, input.data.enforced],
                ),
            )).rows[0];
            if (!updated) return res.status(409).json({ error: 'Verify the domain, configure a provider, and run a test sign-in before enforcing SSO.' });
            const tenantRow = await pool.query<{ name: string }>('SELECT name FROM public.tenants WHERE id = $1', [input.data.tenantId]);
            return res.json(formatConnection(updated, tenantRow.rows[0]?.name || 'Enterprise'));
        } catch {
            logError('admin_sso_enforce');
            return res.status(503).json({ error: 'SSO enforcement could not be updated.' });
        }
    }));

    router.delete('/connections/:id', withAdmin(async (req, res) => {
        const id = uuid.safeParse(req.params.id);
        const tenantId = uuid.safeParse(req.query.tenantId ?? req.body?.tenantId);
        if (!id.success || !tenantId.success) return res.status(400).json({ error: 'Connection and organisation IDs are required.' });
        try {
            const deleted = await inTenant(pool, tenantId.data, async db => {
                const conn = (await db.query<Connection>('SELECT * FROM public.sso_connections WHERE id = $1 FOR UPDATE', [id.data])).rows[0];
                if (!conn) return { status: 404 as const };
                if (conn.enforce_sso) return { status: 409 as const };
                await db.query('DELETE FROM public.sso_connections WHERE id = $1', [id.data]);
                return { status: 200 as const };
            });
            if (deleted.status === 404) return res.status(404).json({ error: 'Domain connection not found.' });
            if (deleted.status === 409) return res.status(409).json({ error: 'Disable SSO enforcement for this domain before removing it.' });
            return res.json({ deleted: true });
        } catch {
            logError('admin_sso_delete');
            return res.status(503).json({ error: 'Domain connection could not be removed.' });
        }
    }));

    return router;
}
