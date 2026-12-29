import express from 'express';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminSsoRouter } from './admin-sso.js';

afterEach(() => vi.unstubAllEnvs());

function makeApp(pool: Pool, adminEmail = 'services@madylabs.xyz') {
    const verify = vi.fn(async (token: string) => {
        if (token === 'admin-token') return { sub: '00000000-0000-4000-8000-000000000001', email: adminEmail, role: 'admin' };
        if (token === 'user-token') return { sub: '00000000-0000-4000-8000-000000000002', email: 'user@example.test', role: 'member' };
        throw new Error('invalid');
    });
    return express().use(express.json(), adminSsoRouter(pool, verify, () => {}));
}

async function withServer(app: express.Express, run: (baseUrl: string) => Promise<void>) {
    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('No address');
        await run(`http://127.0.0.1:${addr.port}`);
    } finally {
        server.close();
    }
}

describe('admin SSO management API', () => {
    it('enforces platform admin auth and never exposes secrets in readiness overview', async () => {
        vi.stubEnv('QSVC_KEYCLOAK_ISSUER', 'https://sso.example.test/realms/qsvc');
        vi.stubEnv('QSVC_KEYCLOAK_CLIENT_SECRET', 'super-secret-keycloak-value');
        vi.stubEnv('QSVC_SSO_AUTH_URL', 'https://auth.example.test');
        vi.stubEnv('QSVC_SSO_WEB_URL', 'https://app.example.test');
        vi.stubEnv('QSVC_SSO_ENABLED', 'false');
        const query = vi.fn(async (sql: string) => {
            if (sql.includes('platform_sso_settings')) return { rows: [{ enabled: false, default_domain: null, allow_password_fallback: true, updated_at: null }] };
            if (sql.includes('FROM public.tenants')) return { rows: [] };
            return { rows: [] };
        });
        const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;

        await withServer(makeApp(pool), async base => {
            expect((await fetch(`${base}/overview`)).status).toBe(401);
            expect((await fetch(`${base}/overview`, { headers: { Authorization: 'Bearer user-token' } })).status).toBe(403);
            const ok = await fetch(`${base}/overview`, { headers: { Authorization: 'Bearer admin-token' } });
            expect(ok.status).toBe(200);
            const raw = await ok.text();
            expect(raw).not.toContain('super-secret-keycloak-value');
            const parsed = JSON.parse(raw);
            expect(parsed.readiness.ready).toBe(true);
            expect(parsed.effectiveEnabled).toBe(false);
        });
    });

    it('blocks enabling SSO when required server env vars are missing, then allows saving once ready', async () => {
        vi.stubEnv('QSVC_SSO_ENABLED', 'false');
        vi.stubEnv('QSVC_KEYCLOAK_ISSUER', '');
        vi.stubEnv('QSVC_KEYCLOAK_CLIENT_SECRET', '');
        vi.stubEnv('QSVC_SSO_AUTH_URL', '');
        vi.stubEnv('QSVC_SSO_WEB_URL', '');
        const query = vi.fn(async (sql: string) => {
            if (sql.includes('UPDATE public.platform_sso_settings')) {
                return { rows: [{ enabled: true, default_domain: 'corp.example.com', allow_password_fallback: true, updated_at: new Date() }] };
            }
            return { rows: [{ enabled: false, default_domain: null, allow_password_fallback: true, updated_at: null }] };
        });
        const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;

        await withServer(makeApp(pool), async base => {
            const blocked = await fetch(`${base}/settings`, {
                method: 'PATCH',
                headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: true }),
            });
            expect(blocked.status).toBe(409);
            const body = await blocked.json() as { code: string };
            expect(body.code).toBe('SSO_PREREQUISITES_MISSING');

            vi.stubEnv('QSVC_KEYCLOAK_ISSUER', 'https://sso.example.test/realms/qsvc');
            vi.stubEnv('QSVC_KEYCLOAK_CLIENT_SECRET', 'secret');
            vi.stubEnv('QSVC_SSO_AUTH_URL', 'https://auth.example.test');
            vi.stubEnv('QSVC_SSO_WEB_URL', 'https://app.example.test');

            const enabled = await fetch(`${base}/settings`, {
                method: 'PATCH',
                headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: true, defaultDomain: 'corp.example.com' }),
            });
            expect(enabled.status).toBe(200);
            expect(await enabled.json()).toMatchObject({ effectiveEnabled: true, settings: { enabled: true, defaultDomain: 'corp.example.com' } });
        });
    });

    it('blocks deleting an enforced connection and deletes an un-enforced draft connection', async () => {
        const tenantId = '00000000-0000-4000-8000-000000000010';
        const connId = '00000000-0000-4000-8000-000000000020';
        let enforced = true;
        const query = vi.fn(async (sql: string) => {
            if (sql.includes('SELECT * FROM public.sso_connections')) return { rows: [{ id: connId, tenant_id: tenantId, enforce_sso: enforced }] };
            return { rows: [] };
        });
        const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;

        await withServer(makeApp(pool), async base => {
            const conflict = await fetch(`${base}/connections/${connId}?tenantId=${tenantId}`, {
                method: 'DELETE',
                headers: { Authorization: 'Bearer admin-token' },
            });
            expect(conflict.status).toBe(409);

            enforced = false;
            const deleted = await fetch(`${base}/connections/${connId}?tenantId=${tenantId}`, {
                method: 'DELETE',
                headers: { Authorization: 'Bearer admin-token' },
            });
            expect(deleted.status).toBe(200);
            expect(query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM public.sso_connections'))).toBe(true);
        });
    });
});
