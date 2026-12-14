import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    adminShowcaseClientsRouter,
    publicShowcaseClientsRouter,
    type ShowcaseClientsDb,
} from './showcase-clients.js';

const adminId = '00000000-0000-4000-8000-000000000099';
const clientUuid = '11111111-1111-4111-8111-111111111111';

function mockResponse() {
    return {
        statusCode: 200,
        status: vi.fn(function (this: { statusCode: number }, code: number) {
            this.statusCode = code;
            return this;
        }),
        json: vi.fn(),
        setHeader: vi.fn(),
    };
}

function sampleRow(overrides: Record<string, unknown> = {}) {
    return {
        id: clientUuid,
        name: 'Apex Treasury',
        industry: 'FinTech & Banking',
        tagline: 'Post-quantum treasury calls.',
        icon_name: 'account_balance',
        logo_data_url: null,
        accent_color: '#0b8a6f',
        website_url: 'https://apex.example.com',
        sort_order: 20,
        is_active: true,
        created_at: '2026-12-10T10:00:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        ...overrides,
    };
}

async function runRoute(
    router: ReturnType<typeof publicShowcaseClientsRouter>,
    method: 'get' | 'post' | 'patch' | 'delete',
    path: string,
    opts: { body?: unknown; params?: Record<string, string>; auth?: string | undefined } = {},
) {
    const req = {
        body: opts.body ?? {},
        params: opts.params ?? {},
        get: (header: string) => (header.toLowerCase() === 'authorization' ? opts.auth : undefined),
    };
    const res = mockResponse();
    const layer = router.stack.find(
        item => item.route?.path === path && (item.route as { methods?: Record<string, boolean> }).methods?.[method],
    );
    if (!layer?.route) throw new Error(`Missing route ${method.toUpperCase()} ${path}`);
    await layer.route.stack[0].handle(req as unknown as Request, res as unknown as Response, vi.fn());
    return res;
}

afterEach(() => vi.unstubAllEnvs());

describe('showcase clients API', () => {
    it('serves active clients cleanly with no-store caching and handles uninitialized tables gracefully', async () => {
        const db: ShowcaseClientsDb = {
            query: vi.fn().mockResolvedValueOnce({ rows: [sampleRow()] }),
        };
        const pubRouter = publicShowcaseClientsRouter(db, { error: vi.fn() });
        const okRes = await runRoute(pubRouter, 'get', '/');
        expect(okRes.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
        expect(okRes.json).toHaveBeenCalledWith({
            clients: [
                expect.objectContaining({
                    id: clientUuid,
                    name: 'Apex Treasury',
                    industry: 'FinTech & Banking',
                    iconName: 'account_balance',
                    websiteUrl: 'https://apex.example.com',
                }),
            ],
            source: 'database',
        });

        const uninitializedDb: ShowcaseClientsDb = {
            query: vi.fn().mockRejectedValueOnce(Object.assign(new Error('missing table'), { code: '42P01' })),
        };
        const fallbackRouter = publicShowcaseClientsRouter(uninitializedDb, { error: vi.fn() });
        const fallbackRes = await runRoute(fallbackRouter, 'get', '/');
        expect(fallbackRes.statusCode).toBe(200);
        expect(fallbackRes.json).toHaveBeenCalledWith({ clients: [], source: 'uninitialized' });
    });

    it('restricts admin endpoints to verified platform administrators', async () => {
        const query = vi.fn();
        const db: ShowcaseClientsDb = { query };
        const adminRouter = adminShowcaseClientsRouter(
            async () => ({ sub: adminId, tenantId: 't1', email: 'regular.user@example.test', role: 'admin' }),
            db,
            { error: vi.fn() },
        );

        const unauthRes = await runRoute(adminRouter, 'post', '/', { auth: undefined, body: { name: 'A', industry: 'B' } });
        expect(unauthRes.status).toHaveBeenCalledWith(401);

        const forbiddenRes = await runRoute(adminRouter, 'post', '/', {
            auth: 'Bearer valid-token',
            body: { name: 'Alpha Corp', industry: 'Banking' },
        });
        expect(forbiddenRes.status).toHaveBeenCalledWith(403);
        expect(query).not.toHaveBeenCalled();
    });

    it('validates XSS/SSRF payloads and invalid IDs before writing to database', async () => {
        const query = vi.fn();
        const db: ShowcaseClientsDb = { query };
        const adminRouter = adminShowcaseClientsRouter(
            async () => ({ sub: adminId, tenantId: 't1', email: 'services@madylabs.xyz', role: 'admin' }),
            db,
            { error: vi.fn() },
        );

        const badLogo = await runRoute(adminRouter, 'post', '/', {
            auth: 'Bearer admin-token',
            body: {
                name: 'Evil SVG Corp',
                industry: 'Tech',
                logoDataUrl: 'data:image/svg+xml;base64,PHN2Zz4=',
            },
        });
        expect(badLogo.status).toHaveBeenCalledWith(400);

        const badWebsite = await runRoute(adminRouter, 'post', '/', {
            auth: 'Bearer admin-token',
            body: {
                name: 'Unsafe Link Corp',
                industry: 'Tech',
                websiteUrl: 'javascript:alert(1)',
            },
        });
        expect(badWebsite.status).toHaveBeenCalledWith(400);

        const badDeleteId = await runRoute(adminRouter, 'delete', '/:id', {
            auth: 'Bearer admin-token',
            params: { id: 'not-a-uuid' },
        });
        expect(badDeleteId.status).toHaveBeenCalledWith(400);
        expect(query).not.toHaveBeenCalled();
    });

    it('creates, updates, and deletes showcase clients in PostgreSQL', async () => {
        const query = vi.fn(async (sql: string, params?: unknown[]) => {
            if (sql.includes('INSERT INTO public.showcase_clients')) {
                return { rows: [sampleRow({ name: params?.[0], industry: params?.[1], logo_data_url: params?.[4] })] };
            }
            if (sql.includes('UPDATE public.showcase_clients')) {
                return { rows: [sampleRow({ is_active: false })] };
            }
            if (sql.includes('DELETE FROM public.showcase_clients')) {
                return { rows: [{ id: clientUuid }] };
            }
            return { rows: [sampleRow()] };
        });

        const adminRouter = adminShowcaseClientsRouter(
            async () => ({ sub: adminId, tenantId: 't1', email: 'services@madylabs.xyz', role: 'admin' }),
            { query },
            { error: vi.fn() },
        );

        const created = await runRoute(adminRouter, 'post', '/', {
            auth: 'Bearer admin-token',
            body: {
                name: 'Horizon BioLabs',
                industry: 'Life Sciences',
                tagline: 'Secure lab collaboration.',
                iconName: 'biotech',
                logoDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
                accentColor: '#0284c7',
                websiteUrl: 'https://horizon.example.org',
                sortOrder: 15,
                isActive: true,
            },
        });
        expect(created.status).toHaveBeenCalledWith(201);
        expect(query.mock.calls[0][1]).toContain('Horizon BioLabs');

        const patched = await runRoute(adminRouter, 'patch', '/:id', {
            auth: 'Bearer admin-token',
            params: { id: clientUuid },
            body: { isActive: false },
        });
        expect(patched.statusCode).toBe(200);
        expect(patched.json).toHaveBeenCalledWith({
            client: expect.objectContaining({ id: clientUuid, isActive: false }),
        });

        const deleted = await runRoute(adminRouter, 'delete', '/:id', {
            auth: 'Bearer admin-token',
            params: { id: clientUuid },
        });
        expect(deleted.json).toHaveBeenCalledWith({ removed: true, id: clientUuid });
    });
});
