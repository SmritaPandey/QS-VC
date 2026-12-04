import express from 'express';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { businessWorkspacesRouter, businessAnalyticsRouter } from './business-workspaces.js';

const tenantId = '00000000-0000-4000-8000-000000000010';
const workspaceId = '00000000-0000-4000-8000-000000000020';
const ownerId = '00000000-0000-4000-8000-000000000030';
const memberId = '00000000-0000-4000-8000-000000000040';

async function withServer(
    routerFactory: () => express.Router,
    fn: (baseUrl: string) => Promise<void>,
) {
    const app = express();
    app.use(express.json());
    app.use(routerFactory());
    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('listening', resolve);
            server.once('error', reject);
        });
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('Missing server address');
        await fn(`http://127.0.0.1:${addr.port}`);
    } finally {
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
}

it('enforces Business seat quota when adding members and blocks non-Business accounts', async () => {
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM public.business_workspace_members bm')) {
            return params?.[0] === ownerId ? { rows: [{ workspace_id: workspaceId, role: 'owner' }] } : { rows: [] };
        }
        if (sql.includes('FROM public.business_workspaces') && sql.includes('owner_user_id')) {
            return { rows: [] };
        }
        if (sql.includes('FROM public.users u') && sql.includes('subscription_plan')) {
            return { rows: [{ email: 'starter@example.test', role: 'user', subscription_plan: 'starter', tenant_plan: 'free' }] };
        }
        if (sql.includes('SELECT seat_limit FROM public.business_workspaces')) {
            return { rows: [{ seat_limit: 5 }] };
        }
        if (sql.includes('count(*)::text AS count') && sql.includes('business_workspace_members')) {
            return { rows: [{ count: '5' }] };
        }
        if (sql.includes('count(*)::text AS count') && sql.includes('business_workspace_invitations')) {
            return { rows: [{ count: '0' }] };
        }
        return { rows: [] };
    });
    const pool = { connect: async () => ({ query, release: vi.fn() }), query } as unknown as Pool;

    await withServer(
        () => businessWorkspacesRouter(pool, async token => ({
            sub: token === 'owner' ? ownerId : memberId,
            tenantId,
            email: token === 'owner' ? 'biz@example.test' : 'starter@example.test',
        }), { error: vi.fn() }),
        async baseUrl => {
            const forbidden = await fetch(`${baseUrl}/`, { headers: { Authorization: 'Bearer starter' } });
            expect(forbidden.status).toBe(403);

            const quotaFull = await fetch(`${baseUrl}/members`, {
                method: 'POST',
                headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: 'sixth@example.test', role: 'member' }),
            });
            expect(quotaFull.status).toBe(409);
            expect((await quotaFull.json() as { error: string }).error).toContain('5/5');
        },
    );
});

it('rejects non-platform admins from Super Admin Business team CRUD routes', async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const connect = vi.fn();
    const pool = { connect, query } as unknown as Pool;

    await withServer(
        () => businessWorkspacesRouter(pool, async () => ({
            sub: ownerId,
            tenantId,
            email: 'normal@example.test',
        }), { error: vi.fn() }),
        async baseUrl => {
            const listRes = await fetch(`${baseUrl}/admin/teams`, { headers: { Authorization: 'Bearer tok' } });
            expect(listRes.status).toBe(403);
            const createRes = await fetch(`${baseUrl}/admin/teams`, {
                method: 'POST',
                headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
                body: JSON.stringify({ ownerEmail: 'lead@example.test', name: 'Acme Sales', plan: 'business' }),
            });
            expect(createRes.status).toBe(403);
            expect(connect).not.toHaveBeenCalled();
            expect(query).not.toHaveBeenCalled();
        },
    );
});

it('lets a Business Admin view members added and scopes Business Analytics through SECURITY DEFINER helper', async () => {
    const query = vi.fn(async (sql: string) => {
        if (sql.includes('LEFT JOIN public.users adder')) {
            return {
                rows: [
                    {
                        user_id: ownerId, email: 'bizowner@example.test', display_name: 'Biz Owner',
                        role: 'owner', department: 'Leadership', status: 'active',
                        added_by: ownerId, added_by_email: 'bizowner@example.test', added_by_name: 'Biz Owner',
                        created_at: '2026-12-01', updated_at: '2026-12-01',
                    },
                    {
                        user_id: memberId, email: 'rep@example.test', display_name: 'Sales Rep',
                        role: 'member', department: 'Sales', status: 'active',
                        added_by: ownerId, added_by_email: 'bizowner@example.test', added_by_name: 'Biz Owner',
                        created_at: '2026-12-02', updated_at: '2026-12-02',
                    },
                ],
            };
        }
        if (sql.includes('FROM public.business_workspace_members bm') && sql.includes('JOIN public.users u')) {
            return {
                rows: [
                    { user_id: ownerId, email: 'bizowner@example.test', display_name: 'Biz Owner', role: 'owner', department: 'Leadership', status: 'active' },
                    { user_id: memberId, email: 'rep@example.test', display_name: 'Sales Rep', role: 'member', department: 'Sales', status: 'active' },
                ],
            };
        }
        if (sql.includes('FROM public.business_workspace_members bm')) {
            return { rows: [{ workspace_id: workspaceId, role: 'owner' }] };
        }
        if (sql.includes('SELECT bw.id, bw.tenant_id')) {
            return {
                rows: [{
                    id: workspaceId, tenant_id: tenantId, owner_user_id: ownerId,
                    name: 'Growth Biz', plan: 'business', seat_limit: 25,
                    settings: { allowRecording: true }, is_active: true,
                    created_at: '2026-12-01T00:00:00Z',
                    owner_email: 'bizowner@example.test', owner_name: 'Biz Owner',
                }],
            };
        }
        if (sql.includes('SELECT seat_limit, name, plan FROM public.business_workspaces')) {
            return { rows: [{ seat_limit: 25, name: 'Growth Biz', plan: 'business' }] };
        }
        if (sql.includes('qsvc_business_team_activity')) {
            return {
                rows: [{ host_id: memberId, day: '2026-12-03', meetings: '4', completed: '4', minutes: '120' }],
            };
        }
        return { rows: [] };
    });
    const pool = { connect: async () => ({ query, release: vi.fn() }), query } as unknown as Pool;

    await withServer(
        () => {
            const root = express.Router();
            root.use('/biz', businessWorkspacesRouter(pool, async () => ({ sub: ownerId, tenantId, email: 'bizowner@example.test' }), { error: vi.fn() }));
            root.use('/analytics', businessAnalyticsRouter(pool, async () => ({ sub: ownerId, tenantId, email: 'bizowner@example.test' }), { error: vi.fn() }));
            return root;
        },
        async baseUrl => {
            const snapshotRes = await fetch(`${baseUrl}/biz`, { headers: { Authorization: 'Bearer tok' } });
            expect(snapshotRes.status).toBe(200);
            const snapshot = await snapshotRes.json() as { workspace: { seatLimit: number; seatsUsed: number }; members: Array<{ addedByMe: boolean; addedByEmail: string }> };
            expect(snapshot.workspace.seatLimit).toBe(25);
            expect(snapshot.workspace.seatsUsed).toBe(2);
            expect(snapshot.members[1].addedByMe).toBe(true);
            expect(snapshot.members[1].addedByEmail).toBe('bizowner@example.test');

            const statsRes = await fetch(`${baseUrl}/analytics?days=30`, { headers: { Authorization: 'Bearer tok' } });
            expect(statsRes.status).toBe(200);
            const stats = await statsRes.json() as { totals: Record<string, number> };
            expect(stats.totals).toMatchObject({ seatLimit: 25, activeSeats: 2, meetings: 4, minutes: 120 });
            expect(query).toHaveBeenCalledWith(
                expect.stringContaining('qsvc_business_team_activity'),
                [tenantId, [ownerId, memberId], 30],
            );
        },
    );
});
